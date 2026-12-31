import { useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Check,
  Clock,
  Copy,
  FileText,
  Key,
  Loader2,
  PenLine,
  Search,
  Sparkles,
  Wand2,
  X
} from 'lucide-react'
import { t } from '../../../shared/i18n'
import type {
  LocaleCode,
  MeetingDetail,
  PipelineProgressEvent,
  TermCorrection,
  TranscriptSegment
} from '../../../shared/types'
import { escapeRegExp, formatTimestamp } from '../lib/format'
import { getUpstreamStageLabel, ui } from '../lib/uiText'
import { useToast } from './Toast'

interface TranscriptViewProps {
  meeting: MeetingDetail
  locale: LocaleCode
  currentAudioSec: number
  isTranscribing: boolean
  pipelineProgress: PipelineProgressEvent | null
  hasAsrKeyWarning: boolean
  includeTimestampsInExport?: boolean
  onJumpToTimestamp: (sec: number) => void
  onRenameSpeaker: (speakerKey: string, newName: string) => Promise<void>
  onTranscribe: () => void
  onOpenAsrSettings: () => void
}

const DIARIZED_SPEAKER_STYLES = [
  {
    badge:
      'bg-emerald-50 text-emerald-700 hover:bg-emerald-100 dark:bg-emerald-500/15 dark:text-emerald-300 dark:hover:bg-emerald-500/25',
    border: 'border-l-emerald-400/80 dark:border-l-emerald-500/60'
  },
  {
    badge:
      'bg-sky-50 text-sky-700 hover:bg-sky-100 dark:bg-sky-500/15 dark:text-sky-300 dark:hover:bg-sky-500/25',
    border: 'border-l-sky-400/80 dark:border-l-sky-500/60'
  },
  {
    badge:
      'bg-violet-50 text-violet-700 hover:bg-violet-100 dark:bg-violet-500/15 dark:text-violet-300 dark:hover:bg-violet-500/25',
    border: 'border-l-violet-400/80 dark:border-l-violet-500/60'
  },
  {
    badge:
      'bg-amber-50 text-amber-700 hover:bg-amber-100 dark:bg-amber-500/15 dark:text-amber-300 dark:hover:bg-amber-500/25',
    border: 'border-l-amber-400/80 dark:border-l-amber-500/60'
  },
  {
    badge:
      'bg-rose-50 text-rose-700 hover:bg-rose-100 dark:bg-rose-500/15 dark:text-rose-300 dark:hover:bg-rose-500/25',
    border: 'border-l-rose-400/80 dark:border-l-rose-500/60'
  }
] as const

function isGenericTrackSpeaker(raw: string): boolean {
  return raw === '我' || raw === '对方' || raw === 'Me' || raw === 'Remote'
}

function getSpeakerStyle(seg: TranscriptSegment): { badge: string; border: string } {
  if (seg.track === 'mic' && (!seg.speaker?.trim() || isGenericTrackSpeaker(seg.speaker.trim()))) {
    return {
      badge:
        'bg-indigo-50 text-[#4338CA] hover:bg-indigo-100 dark:bg-indigo-500/15 dark:text-indigo-300 dark:hover:bg-indigo-500/25',
      border: 'border-l-indigo-400/80 dark:border-l-indigo-500/60'
    }
  }
  const key = seg.speaker?.trim() || seg.track
  let hash = 0
  for (let i = 0; i < key.length; i++) {
    hash = (hash * 31 + key.charCodeAt(i)) >>> 0
  }
  return DIARIZED_SPEAKER_STYLES[hash % DIARIZED_SPEAKER_STYLES.length]
}

