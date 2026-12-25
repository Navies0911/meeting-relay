import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Key, Loader2, Mic, Sparkles, Upload } from 'lucide-react'
import { t } from '../../../shared/i18n'
import { getAiPreset, getAsrPreset } from '../../../shared/presets'
import {
  compareTagsPinyin,
  EXTERNAL_TAG,
  INTERNAL_TAG,
  isExternalTag,
  isInternalTag,
  normalizeAndSortTags
} from '../../../shared/tags'
import { getDisplayMeetingTitle } from '../../../shared/title'
import type {
  AppConfig,
  LocaleCode,
  MeetingDetail,
  MeetingRecord,
  PipelineProgressEvent,
  SecretStatus,
  SummaryTemplate
} from '../../../shared/types'
import { getErrorMessage } from '../lib/format'
import { ui } from '../lib/uiText'
import { MeetingDetailView } from '../components/MeetingDetailView'
import { MeetingList } from '../components/MeetingList'
import { useToast } from '../components/Toast'

interface MeetingsPageProps {
  locale: LocaleCode
  config: AppConfig
  secretStatus: SecretStatus | null
  templates: SummaryTemplate[]
  meetings: MeetingRecord[]
  loadingMeetings: boolean
  selectedMeetingId: string | null
  onSelectMeetingId: (meetingId: string | null) => void
  onMeetingsUpdated: (updater: (prev: MeetingRecord[]) => MeetingRecord[]) => void
  pipelineByMeeting: Record<string, PipelineProgressEvent>
  streamingByMeeting: Record<string, string>
  isRecording: boolean
  recordingBusy: boolean
  onToggleRecording: () => void
  onOpenSettingsTab: (tab: 'asr' | 'ai' | 'integrations') => void
  detailRefreshNonce: number
}

