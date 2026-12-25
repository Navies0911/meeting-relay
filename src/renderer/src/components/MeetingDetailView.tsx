import { useCallback, useEffect, useRef, useState } from 'react'
import {
  AlertCircle,
  Calendar,
  Check,
  CheckCircle2,
  ChevronDown,
  Clock,
  CloudUpload,
  Copy,
  Download,
  FileText,
  FolderOpen,
  HardDrive,
  Loader2,
  MoreHorizontal,
  PenLine,
  Plus,
  RefreshCw,
  Send,
  Settings,
  Share2,
  Sparkles,
  StickyNote,
  Trash2,
  VolumeX,
  X
} from 'lucide-react'
import { getMeetingStatusLabel, t } from '../../../shared/i18n'
import { AUTO_SUMMARY_TEMPLATE_ID } from '../../../shared/presets'
import type {
  FeishuShareTarget,
  LocaleCode,
  MeetingDetail,
  PipelineProgressEvent,
  SummaryTemplate
} from '../../../shared/types'
import {
  formatBytes,
  formatDuration,
  formatFullDateTime,
  getErrorMessage,
  getPipelineStageLabel,
  getStatusPillClass
} from '../lib/format'
import { getTagColor } from '../lib/tagColors'
import { ui } from '../lib/uiText'
import { AppBadge } from './AppBadge'
import { AudioPlayer } from './AudioPlayer'
import { ConfirmDialog } from './ConfirmDialog'
import { FloatingPopover } from './FloatingPopover'
import { SummaryView } from './SummaryView'
import { TagManagerPopover } from './TagManagerPopover'
import { useToast } from './Toast'
import { TranscriptView } from './TranscriptView'

type DetailTab = 'summary' | 'transcript' | 'notes'

interface MeetingDetailViewProps {
  meeting: MeetingDetail
  locale: LocaleCode
  templates: SummaryTemplate[]
  allTags: Array<{ name: string; count: number }>
  defaultTemplateId: string
  feishuEnabled: boolean
  feishuWebhookConfigured: boolean
  pipelineProgress: PipelineProgressEvent | null
  streamingSummary: string | null
  initialJumpSec: { meetingId: string; sec: number; nonce: number } | null
  hasAsrKeyWarning: boolean
  hasAiKeyWarning: boolean
  onMeetingDetailChange: (updated: MeetingDetail) => void
  onMeetingDeleted: (meetingId: string) => void
  onOpenSettingsTab: (tab: 'asr' | 'ai' | 'integrations') => void
}