function renderSegmentText(
  text: string,
  corrections: TermCorrection[] | undefined,
  searchQuery: string,
  locale: LocaleCode
): ReactNode {
  const activeCorrections = (corrections ?? []).filter((c) => c.to && c.to.trim())
  const queryTrimmed = searchQuery.trim()

  // First annotate corpus corrections, then highlight search matches inside plain text chunks
  type Chunk =
    | { kind: 'text'; value: string }
    | { kind: 'correction'; value: string; correction: TermCorrection }

  let chunks: Chunk[] = [{ kind: 'text', value: text }]

  if (activeCorrections.length > 0) {
    // Deduplicate by target term, longest first
    const uniqueByTo = new Map<string, TermCorrection>()
    for (const c of activeCorrections) {
      if (!uniqueByTo.has(c.to)) uniqueByTo.set(c.to, c)
    }
    const sorted = Array.from(uniqueByTo.values()).sort((a, b) => b.to.length - a.to.length)
    const pattern = new RegExp(`(${sorted.map((c) => escapeRegExp(c.to)).join('|')})`, 'g')

    const nextChunks: Chunk[] = []
    for (const chunk of chunks) {
      if (chunk.kind !== 'text') {
        nextChunks.push(chunk)
        continue
      }
      const parts = chunk.value.split(pattern)
      for (const part of parts) {
        if (!part) continue
        const corr = uniqueByTo.get(part)
        if (corr) {
          nextChunks.push({ kind: 'correction', value: part, correction: corr })
        } else {
          nextChunks.push({ kind: 'text', value: part })
        }
      }
    }
    chunks = nextChunks
  }

  const highlightSearch = (str: string, keyPrefix: string): ReactNode => {
    if (!queryTrimmed) return str
    const re = new RegExp(`(${escapeRegExp(queryTrimmed)})`, 'gi')
    const parts = str.split(re)
    return parts.map((p, idx) =>
      p.toLowerCase() === queryTrimmed.toLowerCase() ? (
        <mark
          key={`${keyPrefix}-${idx}`}
          className="rounded bg-amber-200/80 px-0.5 text-slate-900 dark:bg-amber-400/30 dark:text-amber-100"
        >
          {p}
        </mark>
      ) : (
        <span key={`${keyPrefix}-${idx}`}>{p}</span>
      )
    )
  }

  return chunks.map((chunk, i) => {
    if (chunk.kind === 'correction') {
      const tip = ui(locale, 'transcript.correctedTooltip', {
        from: chunk.correction.from,
        to: chunk.correction.to
      })
      return (
        <span
          key={i}
          title={tip}
          className="group/corr relative inline-flex items-baseline rounded-xs bg-emerald-50/90 px-1 font-medium text-emerald-800 underline decoration-emerald-400/80 decoration-dotted underline-offset-3 dark:bg-emerald-500/15 dark:text-emerald-300 dark:decoration-emerald-400/60"
        >
          {highlightSearch(chunk.value, `c-${i}`)}
          <span className="pointer-events-none absolute bottom-full left-1/2 z-30 mb-1.5 hidden -translate-x-1/2 rounded-lg bg-[#111827] px-2.5 py-1 text-[11px] font-normal whitespace-nowrap text-white shadow-md group-hover/corr:block dark:bg-slate-100 dark:text-slate-900">
            {tip}
          </span>
        </span>
      )
    }
    return <span key={i}>{highlightSearch(chunk.value, `t-${i}`)}</span>
  })
}