export function MeetingsPage({
  locale,
  config,
  secretStatus,
  templates,
  meetings,
  loadingMeetings,
  selectedMeetingId,
  onSelectMeetingId,
  onMeetingsUpdated,
  pipelineByMeeting,
  streamingByMeeting,
  isRecording,
  recordingBusy,
  onToggleRecording,
  onOpenSettingsTab,
  detailRefreshNonce
}: MeetingsPageProps) {
  const toast = useToast()
  const [selectedDetail, setSelectedDetail] = useState<MeetingDetail | null>(null)
  const [loadingDetail, setLoadingDetail] = useState(false)
  const [importingAudio, setImportingAudio] = useState(false)
  const [pendingJumpSec, setPendingJumpSec] = useState<{
    meetingId: string
    sec: number
    nonce: number
  } | null>(null)
  const selectedMeetingIdRef = useRef<string | null>(selectedMeetingId)
  selectedMeetingIdRef.current = selectedMeetingId

  const asrPreset = getAsrPreset(config.asr.provider)
  const aiPreset = getAiPreset(config.ai.presetId)
  const hasAsrKeyWarning = Boolean(
    secretStatus && (asrPreset?.requiresApiKey ?? true) && !secretStatus.hasAsrApiKey
  )
  const hasAiKeyWarning = Boolean(
    secretStatus && (aiPreset?.requiresApiKey ?? true) && !secretStatus.hasAiApiKey
  )

  // Collect all tags used across meetings: `内部` / `外部` first, then Chinese Pinyin order
  const allTags = useMemo(() => {
    const counts = new Map<string, { name: string; count: number }>()
    for (const m of meetings) {
      for (const tag of normalizeAndSortTags(m.tags)) {
        const canonical = isInternalTag(tag)
          ? INTERNAL_TAG
          : isExternalTag(tag)
            ? EXTERNAL_TAG
            : tag
        const key = canonical.toLowerCase()
        const existing = counts.get(key)
        if (existing) {
          existing.count++
        } else {
          counts.set(key, { name: canonical, count: 1 })
        }
      }
    }
    return Array.from(counts.values()).sort((a, b) => compareTagsPinyin(a.name, b.name))
  }, [meetings])

  const feishuEnabled = Boolean(config.integrations?.feishu?.enabled)
  const feishuWebhookConfigured = Boolean(config.integrations?.feishu?.webhookUrl?.trim())

  // Fetch full meeting detail whenever selectedMeetingId or external update nonce changes
  useEffect(() => {
    if (!selectedMeetingId || !window.meetingRelay?.meetings) {
      setSelectedDetail(null)
      setLoadingDetail(false)
      return
    }

    let cancelled = false
    // Only show skeleton loader when switching to a different meeting ID
    if (!selectedDetail || selectedDetail.id !== selectedMeetingId) {
      setLoadingDetail(true)
    }

    window.meetingRelay.meetings
      .get(selectedMeetingId)
      .then((detail) => {
        if (cancelled) return
        setSelectedDetail(detail)
      })
      .catch((err) => {
        if (cancelled) return
        toast.error(getErrorMessage(err))
      })
      .finally(() => {
        if (!cancelled) setLoadingDetail(false)
      })

    return () => {
      cancelled = true
    }
  }, [selectedMeetingId, detailRefreshNonce])

  const handleSelectFromList = useCallback(
    (meetingId: string, jumpToSec?: number) => {
      onSelectMeetingId(meetingId)
      if (jumpToSec !== undefined) {
        setPendingJumpSec({ meetingId, sec: jumpToSec, nonce: Date.now() })
      } else {
        setPendingJumpSec(null)
      }
    },
    [onSelectMeetingId]
  )

  const handleImportAudio = async () => {
    if (importingAudio || !window.meetingRelay?.meetings) return
    setImportingAudio(true)
    try {
      const record = await window.meetingRelay.meetings.importAudio()
      if (record) {
        onMeetingsUpdated((prev) => {
          const rest = prev.filter((m) => m.id !== record.id)
          return [record, ...rest]
        })
        onSelectMeetingId(record.id)
        const displayTitle = getDisplayMeetingTitle(record.title, record.appName, locale)
        toast.success(
          locale === 'zh-CN' ? `已导入音频：${displayTitle}` : `Imported audio: ${displayTitle}`
        )
      }
    } catch (err) {
      toast.error(getErrorMessage(err))
    } finally {
      setImportingAudio(false)
    }
  }

  const handleDetailChange = useCallback(
    (updated: MeetingDetail) => {
      if (updated.id === selectedMeetingIdRef.current) {
        setSelectedDetail(updated)
      }
      onMeetingsUpdated((prev) => {
        const idx = prev.findIndex((m) => m.id === updated.id)
        if (idx === -1) return [updated, ...prev]
        const next = [...prev]
        next[idx] = { ...next[idx], ...updated }
        return next
      })
    },
    [onMeetingsUpdated]
  )

  const handleDeleted = useCallback(
    (deletedId: string) => {
      const remaining = meetings.filter((m) => m.id !== deletedId)
      onMeetingsUpdated((prev) => prev.filter((m) => m.id !== deletedId))
      if (selectedMeetingId === deletedId) {
        onSelectMeetingId(remaining[0]?.id ?? null)
      }
      if (selectedDetail?.id === deletedId) {
        setSelectedDetail(null)
      }
    },
    [meetings, onMeetingsUpdated, onSelectMeetingId, selectedMeetingId, selectedDetail?.id]
  )

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 overflow-hidden">
      {/* Left Column: Meeting List */}
      <MeetingList
        meetings={meetings}
        allTags={allTags}
        loading={loadingMeetings}
        selectedMeetingId={selectedMeetingId}
        onSelectMeeting={handleSelectFromList}
        pipelineByMeeting={pipelineByMeeting}
        locale={locale}
        isRecording={isRecording}
        recordingBusy={recordingBusy}
        onToggleRecording={onToggleRecording}
        onImportAudio={() => void handleImportAudio()}
        importingAudio={importingAudio}
      />

      {/* Right Column: Meeting Detail or Empty Canvas */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {loadingDetail && (!selectedDetail || selectedDetail.id !== selectedMeetingId) ? (
          <div className="flex flex-1 items-center justify-center bg-[#F7F8FA] dark:bg-[#0B0E14]">
            <Loader2 className="h-5 w-5 animate-spin text-[#4F46E5] dark:text-indigo-400" />
          </div>
        ) : selectedDetail ? (
          <MeetingDetailView
            meeting={selectedDetail}
            locale={locale}
            templates={templates}
            allTags={allTags}
            defaultTemplateId={config.ai.defaultTemplateId}
            feishuEnabled={feishuEnabled}
            feishuWebhookConfigured={feishuWebhookConfigured}
            includeTimestampsInExport={Boolean(config.includeTimestampsInExport)}
            pipelineProgress={pipelineByMeeting[selectedDetail.id] ?? null}
            streamingSummary={streamingByMeeting[selectedDetail.id] ?? null}
            initialJumpSec={pendingJumpSec}
            hasAsrKeyWarning={hasAsrKeyWarning}
            hasAiKeyWarning={hasAiKeyWarning}
            onMeetingDetailChange={handleDetailChange}
            onMeetingDeleted={handleDeleted}
            onOpenSettingsTab={onOpenSettingsTab}
          />
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center bg-[#F5F7FB] p-8 text-center dark:bg-[#0B0E15]">
            <div className="mr-card w-full max-w-md rounded-2xl p-8">
              <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-2xl bg-gradient-to-br from-indigo-500/15 to-violet-500/15 text-[#4F46E5] ring-1 ring-indigo-500/15 dark:from-indigo-500/20 dark:to-violet-500/20 dark:text-indigo-300">
                <Sparkles className="h-6 w-6" />
              </div>
              <h2 className="text-[16px] font-semibold tracking-tight text-[#111827] dark:text-[#F3F4F6]">
                {meetings.length > 0
                  ? t(locale, 'workspace.selectMeeting')
                  : ui(locale, 'list.emptyTitle')}
              </h2>
              <p className="mt-2 text-[13px] leading-relaxed text-[#6B7280] dark:text-[#9CA3AF]">
                {meetings.length > 0
                  ? ui(locale, 'list.emptyReadyHint')
                  : ui(locale, 'list.emptyDesc')}
              </p>
              <div className="mt-6 flex flex-wrap items-center justify-center gap-2.5">
                <button
                  type="button"
                  disabled={recordingBusy}
                  onClick={onToggleRecording}
                  className="mr-btn-primary inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold text-white transition-all active:scale-[0.98] disabled:opacity-60"
                >
                  <Mic className="h-3.5 w-3.5" />
                  <span>{t(locale, 'action.startRecording')}</span>
                </button>
                <button
                  type="button"
                  disabled={importingAudio}
                  onClick={() => void handleImportAudio()}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-[#E5E7EB] bg-white px-4 py-2 text-xs font-medium text-[#374151] transition-colors hover:bg-[#F8F9FB] disabled:opacity-60 dark:border-[#252A36] dark:bg-[#1C202B] dark:text-slate-200 dark:hover:bg-[#242938]"
                >
                  <Upload className="h-3.5 w-3.5" />
                  <span>{t(locale, 'action.importAudio')}</span>
                </button>
              </div>
              {(hasAsrKeyWarning || hasAiKeyWarning) && (
                <button
                  type="button"
                  onClick={() => onOpenSettingsTab(hasAsrKeyWarning ? 'asr' : 'ai')}
                  className="mt-3 inline-flex items-center gap-1.5 rounded-lg bg-indigo-50/80 px-3 py-1.5 text-xs font-medium text-[#4338CA] transition-colors hover:bg-indigo-100/80 dark:bg-indigo-500/12 dark:text-indigo-300 dark:hover:bg-indigo-500/20"
                >
                  <Key className="h-3.5 w-3.5" />
                  <span>{ui(locale, 'list.emptyConfigureKeys')}</span>
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
