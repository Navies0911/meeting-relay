import { useEffect, useRef, useState } from 'react'
import {
  AlertCircle,
  Calendar,
  Check,
  ChevronDown,
  Clock,
  Download,
  FileText,
  FolderOpen,
  HardDrive,
  Loader2,
  MoreHorizontal,
  PenLine,
  RefreshCw,
  Sparkles,
  StickyNote,
  Trash2,
  VolumeX,
  X
} from 'lucide-react'
import { getMeetingStatusLabel, t } from '../../../shared/i18n'
import type {
  AudioTrackType,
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
import { ui } from '../lib/uiText'
import { AppBadge } from './AppBadge'
import { AudioPlayer } from './AudioPlayer'
import { ConfirmDialog } from './ConfirmDialog'
import { SummaryView } from './SummaryView'
import { useToast } from './Toast'
import { TranscriptView } from './TranscriptView'

type DetailTab = 'summary' | 'transcript' | 'notes'

interface MeetingDetailViewProps {
  meeting: MeetingDetail
  locale: LocaleCode
  templates: SummaryTemplate[]
  defaultTemplateId: string
  pipelineProgress: PipelineProgressEvent | null
  streamingSummary: string | null
  initialJumpSec: { meetingId: string; sec: number; nonce: number } | null
  hasAsrKeyWarning: boolean
  hasAiKeyWarning: boolean
  onMeetingDetailChange: (updated: MeetingDetail) => void
  onMeetingDeleted: (meetingId: string) => void
  onOpenSettingsTab: (tab: 'asr' | 'ai') => void
}

export function MeetingDetailView({
  meeting,
  locale,
  templates,
  defaultTemplateId,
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
    meeting.summaryTemplateId || defaultTemplateId || templates[0]?.id || 'business-client'
  )

  // Inline title editing
  const [editingTitle, setEditingTitle] = useState(false)
  const [draftTitle, setDraftTitle] = useState(meeting.title)

  // Dropdown menus
  const [showTemplateMenu, setShowTemplateMenu] = useState(false)
  const [showMoreMenu, setShowMoreMenu] = useState(false)
  const templateMenuRef = useRef<HTMLDivElement | null>(null)
  const moreMenuRef = useRef<HTMLDivElement | null>(null)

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
      meeting.summaryTemplateId || defaultTemplateId || templates[0]?.id || 'business-client'
    )
  }, [meeting.id])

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

  // Close menus on outside click
  useEffect(() => {
    const onPointerDown = (e: MouseEvent) => {
      if (templateMenuRef.current && !templateMenuRef.current.contains(e.target as Node)) {
        setShowTemplateMenu(false)
      }
      if (moreMenuRef.current && !moreMenuRef.current.contains(e.target as Node)) {
        setShowMoreMenu(false)
      }
    }
    window.addEventListener('mousedown', onPointerDown)
    return () => window.removeEventListener('mousedown', onPointerDown)
  }, [])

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

  const isTranscribing =
    meeting.status === 'transcribing' ||
    Boolean(
      pipelineProgress &&
        ['preparing', 'vad', 'transcribing', 'merging', 'correcting'].includes(
          pipelineProgress.stage
        )
    )

  const isSummarizing =
    meeting.status === 'summarizing' ||
    pipelineProgress?.stage === 'summarizing' ||
    streamingSummary !== null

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

  const handleRenameSpeaker = async (track: AudioTrackType, newName: string) => {
    try {
      const nextAliases = { ...(meeting.speakerAliases ?? {}), [track]: newName }
      const updated = await window.meetingRelay.meetings.update(meeting.id, {
        speakerAliases: nextAliases
      })
      onMeetingDetailChange(updated)
      toast.success(ui(locale, 'detail.speakersSaved'))
    } catch (err) {
      toast.error(getErrorMessage(err))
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
        includeTranscript: true,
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
    <div className="flex h-full min-w-0 flex-1 flex-col bg-[#F8F9FB] dark:bg-[#0F1117]">
      {/* Sticky Header */}
      <header className="shrink-0 border-b border-[#ECEEF2] bg-white px-6 py-4 dark:border-[#252A36] dark:bg-[#141720]">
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
                className="inline-flex items-center gap-1.5 rounded-l-lg bg-[#4F46E5] px-2.5 py-1.5 text-xs font-medium text-white transition-colors hover:bg-[#4338CA] disabled:opacity-45 dark:bg-[#6366F1] dark:hover:bg-[#818CF8]"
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

              {showTemplateMenu && (
                <div className="animate-mr-fade-in absolute top-full right-0 z-30 mt-1.5 w-72 rounded-xl border border-[#E5E7EB] bg-white p-1.5 shadow-lg dark:border-[#252A36] dark:bg-[#161922]">
                  <div className="px-2.5 py-1 text-[11px] font-semibold text-[#6B7280] dark:text-[#9CA3AF]">
                    {t(locale, 'workspace.templateLabel')}
                  </div>
                  {templates.map((tpl) => (
                    <button
                      key={tpl.id}
                      type="button"
                      onClick={() => void handleSummarize(tpl.id)}
                      className={`flex w-full items-start justify-between gap-2 rounded-lg px-2.5 py-2 text-left transition-colors ${
                        tpl.id === selectedTemplateId
                          ? 'bg-indigo-50 text-[#4338CA] dark:bg-indigo-500/15 dark:text-indigo-300'
                          : 'text-[#374151] hover:bg-[#F8F9FB] dark:text-slate-200 dark:hover:bg-[#1C202B]'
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
                </div>
              )}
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

              {showMoreMenu && (
                <div className="animate-mr-fade-in absolute top-full right-0 z-30 mt-1.5 w-56 rounded-xl border border-[#E5E7EB] bg-white p-1.5 shadow-lg dark:border-[#252A36] dark:bg-[#161922]">
                  <button
                    type="button"
                    disabled={isRecordingThisMeeting || !hasAnyAudio}
                    onClick={() => {
                      setShowMoreMenu(false)
                      setConfirmDeleteAudio(true)
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-[#374151] transition-colors hover:bg-[#F8F9FB] disabled:opacity-40 dark:text-slate-200 dark:hover:bg-[#1C202B]"
                  >
                    <VolumeX className="h-3.5 w-3.5 text-amber-500" />
                    <span>{t(locale, 'workspace.deleteAudioOnly')}</span>
                  </button>
                  <div className="my-1 h-px bg-[#ECEEF2] dark:bg-[#252A36]" />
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
                </div>
              )}
            </div>
          </div>
        </div>
      </header>

      {/* Scrollable Body */}
      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
        <div className="mx-auto flex max-w-4xl flex-col gap-4">
          {/* Active Pipeline Progress Bar */}
          {isActivePipeline && pipelineProgress && (
            <div className="animate-mr-fade-in rounded-2xl border border-indigo-200/80 bg-white p-4 shadow-xs dark:border-indigo-500/30 dark:bg-[#161922]">
              <div className="flex items-center justify-between gap-3">
                <div className="flex min-w-0 items-center gap-2.5">
                  <Loader2 className="h-4 w-4 shrink-0 animate-spin text-[#4F46E5] dark:text-indigo-400" />
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 text-xs font-semibold text-[#111827] dark:text-[#F3F4F6]">
                      <span>{getPipelineStageLabel(pipelineProgress.stage, locale)}</span>
                      <span className="font-mono text-[#4F46E5] tabular-nums dark:text-indigo-400">
                        {Math.round(Math.max(0, Math.min(100, pipelineProgress.progress)))}%
                      </span>
                    </div>
                    <p className="mt-0.5 truncate text-xs text-[#6B7280] dark:text-[#9CA3AF]">
                      {pipelineProgress.message}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => void handleCancelPipeline()}
                  className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[#E5E7EB] bg-white px-2.5 py-1 text-xs font-medium text-[#4B5563] transition-colors hover:bg-[#F8F9FB] hover:text-rose-600 dark:border-[#252A36] dark:bg-[#1C202B] dark:text-slate-300 dark:hover:text-rose-400"
                >
                  <X className="h-3.5 w-3.5" />
                  <span>{t(locale, 'action.cancel')}</span>
                </button>
              </div>
              <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-indigo-100 dark:bg-indigo-950/60">
                <div
                  style={{
                    width: `${Math.max(4, Math.min(100, pipelineProgress.progress))}%`
                  }}
                  className="h-full rounded-full bg-[#4F46E5] transition-all duration-300 dark:bg-[#6366F1]"
                />
              </div>
            </div>
          )}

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
                selectedTemplateId={selectedTemplateId}
                onSelectTemplateId={setSelectedTemplateId}
                streamingText={streamingSummary}
                isSummarizing={isSummarizing}
                hasAiKeyWarning={hasAiKeyWarning}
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