export function MeetingDetailView({
  meeting,
  locale,
  templates,
  allTags,
  defaultTemplateId,
  feishuEnabled,
  feishuWebhookConfigured,
  pipelineProgress,
  streamingSummary,
  initialJumpSec,
  hasAsrKeyWarning,
  hasAiKeyWarning,
  onMeetingDetailChange,
  onMeetingDeleted,
  onOpenSettingsTab
}: MeetingDetailViewProps) {
  const toast = useToast()

  const [activeTab, setActiveTab] = useState<DetailTab>('summary')
  const [selectedTemplateId, setSelectedTemplateId] = useState<string>(
    meeting.summaryTemplateId || defaultTemplateId || AUTO_SUMMARY_TEMPLATE_ID
  )

  // Inline title editing
  const [editingTitle, setEditingTitle] = useState(false)
  const [draftTitle, setDraftTitle] = useState(meeting.title)

  // Dropdown menus (Portal-rendered via FloatingPopover to prevent z-index/backdrop-blur clipping)
  const [showTemplateMenu, setShowTemplateMenu] = useState(false)
  const [showMoreMenu, setShowMoreMenu] = useState(false)
  const [showFeishuMenu, setShowFeishuMenu] = useState(false)
  const [showHeaderTagMenu, setShowHeaderTagMenu] = useState(false)
  const [tagsBusy, setTagsBusy] = useState(false)
  const [feishuSharing, setFeishuSharing] = useState(false)
  const templateMenuRef = useRef<HTMLDivElement | null>(null)
  const moreMenuRef = useRef<HTMLDivElement | null>(null)
  const feishuMenuRef = useRef<HTMLDivElement | null>(null)
  const headerTagBtnRef = useRef<HTMLButtonElement | null>(null)
  const closeTemplateMenu = useCallback(() => setShowTemplateMenu(false), [])
  const closeMoreMenu = useCallback(() => setShowMoreMenu(false), [])
  const closeFeishuMenu = useCallback(() => setShowFeishuMenu(false), [])
  const closeHeaderTagMenu = useCallback(() => setShowHeaderTagMenu(false), [])

  // Audio player seek & current time
  const [seekRequest, setSeekRequest] = useState<{ sec: number; nonce: number } | null>(null)
  const [currentAudioSec, setCurrentAudioSec] = useState(0)

  // Track active meeting id for async guards
  const activeMeetingIdRef = useRef(meeting.id)
  activeMeetingIdRef.current = meeting.id

  // Notes auto-save (debounced 600ms, flushed on switch/unmount so zero notes are lost)
  const [notesValue, setNotesValue] = useState(meeting.notesMarkdown || '')
  const [notesSaveState, setNotesSaveState] = useState<'idle' | 'saving' | 'saved'>('idle')
  const notesTimerRef = useRef<number | null>(null)
  const lastSavedNotesRef = useRef(meeting.notesMarkdown || '')
  const pendingNotesRef = useRef<{ meetingId: string; text: string } | null>(null)

  const flushPendingNotes = () => {
    if (notesTimerRef.current) {
      window.clearTimeout(notesTimerRef.current)
      notesTimerRef.current = null
    }
    const pending = pendingNotesRef.current
    if (pending && window.meetingRelay?.meetings) {
      pendingNotesRef.current = null
      void window.meetingRelay.meetings
        .update(pending.meetingId, { notesMarkdown: pending.text })
        .catch(() => undefined)
    }
  }

  // Confirm modals & busy flags
  const [confirmDeleteAudio, setConfirmDeleteAudio] = useState(false)
  const [confirmDeleteMeeting, setConfirmDeleteMeeting] = useState(false)
  const [actionBusy, setActionBusy] = useState(false)
  const [pipelineActionBusy, setPipelineActionBusy] = useState(false)

  // Sync local state when switching to another meeting
  useEffect(() => {
    flushPendingNotes()
    setEditingTitle(false)
    setDraftTitle(meeting.title)
    setNotesValue(meeting.notesMarkdown || '')
    lastSavedNotesRef.current = meeting.notesMarkdown || ''
    setNotesSaveState('idle')
    setCurrentAudioSec(0)
    setSeekRequest(null)
    setSelectedTemplateId(
      meeting.summaryTemplateId || defaultTemplateId || AUTO_SUMMARY_TEMPLATE_ID
    )
  }, [meeting.id])

  // Sync template selector when a concrete summary template is recorded after summarization
  useEffect(() => {
    if (meeting.summaryTemplateId) {
      setSelectedTemplateId(meeting.summaryTemplateId)
    }
  }, [meeting.summaryTemplateId])

  // Keep draftTitle synchronized if updated externally while not editing
  useEffect(() => {
    if (!editingTitle) setDraftTitle(meeting.title)
  }, [meeting.title, editingTitle])

  // Forward search-result timestamp jump ONLY when targeted at this meeting
  useEffect(() => {
    if (initialJumpSec && initialJumpSec.meetingId === meeting.id) {
      setSeekRequest({ sec: initialJumpSec.sec, nonce: initialJumpSec.nonce })
      setActiveTab('transcript')
    }
  }, [initialJumpSec, meeting.id])

  // Flush pending notes on unmount
  useEffect(() => {
    return () => {
      flushPendingNotes()
    }
  }, [])

  const totalAudioBytes =
    (meeting.audioFiles?.mic?.exists ? meeting.audioFiles.mic.sizeBytes : 0) +
    (meeting.audioFiles?.system?.exists ? meeting.audioFiles.system.sizeBytes : 0)
  const hasAnyAudio = Boolean(
    meeting.audioFiles?.mic?.exists ||
      meeting.audioFiles?.system?.exists ||
      meeting.hasMicAudio ||
      meeting.hasSystemAudio
  )

  const isRecordingThisMeeting = meeting.status === 'recording'

  const isActivePipeline =
    Boolean(
      pipelineProgress &&
        pipelineProgress.stage !== 'done' &&
        pipelineProgress.stage !== 'error'
    ) ||
    meeting.status === 'transcribing' ||
    meeting.status === 'summarizing'

  const isSummarizing =
    meeting.status === 'summarizing' ||
    pipelineProgress?.stage === 'summarizing' ||
    streamingSummary !== null

  const isTranscribing =
    !isSummarizing &&
    (meeting.status === 'transcribing' ||
      Boolean(
        pipelineProgress &&
          ['preparing', 'vad', 'transcribing', 'merging', 'correcting'].includes(
            pipelineProgress.stage
          )
      ))

  const jumpToTimestamp = (sec: number) => {
    setSeekRequest({ sec, nonce: Date.now() })
  }

  const commitTitle = async () => {
    setEditingTitle(false)
    const trimmed = draftTitle.trim()
    if (!trimmed || trimmed === meeting.title) {
      setDraftTitle(meeting.title)
      return
    }
    try {
      const updated = await window.meetingRelay.meetings.update(meeting.id, { title: trimmed })
      onMeetingDetailChange(updated)
      toast.success(ui(locale, 'detail.titleSaved'))
    } catch (err) {
      setDraftTitle(meeting.title)
      toast.error(getErrorMessage(err))
    }
  }

  const handleRenameSpeaker = async (speakerKey: string, newName: string) => {
    try {
      const nextAliases = { ...(meeting.speakerAliases ?? {}), [speakerKey]: newName }
      const updated = await window.meetingRelay.meetings.update(meeting.id, {
        speakerAliases: nextAliases
      })
      onMeetingDetailChange(updated)
      toast.success(ui(locale, 'detail.speakersSaved'))
    } catch (err) {
      toast.error(getErrorMessage(err))
    }
  }

  const handleUpdateTags = async (nextTags: string[]) => {
    if (tagsBusy) return
    setTagsBusy(true)
    try {
      const updated = await window.meetingRelay.meetings.update(meeting.id, { tags: nextTags })
      onMeetingDetailChange(updated)
      const applied = updated.tags ?? []
      if (applied.length > 0) {
        const prefix = applied
          .slice(0, 3)
          .map((tag) => `【${tag}】`)
          .join('')
        toast.success(ui(locale, 'tags.updatedPrefixToast', { prefix }))
      } else {
        toast.info(ui(locale, 'tags.updatedClearedToast'))
      }
    } catch (err) {
      toast.error(getErrorMessage(err))
    } finally {
      setTagsBusy(false)
    }
  }

  const handleShareToFeishu = async (target: FeishuShareTarget) => {
    if (feishuSharing || !window.meetingRelay?.integrations?.feishu) return
    setShowFeishuMenu(false)
    setFeishuSharing(true)
    try {
      const res = await window.meetingRelay.integrations.feishu.share({
        meetingId: meeting.id,
        target,
        includeSummary: true,
        includeNotes: true
      })
      if (res.ok) {
        toast.success(res.message)
        if (res.docUrl) {
          void window.meetingRelay.app.openExternal(res.docUrl).catch(() => undefined)
        }
      } else if (res.reserved) {
        toast.info(res.message)
      } else {
        toast.error(res.message)
      }
    } catch (err) {
      toast.error(getErrorMessage(err))
    } finally {
      setFeishuSharing(false)
    }
  }

  const handleCopyFeishuMarkdown = async () => {
    setShowFeishuMenu(false)
    const tagPrefix = (meeting.tags ?? [])
      .slice(0, 3)
      .map((tag) => `【${tag}】`)
      .join('')
    const headerTitle = meeting.title.startsWith(tagPrefix)
      ? meeting.title
      : `${tagPrefix}${meeting.title}`
    const sections: string[] = [
      `# ${headerTitle}`,
      [
        `- **时间**：${formatFullDateTime(meeting.startedAt, locale)}`,
        `- **时长**：${formatDuration(meeting.durationSec)}`,
        `- **来源**：${meeting.appName}`,
        ...(meeting.tags && meeting.tags.length > 0
          ? [`- **标签**：${meeting.tags.map((tag) => `【${tag}】`).join(' ')}`]
          : [])
      ].join('\n')
    ]
    if (meeting.summaryMarkdown?.trim()) {
      sections.push(meeting.summaryMarkdown.trim())
    }
    if (meeting.notesMarkdown?.trim()) {
      sections.push(`## 补充备注\n\n${meeting.notesMarkdown.trim()}`)
    }
    try {
      await navigator.clipboard.writeText(sections.join('\n\n---\n\n'))
      toast.success(ui(locale, 'feishu.copiedFormatToast'))
    } catch {
      toast.error(locale === 'zh-CN' ? '复制失败' : 'Failed to copy')
    }
  }

  const handleNotesChange = (nextText: string) => {
    setNotesValue(nextText)
    if (notesTimerRef.current) window.clearTimeout(notesTimerRef.current)
    if (nextText === lastSavedNotesRef.current) {
      pendingNotesRef.current = null
      setNotesSaveState('saved')
      return
    }
    setNotesSaveState('saving')
    const currentId = meeting.id
    pendingNotesRef.current = { meetingId: currentId, text: nextText }
    notesTimerRef.current = window.setTimeout(() => {
      pendingNotesRef.current = null
      window.meetingRelay.meetings
        .update(currentId, { notesMarkdown: nextText })
        .then((updated) => {
          if (activeMeetingIdRef.current !== currentId) return
          lastSavedNotesRef.current = nextText
          setNotesSaveState('saved')
          onMeetingDetailChange(updated)
        })
        .catch((err) => {
          if (activeMeetingIdRef.current !== currentId) return
          setNotesSaveState('idle')
          toast.error(getErrorMessage(err))
        })
    }, 600)
  }

  const handleTranscribe = async () => {
    if (pipelineActionBusy) return
    setPipelineActionBusy(true)
    try {
      const updated = await window.meetingRelay.pipeline.transcribe({
        meetingId: meeting.id,
        force: meeting.hasTranscript
      })
      onMeetingDetailChange(updated)
      setActiveTab('transcript')
    } catch (err) {
      toast.error(getErrorMessage(err))
    } finally {
      setPipelineActionBusy(false)
    }
  }

  const handleSummarize = async (templateId: string) => {
    if (pipelineActionBusy) return
    setShowTemplateMenu(false)
    setSelectedTemplateId(templateId)
    setActiveTab('summary')
    setPipelineActionBusy(true)
    try {
      const updated = await window.meetingRelay.pipeline.summarize({
        meetingId: meeting.id,
        templateId
      })
      if (updated.summaryTemplateId) {
        setSelectedTemplateId(updated.summaryTemplateId)
      }
      onMeetingDetailChange(updated)
    } catch (err) {
      toast.error(getErrorMessage(err))
    } finally {
      setPipelineActionBusy(false)
    }
  }

  const handleCancelPipeline = async () => {
    try {
      await window.meetingRelay.pipeline.cancel(meeting.id)
    } catch (err) {
      toast.error(getErrorMessage(err))
    }
  }

  const handleExportMarkdown = async () => {
    try {
      const res = await window.meetingRelay.meetings.exportMarkdown({
        meetingId: meeting.id,
        includeSummary: true,
        includeTranscript: false,
        includeNotes: true
      })
      if (res.canceled) return
      if (res.ok && res.filePath) {
        toast.success(ui(locale, 'detail.exportSuccess', { path: res.filePath }))
      } else if (res.error) {
        toast.error(res.error)
      }
    } catch (err) {
      toast.error(getErrorMessage(err))
    }
  }

  const handleOpenFolder = async () => {
    try {
      await window.meetingRelay.app.openPath(meeting.dirPath)
    } catch (err) {
      toast.error(getErrorMessage(err))
    }
  }

  const handleDeleteAudioConfirmed = async () => {
    setActionBusy(true)
    try {
      const updated = await window.meetingRelay.meetings.deleteAudio(meeting.id)
      onMeetingDetailChange(updated)
      toast.success(ui(locale, 'detail.audioDeleted'))
    } catch (err) {
      toast.error(getErrorMessage(err))
    } finally {
      setActionBusy(false)
      setConfirmDeleteAudio(false)
    }
  }

  const handleDeleteMeetingConfirmed = async () => {
    setActionBusy(true)
    // Cancel any pending debounced note save before deleting so it never races delete
    if (notesTimerRef.current) {
      window.clearTimeout(notesTimerRef.current)
      notesTimerRef.current = null
    }
    pendingNotesRef.current = null
    try {
      await window.meetingRelay.meetings.delete(meeting.id)
      toast.success(ui(locale, 'detail.meetingDeleted'))
      onMeetingDeleted(meeting.id)
    } catch (err) {
      toast.error(getErrorMessage(err))
    } finally {
      setActionBusy(false)
      setConfirmDeleteMeeting(false)
    }
  }

  return (
    <div className="flex h-full min-w-0 flex-1 flex-col bg-[#F7F8FA] dark:bg-[#0B0E14]">
      {/* Sticky Glass Header (explicit z-20 above scrollable body z-0) */}
      <header className="relative z-20 shrink-0 border-b border-[#E6E9F0] bg-white/95 px-6 py-4 backdrop-blur-md dark:border-white/[0.07] dark:bg-[#111520]/95">
        <div className="flex flex-wrap items-start justify-between gap-3">
          {/* Editable Title & Metadata */}
          <div className="min-w-0 flex-1">
            {editingTitle ? (
              <input
                type="text"
                autoFocus
                value={draftTitle}
                onChange={(e) => setDraftTitle(e.target.value)}
                onBlur={() => void commitTitle()}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    void commitTitle()
                  }
                  if (e.key === 'Escape') {
                    setDraftTitle(meeting.title)
                    setEditingTitle(false)
                  }
                }}
                className="w-full max-w-xl rounded-lg border border-indigo-400 bg-white px-2.5 py-1 text-[18px] font-semibold tracking-tight text-[#111827] focus:ring-2 focus:ring-indigo-500/20 focus:outline-none dark:bg-[#0F1117] dark:text-[#F3F4F6]"
              />
            ) : (
              <button
                type="button"
                onClick={() => setEditingTitle(true)}
                title={ui(locale, 'detail.editTitleHint')}
                className="group inline-flex max-w-full items-center gap-2 rounded-lg px-1 py-0.5 text-left transition-colors hover:bg-[#F3F4F6] dark:hover:bg-[#1C202B]"
              >
                <h1 className="truncate text-[18px] leading-snug font-semibold tracking-tight text-[#111827] dark:text-[#F3F4F6]">
                  {meeting.title}
                </h1>
                <PenLine className="h-3.5 w-3.5 shrink-0 text-[#9CA3AF] opacity-0 transition-opacity group-hover:opacity-100" />
              </button>
            )}

            {/* Metadata Pills */}
            <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-[#6B7280] dark:text-[#9CA3AF]">
              <AppBadge
                appId={meeting.appId}
                appName={meeting.appName}
                locale={locale}
                size="sm"
              />
              <span
                className={`inline-flex items-center rounded-md border px-2 py-0.5 text-[11px] font-medium ${getStatusPillClass(meeting.status)}`}
              >
                {getMeetingStatusLabel(locale, meeting.status)}
              </span>
              <span className="inline-flex items-center gap-1 tabular-nums">
                <Calendar className="h-3.5 w-3.5 text-[#9CA3AF]" />
                {formatFullDateTime(meeting.startedAt, locale)}
              </span>
              <span className="inline-flex items-center gap-1 font-mono tabular-nums">
                <Clock className="h-3.5 w-3.5 text-[#9CA3AF]" />
                {formatDuration(meeting.durationSec)}
              </span>
              {totalAudioBytes > 0 && (
                <span className="inline-flex items-center gap-1 font-mono tabular-nums">
                  <HardDrive className="h-3.5 w-3.5 text-[#9CA3AF]" />
                  {formatBytes(totalAudioBytes)}
                </span>
              )}
            </div>

            {/* Inline Meeting Tags Row (syncs 【标签】 filename prefix on disk) */}
            <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
              {(meeting.tags ?? []).map((tag) => {
                const color = getTagColor(tag)
                return (
                  <span
                    key={tag}
                    data-testid="meeting-tag-chip"
                    className={`group/tag inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11.5px] font-medium transition-colors ${color.pill}`}
                  >
                    <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${color.dot}`} />
                    <span>{tag}</span>
                    <button
                      type="button"
                      disabled={tagsBusy}
                      onClick={() =>
                        void handleUpdateTags(
                          (meeting.tags ?? []).filter((tItem) => tItem !== tag)
                        )
                      }
                      aria-label={`Remove ${tag}`}
                      className="-mr-0.5 ml-0.5 rounded p-0.25 opacity-60 transition-opacity hover:bg-black/10 hover:opacity-100 dark:hover:bg-white/15"
                    >
                      <X className="h-2.5 w-2.5" />
                    </button>
                  </span>
                )
              })}

              <button
                ref={headerTagBtnRef}
                type="button"
                data-testid="btn-add-tag"
                disabled={isRecordingThisMeeting || tagsBusy}
                onClick={() => setShowHeaderTagMenu((v) => !v)}
                className="inline-flex items-center gap-1 rounded-md border border-dashed border-[#D2D8E4] bg-transparent px-2 py-0.5 text-[11.5px] font-medium text-[#64748B] transition-colors hover:border-indigo-400 hover:bg-indigo-50/60 hover:text-[#4338CA] disabled:opacity-45 dark:border-white/[0.14] dark:text-[#94A3B8] dark:hover:border-indigo-400/60 dark:hover:bg-indigo-500/12 dark:hover:text-indigo-300"
              >
                <Plus className="h-3 w-3" />
                <span>{ui(locale, 'tags.addTag')}</span>
              </button>

              <TagManagerPopover
                open={showHeaderTagMenu}
                anchorRef={headerTagBtnRef}
                onClose={closeHeaderTagMenu}
                align="left"
                locale={locale}
                selectedTags={meeting.tags ?? []}
                allTags={allTags}
                busy={tagsBusy}
                onChangeTags={(next) => void handleUpdateTags(next)}
              />
            </div>
          </div>

          {/* Header Action Buttons */}
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {/* Transcribe / Re-transcribe */}
            <button
              type="button"
              disabled={isRecordingThisMeeting || !hasAnyAudio || isActivePipeline || pipelineActionBusy}
              onClick={() => void handleTranscribe()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#E5E7EB] bg-white px-2.5 py-1.5 text-xs font-medium text-[#374151] transition-colors hover:bg-[#F8F9FB] hover:text-[#111827] disabled:opacity-45 dark:border-[#252A36] dark:bg-[#1C202B] dark:text-slate-200 dark:hover:bg-[#242938]"
            >
              {isTranscribing ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-500" />
              ) : (
                <RefreshCw className="h-3.5 w-3.5" />
              )}
              <span>
                {meeting.hasTranscript
                  ? t(locale, 'action.retranscribe')
                  : t(locale, 'action.transcribe')}
              </span>
            </button>

            {/* Summarize Split Button with Template Dropdown */}
            <div ref={templateMenuRef} className="relative inline-flex">
              <button
                type="button"
                disabled={isRecordingThisMeeting || !meeting.hasTranscript || isActivePipeline || pipelineActionBusy}
                onClick={() => void handleSummarize(selectedTemplateId)}
                className="mr-btn-primary inline-flex items-center gap-1.5 rounded-l-lg px-2.5 py-1.5 text-xs font-medium text-white transition-all active:scale-[0.98] disabled:opacity-45"
              >
                {isSummarizing ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Sparkles className="h-3.5 w-3.5" />
                )}
                <span>
                  {meeting.hasSummary
                    ? t(locale, 'action.resummarize')
                    : t(locale, 'action.summarize')}
                </span>
              </button>
              <button
                type="button"
                disabled={isRecordingThisMeeting || !meeting.hasTranscript || isActivePipeline || pipelineActionBusy}
                onClick={() => setShowTemplateMenu((v) => !v)}
                aria-label={t(locale, 'workspace.templateLabel')}
                className="inline-flex items-center rounded-r-lg border-l border-white/20 bg-[#4F46E5] px-1.5 py-1.5 text-white transition-colors hover:bg-[#4338CA] disabled:opacity-45 dark:bg-[#6366F1] dark:hover:bg-[#818CF8]"
              >
                <ChevronDown className="h-3.5 w-3.5" />
              </button>

              <FloatingPopover
                open={showTemplateMenu}
                anchorRef={templateMenuRef}
                onClose={closeTemplateMenu}
                align="right"
                minWidth={288}
                maxHeight={380}
                className="w-80 rounded-xl border border-[#E2E6F0] bg-white p-1.5 shadow-xl shadow-slate-900/15 dark:border-white/[0.1] dark:bg-[#151926] dark:shadow-black/55"
              >
                <div className="px-2.5 py-1 text-[11px] font-semibold text-[#6B7280] dark:text-[#9CA3AF]">
                  {t(locale, 'workspace.templateLabel')}
                </div>
                <button
                  type="button"
                  onClick={() => void handleSummarize(AUTO_SUMMARY_TEMPLATE_ID)}
                  className={`flex w-full items-start justify-between gap-2 rounded-lg px-2.5 py-2 text-left transition-colors ${
                    selectedTemplateId === AUTO_SUMMARY_TEMPLATE_ID
                      ? 'bg-indigo-50 text-[#4338CA] dark:bg-indigo-500/18 dark:text-indigo-200'
                      : 'text-[#374151] hover:bg-[#F5F7FB] dark:text-slate-200 dark:hover:bg-white/[0.06]'
                  }`}
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 text-xs font-semibold">
                      <Sparkles className="h-3.5 w-3.5 shrink-0 text-[#4F46E5] dark:text-indigo-400" />
                      <span className="truncate">{ui(locale, 'template.autoName')}</span>
                    </div>
                    <div className="mt-0.5 line-clamp-2 text-[11px] text-[#6B7280] dark:text-[#9CA3AF]">
                      {ui(locale, 'template.autoDesc')}
                    </div>
                  </div>
                  {selectedTemplateId === AUTO_SUMMARY_TEMPLATE_ID && (
                    <Check className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  )}
                </button>
                <div className="my-1.5 h-px bg-[#ECEEF2] dark:bg-white/[0.07]" />
                {templates.map((tpl) => (
                  <button
                    key={tpl.id}
                    type="button"
                    onClick={() => void handleSummarize(tpl.id)}
                    className={`flex w-full items-start justify-between gap-2 rounded-lg px-2.5 py-2 text-left transition-colors ${
                      tpl.id === selectedTemplateId
                        ? 'bg-indigo-50 text-[#4338CA] dark:bg-indigo-500/18 dark:text-indigo-200'
                        : 'text-[#374151] hover:bg-[#F5F7FB] dark:text-slate-200 dark:hover:bg-white/[0.06]'
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="truncate text-xs font-medium">{tpl.name}</div>
                      <div className="mt-0.5 line-clamp-1 text-[11px] text-[#6B7280] dark:text-[#9CA3AF]">
                        {tpl.description}
                      </div>
                    </div>
                    {tpl.id === selectedTemplateId && (
                      <Check className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    )}
                  </button>
                ))}
              </FloatingPopover>
            </div>

            {/* Reserved Feishu Share / Cloud Doc Dropdown */}
            <div ref={feishuMenuRef} className="relative">
              <button
                type="button"
                data-testid="btn-feishu-share"
                disabled={isRecordingThisMeeting || feishuSharing}
                onClick={() => setShowFeishuMenu((v) => !v)}
                title={ui(locale, 'feishu.menuTitle')}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[#E5E7EB] bg-white px-2.5 py-1.5 text-xs font-medium text-[#374151] transition-colors hover:bg-[#F8F9FB] hover:text-[#111827] disabled:opacity-45 dark:border-[#252A36] dark:bg-[#1C202B] dark:text-slate-200 dark:hover:bg-[#242938]"
              >
                {feishuSharing ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-sky-500" />
                ) : (
                  <Share2 className="h-3.5 w-3.5 text-sky-600 dark:text-sky-400" />
                )}
                <span>{ui(locale, 'feishu.shareBtn')}</span>
                <ChevronDown className="h-3 w-3 opacity-60" />
              </button>

              <FloatingPopover
                open={showFeishuMenu}
                anchorRef={feishuMenuRef}
                onClose={closeFeishuMenu}
                align="right"
                minWidth={284}
                className="w-[296px] rounded-xl border border-[#E2E6F0] bg-white p-1.5 shadow-xl shadow-slate-900/15 dark:border-white/[0.1] dark:bg-[#151926] dark:shadow-black/55"
              >
                <div className="px-2.5 py-1 text-[11px] font-semibold text-[#64748B] dark:text-[#94A3B8]">
                  {ui(locale, 'feishu.menuTitle')}
                </div>

                <button
                  type="button"
                  onClick={() => void handleShareToFeishu('cloud-doc')}
                  className="flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-[#F5F7FB] dark:hover:bg-white/[0.06]"
                >
                  <CloudUpload className="mt-0.5 h-4 w-4 shrink-0 text-sky-600 dark:text-sky-400" />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-medium text-[#0F172A] dark:text-[#F1F5F9]">
                        {ui(locale, 'feishu.importCloudDoc')}
                      </span>
                      <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0.25 text-[10px] font-medium text-[#64748B] dark:bg-white/[0.08] dark:text-slate-400">
                        {ui(locale, 'feishu.reservedBadge')}
                      </span>
                    </div>
                    <div className="mt-0.5 text-[11px] text-[#64748B] dark:text-[#94A3B8]">
                      {ui(locale, 'feishu.importCloudDocDesc')}
                    </div>
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => void handleShareToFeishu('webhook-card')}
                  className="flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-[#F5F7FB] dark:hover:bg-white/[0.06]"
                >
                  <Send className="mt-0.5 h-4 w-4 shrink-0 text-indigo-600 dark:text-indigo-400" />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-medium text-[#0F172A] dark:text-[#F1F5F9]">
                        {ui(locale, 'feishu.sendWebhookCard')}
                      </span>
                      <span
                        className={`shrink-0 rounded px-1.5 py-0.25 text-[10px] font-medium ${
                          feishuEnabled && feishuWebhookConfigured
                            ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300'
                            : 'bg-slate-100 text-[#64748B] dark:bg-white/[0.08] dark:text-slate-400'
                        }`}
                      >
                        {feishuEnabled && feishuWebhookConfigured
                          ? ui(locale, 'feishu.readyBadge')
                          : ui(locale, 'feishu.unconfiguredBadge')}
                      </span>
                    </div>
                    <div className="mt-0.5 text-[11px] text-[#64748B] dark:text-[#94A3B8]">
                      {ui(locale, 'feishu.sendWebhookCardDesc')}
                    </div>
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => void handleCopyFeishuMarkdown()}
                  className="flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-[#F5F7FB] dark:hover:bg-white/[0.06]"
                >
                  <Copy className="mt-0.5 h-4 w-4 shrink-0 text-[#64748B] dark:text-slate-400" />
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-medium text-[#0F172A] dark:text-[#F1F5F9]">
                      {ui(locale, 'feishu.copyFeishuFormat')}
                    </div>
                    <div className="mt-0.5 text-[11px] text-[#64748B] dark:text-[#94A3B8]">
                      {ui(locale, 'feishu.copyFeishuFormatDesc')}
                    </div>
                  </div>
                </button>

                <div className="my-1.5 h-px bg-[#ECEEF2] dark:bg-white/[0.07]" />
                <button
                  type="button"
                  onClick={() => {
                    setShowFeishuMenu(false)
                    onOpenSettingsTab('integrations')
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs font-medium text-[#4F46E5] transition-colors hover:bg-indigo-50/70 dark:text-indigo-300 dark:hover:bg-indigo-500/12"
                >
                  <Settings className="h-3.5 w-3.5" />
                  <span>{ui(locale, 'feishu.configureLink')}</span>
                </button>
              </FloatingPopover>
            </div>

            {/* Export Markdown */}
            <button
              type="button"
              onClick={() => void handleExportMarkdown()}
              title={t(locale, 'action.exportMarkdown')}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#E5E7EB] bg-white px-2.5 py-1.5 text-xs font-medium text-[#374151] transition-colors hover:bg-[#F8F9FB] dark:border-[#252A36] dark:bg-[#1C202B] dark:text-slate-200 dark:hover:bg-[#242938]"
            >
              <Download className="h-3.5 w-3.5" />
              <span className="hidden xl:inline">{t(locale, 'action.exportMarkdown')}</span>
            </button>

            {/* Open Local Folder */}
            <button
              type="button"
              onClick={() => void handleOpenFolder()}
              title={t(locale, 'action.openFolder')}
              className="inline-flex items-center justify-center rounded-lg border border-[#E5E7EB] bg-white p-1.5 text-[#4B5563] transition-colors hover:bg-[#F8F9FB] hover:text-[#111827] dark:border-[#252A36] dark:bg-[#1C202B] dark:text-slate-300 dark:hover:bg-[#242938]"
            >
              <FolderOpen className="h-4 w-4" />
            </button>

            {/* More Dropdown */}
            <div ref={moreMenuRef} className="relative">
              <button
                type="button"
                onClick={() => setShowMoreMenu((v) => !v)}
                aria-label={ui(locale, 'detail.moreActions')}
                className="inline-flex items-center justify-center rounded-lg border border-[#E5E7EB] bg-white p-1.5 text-[#4B5563] transition-colors hover:bg-[#F8F9FB] hover:text-[#111827] dark:border-[#252A36] dark:bg-[#1C202B] dark:text-slate-300 dark:hover:bg-[#242938]"
              >
                <MoreHorizontal className="h-4 w-4" />
              </button>

              <FloatingPopover
                open={showMoreMenu}
                anchorRef={moreMenuRef}
                onClose={closeMoreMenu}
                align="right"
                minWidth={224}
                className="w-56 rounded-xl border border-[#E2E6F0] bg-white p-1.5 shadow-xl shadow-slate-900/15 dark:border-white/[0.1] dark:bg-[#151926] dark:shadow-black/55"
              >
                <button
                  type="button"
                  disabled={isRecordingThisMeeting || !hasAnyAudio}
                  onClick={() => {
                    setShowMoreMenu(false)
                    setConfirmDeleteAudio(true)
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-[#374151] transition-colors hover:bg-[#F5F7FB] disabled:opacity-40 dark:text-slate-200 dark:hover:bg-white/[0.06]"
                >
                  <VolumeX className="h-3.5 w-3.5 text-amber-500" />
                  <span>{t(locale, 'workspace.deleteAudioOnly')}</span>
                </button>
                <div className="my-1 h-px bg-[#ECEEF2] dark:bg-white/[0.07]" />
                <button
                  type="button"
                  onClick={() => {
                    setShowMoreMenu(false)
                    setConfirmDeleteMeeting(true)
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-rose-600 transition-colors hover:bg-rose-50 dark:text-rose-400 dark:hover:bg-rose-500/10"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>{t(locale, 'action.delete')}</span>
                </button>
              </FloatingPopover>
            </div>
          </div>
        </div>
      </header>

      {/* Scrollable Body (explicit z-0 below sticky header) */}
      <div className="relative z-0 min-h-0 flex-1 overflow-y-auto px-6 py-5">
        <div className="mx-auto flex max-w-4xl flex-col gap-4">
          {/* Active Two-Stage Pipeline Progress Bar */}
          {isActivePipeline && (() => {
            const rawPct = pipelineProgress?.progress ?? (isSummarizing ? 10 : 6)
            const activePct = Math.round(Math.max(4, Math.min(99, rawPct)))
            const headline = isSummarizing
              ? ui(locale, 'pipeline.stepSummarize')
              : pipelineProgress
                ? getPipelineStageLabel(pipelineProgress.stage, locale)
                : ui(locale, 'pipeline.stepTranscribe')
            return (
              <div className="animate-mr-fade-in rounded-2xl border border-indigo-200/80 bg-white p-4 shadow-sm shadow-indigo-950/[0.04] dark:border-indigo-500/30 dark:bg-[#121622]">
                {/* Two-Stage Status Pills */}
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2 text-[11.5px]">
                    <span
                      className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 font-medium tabular-nums ${
                        isTranscribing
                          ? 'bg-indigo-50 text-[#4338CA] ring-1 ring-indigo-200/80 dark:bg-indigo-500/18 dark:text-indigo-200 dark:ring-indigo-500/35'
                          : 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300'
                      }`}
                    >
                      {isTranscribing ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <CheckCircle2 className="h-3 w-3" />
                      )}
                      <span>
                        {isTranscribing
                          ? `${ui(locale, 'pipeline.stepTranscribe')} ${activePct}%`
                          : ui(locale, 'pipeline.stepTranscribeDone')}
                      </span>
                    </span>

                    <span className="text-[#CBD5E1] dark:text-slate-700">→</span>

                    <span
                      className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 font-medium tabular-nums ${
                        isSummarizing
                          ? 'bg-indigo-50 text-[#4338CA] ring-1 ring-indigo-200/80 dark:bg-indigo-500/18 dark:text-indigo-200 dark:ring-indigo-500/35'
                          : 'bg-slate-100 text-[#64748B] dark:bg-white/[0.05] dark:text-slate-400'
                      }`}
                    >
                      {isSummarizing ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Sparkles className="h-3 w-3 opacity-60" />
                      )}
                      <span>
                        {isSummarizing
                          ? `${ui(locale, 'pipeline.stepSummarize')} ${activePct}%`
                          : ui(locale, 'pipeline.stepSummarizeWaiting')}
                      </span>
                    </span>
                  </div>

                  <button
                    type="button"
                    onClick={() => void handleCancelPipeline()}
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[#E5E7EB] bg-white px-2.5 py-1 text-xs font-medium text-[#4B5563] transition-colors hover:bg-[#F8F9FB] hover:text-rose-600 dark:border-white/[0.08] dark:bg-[#191E2D] dark:text-slate-300 dark:hover:text-rose-400"
                  >
                    <X className="h-3.5 w-3.5" />
                    <span>{t(locale, 'action.cancel')}</span>
                  </button>
                </div>

                {/* Progress Bar & Live Percentage */}
                <div className="flex items-center justify-between gap-3 text-xs">
                  <div className="min-w-0">
                    <span className="font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
                      {headline}
                    </span>
                    {pipelineProgress?.message && (
                      <span className="ml-2 truncate text-[#64748B] dark:text-[#94A3B8]">
                        {pipelineProgress.message}
                      </span>
                    )}
                  </div>
                  <span className="shrink-0 font-mono text-[13px] font-bold text-[#4F46E5] tabular-nums dark:text-indigo-400">
                    {activePct}%
                  </span>
                </div>

                <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-indigo-100/90 dark:bg-indigo-950/75">
                  <div
                    style={{ width: `${activePct}%` }}
                    className="mr-progress-bar h-full rounded-full transition-all duration-300"
                  />
                </div>
              </div>
            )
          })()}

          {/* Error Notice */}
          {meeting.status === 'error' && meeting.errorMessage && !isActivePipeline && (
            <div className="flex items-start justify-between gap-3 rounded-2xl border border-rose-200 bg-rose-50/80 px-4 py-3 text-xs text-rose-800 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-200">
              <div className="flex items-start gap-2.5">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-500" />
                <div>
                  <div className="font-semibold">{ui(locale, 'detail.pipelineErrorTitle')}</div>
                  <div className="mt-0.5 leading-relaxed opacity-90">{meeting.errorMessage}</div>
                </div>
              </div>
              {((meeting.hasTranscript && !meeting.hasSummary) || hasAnyAudio) && (
                <button
                  type="button"
                  onClick={() => {
                    if (meeting.hasTranscript && !meeting.hasSummary) {
                      void handleSummarize(selectedTemplateId)
                    } else {
                      void handleTranscribe()
                    }
                  }}
                  className="shrink-0 rounded-lg border border-rose-300 bg-white px-2.5 py-1 font-medium text-rose-700 hover:bg-rose-50 dark:border-rose-500/40 dark:bg-rose-950/40 dark:text-rose-200"
                >
                  {ui(locale, 'detail.retry')}
                </button>
              )}
            </div>
          )}

          {/* Live Recording Placeholder OR Dual-track Waveform Audio Player */}
          {isRecordingThisMeeting ? (
            <div className="flex items-center gap-3.5 rounded-2xl border border-rose-200/80 bg-gradient-to-r from-rose-50/70 via-white to-white px-4 py-3.5 shadow-xs dark:border-rose-500/25 dark:from-rose-950/25 dark:via-[#161922] dark:to-[#161922]">
              <span className="relative flex h-3 w-3 shrink-0">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-rose-500 opacity-75" />
                <span className="relative inline-flex h-3 w-3 rounded-full bg-rose-500" />
              </span>
              <div className="min-w-0">
                <div className="text-[13px] font-semibold text-[#111827] dark:text-[#F3F4F6]">
                  {ui(locale, 'detail.recordingInProgressTitle')}
                </div>
                <div className="mt-0.5 text-xs text-[#6B7280] dark:text-[#9CA3AF]">
                  {ui(locale, 'detail.recordingInProgressBody')}
                </div>
              </div>
            </div>
          ) : (
            <AudioPlayer
              meeting={meeting}
              locale={locale}
              seekRequest={seekRequest}
              onTimeUpdate={setCurrentAudioSec}
            />
          )}

          {/* 3 Clean Workspace Tabs */}
          <div className="flex items-center gap-1 border-b border-[#ECEEF2] pt-1 dark:border-[#252A36]">
            {(
              [
                {
                  id: 'summary',
                  testId: 'tab-summary',
                  label: t(locale, 'workspace.tabSummary'),
                  icon: Sparkles,
                  badge: null
                },
                {
                  id: 'transcript',
                  testId: 'tab-transcript',
                  label: t(locale, 'workspace.tabTranscript'),
                  icon: FileText,
                  badge:
                    meeting.segments?.length > 0
                      ? ui(locale, 'detail.segmentsCount', { count: meeting.segments.length })
                      : null
                },
                {
                  id: 'notes',
                  testId: 'tab-notes',
                  label: t(locale, 'workspace.tabNotes'),
                  icon: StickyNote,
                  badge: null
                }
              ] as const
            ).map((tab) => {
              const Icon = tab.icon
              const isActive = activeTab === tab.id
              return (
                <button
                  key={tab.id}
                  type="button"
                  data-testid={tab.testId}
                  onClick={() => setActiveTab(tab.id)}
                  className={`relative -mb-px inline-flex items-center gap-1.5 border-b-2 px-3.5 py-2.5 text-[13px] font-medium transition-colors ${
                    isActive
                      ? 'border-[#4F46E5] text-[#4338CA] dark:border-[#6366F1] dark:text-indigo-300'
                      : 'border-transparent text-[#6B7280] hover:text-[#111827] dark:text-[#9CA3AF] dark:hover:text-[#F3F4F6]'
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                  <span>{tab.label}</span>
                  {tab.badge && (
                    <span className="rounded-full bg-[#F3F4F6] px-1.5 py-0.25 font-mono text-[10.5px] text-[#6B7280] tabular-nums dark:bg-[#1C202B] dark:text-[#9CA3AF]">
                      {tab.badge}
                    </span>
                  )}
                </button>
              )
            })}
          </div>

          {/* Active Tab Panel */}
          <div className="pb-6">
            {activeTab === 'summary' && (
              <SummaryView
                meeting={meeting}
                locale={locale}
                templates={templates}
                allTags={allTags}
                selectedTemplateId={selectedTemplateId}
                onSelectTemplateId={setSelectedTemplateId}
                streamingText={streamingSummary}
                isTranscribing={isTranscribing}
                isSummarizing={isSummarizing}
                pipelineProgress={pipelineProgress}
                hasAiKeyWarning={hasAiKeyWarning}
                tagsBusy={tagsBusy}
                onUpdateTags={(nextTags) => void handleUpdateTags(nextTags)}
                onSummarize={(tplId) => void handleSummarize(tplId)}
                onJumpToTimestamp={jumpToTimestamp}
                onOpenAiSettings={() => onOpenSettingsTab('ai')}
              />
            )}

            {activeTab === 'transcript' && (
              <TranscriptView
                meeting={meeting}
                locale={locale}
                currentAudioSec={currentAudioSec}
                isTranscribing={isTranscribing}
                pipelineProgress={pipelineProgress}
                hasAsrKeyWarning={hasAsrKeyWarning}
                onJumpToTimestamp={jumpToTimestamp}
                onRenameSpeaker={handleRenameSpeaker}
                onTranscribe={() => void handleTranscribe()}
                onOpenAsrSettings={() => onOpenSettingsTab('asr')}
              />
            )}

            {activeTab === 'notes' && (
              <div className="flex flex-col gap-2.5">
                <div className="flex items-center justify-between gap-2 px-1 text-xs text-[#6B7280] dark:text-[#9CA3AF]">
                  <span>{ui(locale, 'detail.notesHint')}</span>
                  <span className="shrink-0 font-medium">
                    {notesSaveState === 'saving' && (
                      <span className="inline-flex items-center gap-1 text-indigo-600 dark:text-indigo-400">
                        <Loader2 className="h-3 w-3 animate-spin" />
                        {ui(locale, 'detail.notesSaving')}
                      </span>
                    )}
                    {notesSaveState === 'saved' && (
                      <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400">
                        <Check className="h-3 w-3" />
                        {ui(locale, 'detail.notesSaved')}
                      </span>
                    )}
                  </span>
                </div>
                <textarea
                  value={notesValue}
                  onChange={(e) => handleNotesChange(e.target.value)}
                  placeholder={t(locale, 'workspace.notesPlaceholder')}
                  rows={14}
                  className="min-h-[320px] w-full resize-y rounded-2xl border border-[#ECEEF2] bg-white p-5 text-[14px] leading-relaxed text-[#111827] placeholder-[#9CA3AF] shadow-xs transition-colors focus:border-indigo-400 focus:ring-2 focus:ring-indigo-500/15 focus:outline-none dark:border-[#252A36] dark:bg-[#161922] dark:text-[#F3F4F6] dark:placeholder-[#6B7280] dark:focus:border-indigo-500"
                />
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Confirm Delete Audio Only */}
      <ConfirmDialog
        open={confirmDeleteAudio}
        title={ui(locale, 'detail.deleteAudioConfirmTitle')}
        description={ui(locale, 'detail.deleteAudioConfirmBody', {
          size: formatBytes(totalAudioBytes)
        })}
        confirmLabel={t(locale, 'action.confirm')}
        cancelLabel={t(locale, 'action.cancel')}
        danger
        busy={actionBusy}
        onConfirm={() => void handleDeleteAudioConfirmed()}
        onCancel={() => setConfirmDeleteAudio(false)}
      />

      {/* Confirm Delete Entire Meeting */}
      <ConfirmDialog
        open={confirmDeleteMeeting}
        title={ui(locale, 'detail.deleteMeetingTitle')}
        description={t(locale, 'workspace.deleteMeetingConfirm')}
        confirmLabel={t(locale, 'action.delete')}
        cancelLabel={t(locale, 'action.cancel')}
        danger
        busy={actionBusy}
        onConfirm={() => void handleDeleteMeetingConfirmed()}
        onCancel={() => setConfirmDeleteMeeting(false)}
      />
    </div>
  )
}
