import { useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  Loader2,
  Mic,
  Radio,
  Search,
  Square,
  Upload,
  X
} from 'lucide-react'
import { getMeetingStatusLabel, t } from '../../../shared/i18n'
import type {
  LocaleCode,
  MeetingRecord,
  PipelineProgressEvent,
  SearchResult
} from '../../../shared/types'
import {
  escapeRegExp,
  formatDuration,
  formatShortDate,
  formatTimeOfDay,
  getDateGroupKey,
  getErrorMessage,
  getStatusPillClass,
  type DateGroupKey
} from '../lib/format'
import { ui } from '../lib/uiText'
import { AppBadge } from './AppBadge'

interface MeetingListProps {
  meetings: MeetingRecord[]
  loading: boolean
  selectedMeetingId: string | null
  onSelectMeeting: (meetingId: string, jumpToSec?: number) => void
  pipelineByMeeting: Record<string, PipelineProgressEvent>
  locale: LocaleCode
  isRecording: boolean
  recordingBusy: boolean
  onToggleRecording: () => void
  onImportAudio: () => void
  importingAudio: boolean
}

function HighlightSnippet({ text, query }: { text: string; query: string }): ReactNode {
  const cleanText = text.replace(/<\/?mark>/gi, '')
  const tokens = query
    .trim()
    .split(/\s+/)
    .filter((tok) => tok.length > 0)
  if (tokens.length === 0) return cleanText

  const pattern = new RegExp(`(${tokens.map(escapeRegExp).join('|')})`, 'gi')
  const parts = cleanText.split(pattern)

  return parts.map((part, i) => {
    const isMatch = tokens.some((tok) => part.toLowerCase() === tok.toLowerCase())
    if (isMatch) {
      return (
        <mark
          key={i}
          className="rounded bg-indigo-100/90 px-0.5 text-indigo-900 dark:bg-indigo-500/30 dark:text-indigo-200"
        >
          {part}
        </mark>
      )
    }
    return <span key={i}>{part}</span>
  })
}

const GROUP_ORDER: DateGroupKey[] = ['today', 'yesterday', 'last7days', 'earlier']