export function TranscriptView({
  meeting,
  locale,
  currentAudioSec,
  isTranscribing,
  pipelineProgress,
  hasAsrKeyWarning,
  includeTimestampsInExport = false,
  onJumpToTimestamp,
  onRenameSpeaker,
  onTranscribe,
  onOpenAsrSettings
}: TranscriptViewProps) {
  const toast = useToast()
  const [filterQuery, setFilterQuery] = useState('')
  const [editingSpeakerKey, setEditingSpeakerKey] = useState<string | null>(null)
  const [editingSegmentId, setEditingSegmentId] = useState<string | null>(null)
  const [draftSpeakerName, setDraftSpeakerName] = useState('')
  const [copied, setCopied] = useState(false)
  const renameOriginalRef = useRef('')
  const renameCommittedRef = useRef(false)

  const segments = meeting.segments ?? []

  const getSpeakerAliasKey = (seg: TranscriptSegment): string => {
    const raw = seg.speaker?.trim()
    if (raw && !isGenericTrackSpeaker(raw)) {
      return raw
    }
    return seg.track
  }

  const getSpeakerLabel = (seg: TranscriptSegment): string => {
    const raw = seg.speaker?.trim()
    if (raw) {
      const bySpeaker = meeting.speakerAliases?.[raw]?.trim()
      if (bySpeaker) return bySpeaker
      if (!isGenericTrackSpeaker(raw)) return raw
    }
    const byTrack = meeting.speakerAliases?.[seg.track]?.trim()
    if (byTrack) return byTrack
    if (raw) return raw
    return seg.track === 'mic'
      ? t(locale, 'workspace.speakerMe')
      : t(locale, 'workspace.speakerRemote')
  }

  const filteredSegments = useMemo(() => {
    const q = filterQuery.trim().toLowerCase()
    if (!q) return segments
    return segments.filter(
      (seg) =>
        seg.text.toLowerCase().includes(q) ||
        getSpeakerLabel(seg).toLowerCase().includes(q)
    )
  }, [segments, filterQuery, meeting.speakerAliases, locale])

  const beginInlineRename = (seg: TranscriptSegment) => {
    const current = getSpeakerLabel(seg)
    renameOriginalRef.current = current
    renameCommittedRef.current = false
    setEditingSpeakerKey(getSpeakerAliasKey(seg))
    setEditingSegmentId(seg.id)
    setDraftSpeakerName(current)
  }

  const commitInlineRename = async () => {
    if (renameCommittedRef.current) return
    renameCommittedRef.current = true
    const key = editingSpeakerKey
    const nextName = draftSpeakerName.trim()
    const original = renameOriginalRef.current.trim()
    setEditingSpeakerKey(null)
    setEditingSegmentId(null)
    if (!key || !nextName || nextName === original) return
    await onRenameSpeaker(key, nextName)
  }

  const handleCopyAll = async () => {
    if (segments.length === 0) return
    const text = segments
      .map((s) =>
        includeTimestampsInExport
          ? `[${formatTimestamp(s.startSec)}] ${getSpeakerLabel(s)}: ${s.text}`
          : `${getSpeakerLabel(s)}: ${s.text}`
      )
      .join('\n')
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      toast.success(ui(locale, 'transcript.copied'))
      window.setTimeout(() => setCopied(false), 1800)
    } catch {
      toast.error(locale === 'zh-CN' ? '复制失败' : 'Failed to copy')
    }
  }

  if (segments.length === 0) {
    if (isTranscribing) {
      const isIndeterminate = pipelineProgress
        ? Boolean(pipelineProgress.indeterminate || pipelineProgress.progress <= 0)
        : true
      const pct = Math.round(Math.max(1, Math.min(99, pipelineProgress?.progress ?? 0)))
      const stageHeadline =
        getUpstreamStageLabel(locale, pipelineProgress?.upstreamStage, false) ??
        ui(locale, 'pipeline.stepTranscribe')
      const statusMessage = pipelineProgress?.message?.trim() || ''
      const statusDetail = pipelineProgress?.detail?.trim() || ''
      const showDetail =
        statusDetail.length > 0 &&
        statusDetail !== stageHeadline &&
        (!statusMessage ||
          !statusMessage.replace(/\s+/g, '').includes(statusDetail.replace(/\s+/g, '')))
      return (
        <div className="mr-card flex flex-col items-center justify-center rounded-2xl px-6 py-14 text-center">
          <div className="mb-3.5 flex h-12 w-12 items-center justify-center rounded-2xl bg-indigo-50 text-[#4F46E5] dark:bg-indigo-500/15 dark:text-indigo-400">
            <Loader2 className="h-5 w-5 animate-spin" />
          </div>
          <div className="flex items-center gap-2 text-[14px] font-semibold text-[#111827] dark:text-[#F3F4F6]">
            <span>{stageHeadline}</span>
            {!isIndeterminate && (
              <span className="font-mono text-[#4F46E5] tabular-nums dark:text-indigo-400">
                {pct}%
              </span>
            )}
          </div>
          {statusMessage && (
            <p className="mt-1.5 max-w-md break-words text-xs leading-relaxed text-[#6B7280] dark:text-[#9CA3AF]">
              {statusMessage}
            </p>
          )}
          {showDetail && (
            <p className="mt-1 max-w-md break-words text-[11px] leading-relaxed text-[#94A3B8] dark:text-[#64748B]">
              {statusDetail}
            </p>
          )}
          <div className="mt-5 h-2 w-full max-w-sm overflow-hidden rounded-full bg-indigo-100 dark:bg-indigo-950/70">
            {isIndeterminate ? (
              <div className="mr-indeterminate-bar h-full w-2/5 rounded-full bg-gradient-to-r from-[#4F46E5] via-[#6366F1] to-[#7C3AED] dark:from-[#6366F1] dark:via-[#818CF8] dark:to-[#A78BFA]" />
            ) : (
              <div
                style={{ transform: `translateX(-${100 - pct}%)` }}
                className="h-full w-full rounded-full bg-gradient-to-r from-[#4F46E5] via-[#6366F1] to-[#7C3AED] transition-transform duration-300 ease-out dark:from-[#6366F1] dark:via-[#818CF8] dark:to-[#A78BFA]"
              />
            )}
          </div>
        </div>
      )
    }

    return (
      <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-[#D1D5DB] bg-white/70 px-6 py-14 text-center dark:border-[#2A3040] dark:bg-[#161922]/60">
        <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-indigo-50 text-[#4F46E5] dark:bg-indigo-500/15 dark:text-indigo-400">
          <FileText className="h-5 w-5" />
        </div>
        <p className="max-w-md text-[13.5px] font-medium text-[#111827] dark:text-[#F3F4F6]">
          {t(locale, 'workspace.emptyTranscript')}
        </p>

        {hasAsrKeyWarning && (
          <div className="mt-3 flex items-center gap-2 rounded-xl border border-amber-200 bg-amber-50/80 px-3.5 py-2 text-xs text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300">
            <Key className="h-3.5 w-3.5 shrink-0" />
            <span>{ui(locale, 'transcript.needAsrKeyHint')}</span>
            <button
              type="button"
              onClick={onOpenAsrSettings}
              className="font-semibold underline hover:opacity-80"
            >
              {ui(locale, 'detail.openSettingsAsr')}
            </button>
          </div>
        )}

        {(meeting.hasMicAudio || meeting.hasSystemAudio) && (
          <button
            type="button"
            disabled={isTranscribing}
            onClick={onTranscribe}
            className="mt-5 inline-flex items-center gap-1.5 rounded-xl bg-[#4F46E5] px-4 py-2 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-[#4338CA] disabled:opacity-50 dark:bg-[#6366F1] dark:hover:bg-[#818CF8]"
          >
            <Sparkles className="h-3.5 w-3.5" />
            <span>{ui(locale, 'transcript.startTranscribeNow')}</span>
          </button>
        )}
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-3">
      {/* Transcript Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-[#ECEEF2] bg-[#F8F9FB]/80 px-3.5 py-2 dark:border-[#252A36] dark:bg-[#141720]">
        <div className="relative min-w-[200px] flex-1 max-w-sm">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[#9CA3AF]" />
          <input
            type="text"
            value={filterQuery}
            onChange={(e) => setFilterQuery(e.target.value)}
            placeholder={ui(locale, 'transcript.searchPlaceholder')}
            className="w-full rounded-lg border border-[#E5E7EB] bg-white py-1.5 pr-7 pl-8 text-xs text-[#111827] placeholder-[#9CA3AF] focus:border-indigo-400 focus:ring-2 focus:ring-indigo-500/15 focus:outline-none dark:border-[#252A36] dark:bg-[#1C202B] dark:text-[#F3F4F6]"
          />
          {filterQuery && (
            <button
              type="button"
              onClick={() => setFilterQuery('')}
              className="absolute top-1/2 right-2 -translate-y-1/2 text-[#9CA3AF] hover:text-[#374151] dark:hover:text-slate-200"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        <div className="flex items-center gap-2.5">
          {filterQuery.trim() && (
            <span className="text-xs font-medium text-indigo-600 dark:text-indigo-400">
              {ui(locale, 'transcript.matchesFound', { count: filteredSegments.length })}
            </span>
          )}
          <span className="hidden text-[11.5px] text-[#6B7280] md:inline dark:text-[#9CA3AF]">
            {ui(locale, 'transcript.clickToRename')}
          </span>
          <button
            type="button"
            onClick={handleCopyAll}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[#E5E7EB] bg-white px-2.5 py-1.5 text-xs font-medium text-[#374151] transition-colors hover:bg-[#F8F9FB] dark:border-[#252A36] dark:bg-[#1C202B] dark:text-slate-200 dark:hover:bg-[#242938]"
          >
            {copied ? (
              <Check className="h-3.5 w-3.5 text-emerald-500" />
            ) : (
              <Copy className="h-3.5 w-3.5" />
            )}
            <span>{copied ? t(locale, 'action.copied') : ui(locale, 'transcript.copyAll')}</span>
          </button>
        </div>
      </div>

      {/* Segments Timeline */}
      {filteredSegments.length === 0 ? (
        <div className="rounded-2xl border border-[#ECEEF2] bg-white py-10 text-center text-xs text-[#6B7280] dark:border-[#252A36] dark:bg-[#161922] dark:text-[#9CA3AF]">
          {ui(locale, 'transcript.noFilterMatch', { query: filterQuery })}
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {filteredSegments.map((seg) => {
            const isPlayingHere =
              currentAudioSec > 0 &&
              currentAudioSec >= seg.startSec &&
              currentAudioSec <= Math.max(seg.endSec, seg.startSec + 0.5)
            const isEditingHere = editingSegmentId === seg.id
            const speakerLabel = getSpeakerLabel(seg)
            const speakerStyle = getSpeakerStyle(seg)
            const hasCorrections = Boolean(seg.corrections && seg.corrections.length > 0)

            return (
              <div
                key={seg.id}
                className={`group rounded-2xl border border-l-[3px] px-4 py-3 transition-all duration-150 ${speakerStyle.border} ${
                  isPlayingHere
                    ? 'border-indigo-300 bg-indigo-50/45 shadow-xs dark:border-indigo-500/45 dark:bg-indigo-500/10'
                    : 'border-[#E6EAF2] bg-white hover:border-[#D5DBE8] hover:shadow-2xs dark:border-white/[0.07] dark:bg-[#121622] dark:hover:border-white/[0.14]'
                }`}
              >
                <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    {/* Speaker Badge (inline click-to-rename) */}
                    {isEditingHere ? (
                      <div className="flex items-center gap-1.5">
                        <input
                          type="text"
                          autoFocus
                          value={draftSpeakerName}
                          onChange={(e) => setDraftSpeakerName(e.target.value)}
                          onBlur={() => void commitInlineRename()}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault()
                              void commitInlineRename()
                            }
                            if (e.key === 'Escape') {
                              renameCommittedRef.current = true
                              setEditingSpeakerKey(null)
                              setEditingSegmentId(null)
                            }
                          }}
                          className="w-28 rounded-md border border-indigo-400 bg-white px-2 py-0.5 text-xs font-semibold text-[#111827] focus:ring-2 focus:ring-indigo-500/20 focus:outline-none dark:bg-[#0B0E15] dark:text-[#F3F4F6]"
                        />
                        <span className="text-[10.5px] text-[#9CA3AF]">
                          {ui(locale, 'transcript.renameHint')}
                        </span>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => beginInlineRename(seg)}
                        title={ui(locale, 'transcript.clickToRename')}
                        className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-xs font-semibold transition-colors ${speakerStyle.badge}`}
                      >
                        <span>{speakerLabel}</span>
                        <PenLine className="h-2.5 w-2.5 opacity-0 transition-opacity group-hover:opacity-75" />
                      </button>
                    )}

                    {/* Clickable Timestamp */}
                    <button
                      type="button"
                      onClick={() => onJumpToTimestamp(seg.startSec)}
                      className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-mono text-[11.5px] text-[#6B7280] tabular-nums transition-colors hover:bg-indigo-50 hover:text-[#4F46E5] dark:text-[#9CA3AF] dark:hover:bg-indigo-500/15 dark:hover:text-indigo-300"
                    >
                      <Clock className="h-3 w-3" />
                      <span>{formatTimestamp(seg.startSec)}</span>
                    </button>
                  </div>

                  {hasCorrections && (
                    <span
                      title={seg.corrections
                        ?.map((c) => `${c.from} → ${c.to}`)
                        .join(' · ')}
                      className="inline-flex items-center gap-1 rounded-md bg-emerald-50 px-1.5 py-0.5 text-[10.5px] font-medium text-emerald-700 dark:bg-emerald-500/12 dark:text-emerald-300"
                    >
                      <Wand2 className="h-2.5 w-2.5" />
                      <span>{ui(locale, 'transcript.correctedBadge')}</span>
                    </span>
                  )}
                </div>

                <p className="text-[14px] leading-relaxed text-[#1F2937] dark:text-[#E5E7EB]">
                  {renderSegmentText(seg.text, seg.corrections, filterQuery, locale)}
                </p>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