export function MeetingList({
  meetings,
  loading,
  selectedMeetingId,
  onSelectMeeting,
  pipelineByMeeting,
  locale,
  isRecording,
  recordingBusy,
  onToggleRecording,
  onImportAudio,
  importingAudio
}: MeetingListProps) {
  const [query, setQuery] = useState('')
  const [searching, setSearching] = useState(false)
  const [searchResults, setSearchResults] = useState<SearchResult[] | null>(null)
  const [searchError, setSearchError] = useState<string | null>(null)

  const meetingIdSet = useMemo(() => new Set(meetings.map((m) => m.id)), [meetings])

  const visibleSearchResults = useMemo(() => {
    if (!searchResults) return null
    return searchResults.filter((hit) => meetingIdSet.has(hit.meetingId))
  }, [searchResults, meetingIdSet])

  // Fingerprint meeting IDs + updatedAt so search results refresh cleanly if meetings change/delete
  const meetingsVersion = useMemo(
    () => meetings.map((m) => `${m.id}:${m.updatedAt}`).join('|'),
    [meetings]
  )

  useEffect(() => {
    const trimmed = query.trim()
    if (!trimmed) {
      setSearchResults(null)
      setSearchError(null)
      setSearching(false)
      return
    }

    let cancelled = false
    setSearching(true)
    const timer = window.setTimeout(() => {
      if (!window.meetingRelay?.meetings?.search) {
        setSearching(false)
        return
      }
      window.meetingRelay.meetings
        .search(trimmed, 40)
        .then((res) => {
          if (cancelled) return
          setSearchResults(res)
          setSearchError(null)
        })
        .catch((err) => {
          if (cancelled) return
          setSearchError(getErrorMessage(err))
          setSearchResults([])
        })
        .finally(() => {
          if (!cancelled) setSearching(false)
        })
    }, 200)

    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [query, meetingsVersion])

  const groupedMeetings = useMemo(() => {
    const now = new Date()
    const buckets: Record<DateGroupKey, MeetingRecord[]> = {
      today: [],
      yesterday: [],
      last7days: [],
      earlier: []
    }
    for (const m of meetings) {
      const key = getDateGroupKey(m.startedAt || m.createdAt, now)
      buckets[key].push(m)
    }
    return GROUP_ORDER.map((key) => ({
      key,
      label: ui(locale, `date.${key}` as const),
      items: buckets[key]
    })).filter((g) => g.items.length > 0)
  }, [meetings, locale])

  const getMatchSourceLabel = (src: SearchResult['matchSource']): string => {
    switch (src) {
      case 'title':
        return ui(locale, 'list.matchTitle')
      case 'transcript':
        return ui(locale, 'list.matchTranscript')
      case 'summary':
        return ui(locale, 'list.matchSummary')
      case 'notes':
        return ui(locale, 'list.matchNotes')
    }
  }

  return (
    <section className="flex h-full w-[272px] shrink-0 flex-col border-r border-[#E6EAF2] bg-[#F5F7FB]/80 xl:w-[312px] dark:border-white/[0.07] dark:bg-[#0E121B]">
      {/* Search + Compact Action Bar */}
      <div className="relative z-10 flex flex-col gap-2.5 border-b border-[#E6EAF2] bg-white/90 p-3.5 backdrop-blur-md dark:border-white/[0.07] dark:bg-[#10141F]/90">
        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-[#9CA3AF]" />
          <input
            type="text"
            data-testid="meeting-search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={ui(locale, 'list.searchPlaceholderShort')}
            className="w-full rounded-xl border border-[#E5E7EB] bg-[#F8F9FB] py-2 pr-8 pl-8.5 text-[12.5px] text-[#111827] placeholder-[#9CA3AF] transition-all focus:border-indigo-400 focus:bg-white focus:ring-2 focus:ring-indigo-500/15 focus:outline-none dark:border-[#252A36] dark:bg-[#0F1117] dark:text-[#F3F4F6] dark:placeholder-[#6B7280] dark:focus:border-indigo-500 dark:focus:bg-[#161922]"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              aria-label={ui(locale, 'list.clearSearch')}
              className="absolute top-1/2 right-2.5 -translate-y-1/2 rounded-md p-0.5 text-[#9CA3AF] hover:bg-slate-200/70 hover:text-[#374151] dark:hover:bg-slate-800 dark:hover:text-slate-200"
            >
              {searching ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <X className="h-3.5 w-3.5" />
              )}
            </button>
          )}
        </div>

        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            disabled={recordingBusy}
            onClick={onToggleRecording}
            className={`inline-flex items-center justify-center gap-1.5 rounded-xl px-2.5 py-1.5 text-[12px] font-medium transition-all active:scale-[0.98] disabled:opacity-60 ${
              isRecording
                ? 'bg-gradient-to-b from-rose-500 to-rose-600 text-white hover:from-rose-600 hover:to-rose-700'
                : 'mr-btn-primary text-white'
            }`}
          >
            {isRecording ? (
              <>
                <Square className="h-3 w-3 fill-current" />
                <span>{ui(locale, 'rec.endRecording')}</span>
              </>
            ) : (
              <>
                <Mic className="h-3.5 w-3.5" />
                <span>+ {ui(locale, 'list.newRecord')}</span>
              </>
            )}
          </button>

          <button
            type="button"
            data-testid="btn-import-audio"
            disabled={importingAudio}
            onClick={onImportAudio}
            className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-[#E5E7EB] bg-white px-2.5 py-1.5 text-[12px] font-medium text-[#374151] transition-colors hover:bg-[#F8F9FB] hover:text-[#111827] disabled:opacity-60 dark:border-[#252A36] dark:bg-[#1C202B] dark:text-slate-200 dark:hover:bg-[#242938]"
          >
            {importingAudio ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Upload className="h-3.5 w-3.5" />
            )}
            <span className="truncate">{t(locale, 'action.importAudio')}</span>
          </button>
        </div>
      </div>

      {/* Scrollable Meeting List or Search Results */}
      <div className="relative z-0 min-h-0 flex-1 overflow-y-auto px-2.5 py-3">
        {query.trim() ? (
          // Search Results Mode
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between px-1.5 text-[11px] font-medium text-[#6B7280] dark:text-[#9CA3AF]">
              <span>
                {searching
                  ? '...'
                  : ui(locale, 'list.searchResultsCount', {
                      count: visibleSearchResults?.length ?? 0
                    })}
              </span>
              <button
                type="button"
                onClick={() => setQuery('')}
                className="text-indigo-600 hover:underline dark:text-indigo-400"
              >
                {ui(locale, 'list.clearSearch')}
              </button>
            </div>

            {searchError && (
              <div className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300">
                {searchError}
              </div>
            )}

            {!searching && visibleSearchResults && visibleSearchResults.length === 0 && (
              <div className="px-3 py-10 text-center text-xs text-[#6B7280] dark:text-[#9CA3AF]">
                {t(locale, 'workspace.noSearchResults')}
              </div>
            )}

            {visibleSearchResults?.map((hit, idx) => {
              const isSelected = hit.meetingId === selectedMeetingId
              return (
                <button
                  key={`${hit.meetingId}-${hit.segmentId ?? hit.matchSource}-${idx}`}
                  type="button"
                  data-testid="meeting-item"
                  data-meeting-id={hit.meetingId}
                  onClick={() => onSelectMeeting(hit.meetingId, hit.startSec)}
                  className={`group w-full rounded-xl border p-3 text-left transition-all duration-150 ${
                    isSelected
                      ? 'border-indigo-200 bg-white shadow-xs ring-1 ring-indigo-500/15 dark:border-indigo-500/40 dark:bg-[#191D29]'
                      : 'border-transparent bg-white/75 hover:border-[#E5E7EB] hover:bg-white dark:bg-[#161922]/75 dark:hover:border-[#252A36] dark:hover:bg-[#161922]'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="line-clamp-1 text-[13px] font-semibold text-[#111827] dark:text-[#F3F4F6]">
                      <HighlightSnippet text={hit.title} query={query} />
                    </div>
                    <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-[#6B7280] dark:bg-slate-800 dark:text-slate-400">
                      {getMatchSourceLabel(hit.matchSource)}
                    </span>
                  </div>
                  {hit.snippet && (
                    <p className="mt-1.5 line-clamp-2 text-[12px] leading-relaxed text-[#6B7280] dark:text-[#9CA3AF]">
                      <HighlightSnippet text={hit.snippet} query={query} />
                    </p>
                  )}
                  <div className="mt-2 flex items-center justify-between gap-2 text-[11px] text-[#9CA3AF] tabular-nums">
                    <span>{formatShortDate(hit.startedAt, locale)}</span>
                    {hit.startSec !== undefined && (
                      <span className="font-mono text-indigo-600 dark:text-indigo-400">
                        @{formatDuration(hit.startSec)}
                      </span>
                    )}
                  </div>
                </button>
              )
            })}
          </div>
        ) : loading ? (
          <div className="flex flex-col gap-2.5 px-1">
            {[1, 2, 3, 4].map((n) => (
              <div
                key={n}
                className="h-[82px] animate-pulse rounded-xl border border-[#ECEEF2] bg-white/70 dark:border-[#252A36] dark:bg-[#161922]"
              />
            ))}
          </div>
        ) : meetings.length === 0 ? (
          // Quiet minimal sidebar empty hint (single hero CTA lives in right workspace canvas)
          <div className="flex flex-col items-center px-4 py-14 text-center">
            <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-xl border border-[#ECEEF2] bg-white text-[#9CA3AF] dark:border-[#252A36] dark:bg-[#161922] dark:text-[#6B7280]">
              <Radio className="h-4.5 w-4.5" />
            </div>
            <div className="text-[13px] font-medium text-[#4B5563] dark:text-slate-300">
              {t(locale, 'workspace.noMeetings')}
            </div>
            <p className="mt-1.5 text-[11.5px] leading-relaxed text-[#9CA3AF] dark:text-[#6B7280]">
              {ui(locale, 'list.sidebarEmptyHint')}
            </p>
          </div>
        ) : (
          // Date-grouped Meetings
          <div className="flex flex-col gap-4">
            {groupedMeetings.map((group) => (
              <div key={group.key}>
                <div className="mb-1.5 flex items-center justify-between px-2 text-[11px] font-semibold tracking-wide text-[#64748B] uppercase dark:text-[#64748B]">
                  <span>{group.label}</span>
                  <span className="rounded-full bg-slate-200/70 px-1.5 py-0.25 font-mono text-[10px] font-medium text-[#64748B] tabular-nums dark:bg-white/[0.06] dark:text-slate-400">
                    {group.items.length}
                  </span>
                </div>
                <div className="flex flex-col gap-1.5">
                  {group.items.map((meeting) => {
                    const isSelected = meeting.id === selectedMeetingId
                    const livePipe = pipelineByMeeting[meeting.id]
                    const isBusyStatus =
                      meeting.status === 'transcribing' ||
                      meeting.status === 'summarizing' ||
                      meeting.status === 'recording'
                    const livePct =
                      livePipe && livePipe.stage !== 'done' && livePipe.stage !== 'error'
                        ? Math.round(Math.max(1, Math.min(99, livePipe.progress)))
                        : null
                    const statusLabel =
                      livePct !== null &&
                      (meeting.status === 'transcribing' ||
                        ['preparing', 'vad', 'transcribing', 'merging', 'correcting'].includes(
                          livePipe?.stage ?? ''
                        ))
                        ? ui(locale, 'pipeline.listTranscribing', { pct: livePct })
                        : livePct !== null &&
                            (meeting.status === 'summarizing' || livePipe?.stage === 'summarizing')
                          ? ui(locale, 'pipeline.listSummarizing', { pct: livePct })
                          : getMeetingStatusLabel(locale, meeting.status)
                    return (
                      <button
                        key={meeting.id}
                        type="button"
                        data-testid="meeting-item"
                        data-meeting-id={meeting.id}
                        onClick={() => onSelectMeeting(meeting.id)}
                        className={`group relative w-full rounded-xl border p-3 text-left transition-all duration-150 focus-visible:ring-2 focus-visible:ring-indigo-500/40 focus-visible:outline-none ${
                          isSelected
                            ? 'border-indigo-200/90 bg-white shadow-sm shadow-indigo-950/[0.05] ring-1 ring-indigo-500/15 dark:border-indigo-500/35 dark:bg-[#171C2B]'
                            : 'border-transparent bg-transparent hover:border-[#E2E6F0] hover:bg-white/95 dark:hover:border-white/[0.08] dark:hover:bg-[#141926]'
                        }`}
                      >
                        {isSelected && (
                          <span className="absolute top-3 bottom-3 left-0 w-[3px] rounded-r-full bg-[#4F46E5] dark:bg-[#6366F1]" />
                        )}
                        <div className="flex items-start justify-between gap-2">
                          <div className="line-clamp-2 text-[13px] leading-snug font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
                            {meeting.title}
                          </div>
                          <span
                            className={`inline-flex shrink-0 items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10.5px] font-medium tabular-nums ${getStatusPillClass(meeting.status)}`}
                          >
                            {isBusyStatus && (
                              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-current" />
                            )}
                            {statusLabel}
                          </span>
                        </div>

                        <div className="mt-2 flex items-center justify-between gap-2">
                          <AppBadge
                            appId={meeting.appId}
                            appName={meeting.appName}
                            locale={locale}
                            size="xs"
                          />
                          <div className="flex items-center gap-1.5 font-mono text-[11px] text-[#6B7280] tabular-nums dark:text-[#9CA3AF]">
                            <span>
                              {group.key === 'today' || group.key === 'yesterday'
                                ? formatTimeOfDay(meeting.startedAt, locale)
                                : formatShortDate(meeting.startedAt, locale)}
                            </span>
                            <span className="text-slate-300 dark:text-slate-700">·</span>
                            <span>{formatDuration(meeting.durationSec)}</span>
                          </div>
                        </div>
                      </button>
                    )
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  )
}
