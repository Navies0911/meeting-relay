import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Check,
  ChevronDown,
  ChevronRight,
  Filter,
  Globe,
  Loader2,
  MessageSquare,
  Mic,
  PhoneCall,
  Radio,
  Search,
  Square,
  Upload,
  Video,
  X
} from 'lucide-react'
import { getMeetingStatusLabel, t } from '../../../shared/i18n'
import {
  compareTagsPinyin,
  isExternalTag,
  isInternalTag,
  isScopeTag,
  normalizeAndSortTags
} from '../../../shared/tags'
import { getDisplayMeetingTitle } from '../../../shared/title'
import type {
  LocaleCode,
  MeetingRecord,
  PipelineProgressEvent,
  SearchResult
} from '../../../shared/types'
import {
  escapeRegExp,
  formatCompactMonthDay,
  formatDuration,
  formatTimeOfDay,
  getAppVisual,
  getErrorMessage,
  getMeetingBucketMeta,
  getStatusPillClass,
  type AppVisualMeta
} from '../lib/format'
import { getTagColor } from '../lib/tagColors'
import { getUpstreamStageLabel, ui } from '../lib/uiText'
import { FloatingPopover } from './FloatingPopover'

interface MeetingListProps {
  meetings: MeetingRecord[]
  allTags: Array<{ name: string; count: number }>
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

const UNTAGGED_FILTER_KEY = '__untagged__'
const MAX_INLINE_TAGS = 4

function renderQuietSourceIcon(iconKind: AppVisualMeta['iconKind']): ReactNode {
  const cls = 'h-3 w-3 shrink-0'
  switch (iconKind) {
    case 'wechat':
      return <MessageSquare className={cls} />
    case 'feishu':
    case 'wecom':
    case 'dingtalk':
      return <PhoneCall className={cls} />
    case 'tencent':
    case 'zoom':
    case 'teams':
      return <Video className={cls} />
    case 'browser':
      return <Globe className={cls} />
    case 'import':
      return <Upload className={cls} />
    case 'manual':
    default:
      return <Mic className={cls} />
  }
}

function matchesTagFilter(tag: string, filter: string): boolean {
  if (isInternalTag(filter)) return isInternalTag(tag)
  if (isExternalTag(filter)) return isExternalTag(tag)
  return tag.trim().toLowerCase() === filter.trim().toLowerCase()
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

export function MeetingList({
  meetings,
  allTags,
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

  // Tag filter & collapsible date groups
  const [activeTagFilter, setActiveTagFilter] = useState<string | null>(null)
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({})
  const [tagPopoverOpen, setTagPopoverOpen] = useState(false)
  const [tagFilterSearch, setTagFilterSearch] = useState('')
  const moreTagsBtnRef = useRef<HTMLButtonElement | null>(null)
  const closeTagPopover = useCallback(() => {
    setTagPopoverOpen(false)
    setTagFilterSearch('')
  }, [])

  // Defensively sort incoming tags with `内部`/`外部` first, then Chinese Pinyin order
  const sortedAllTags = useMemo(
    () => [...allTags].sort((a, b) => compareTagsPinyin(a.name, b.name)),
    [allTags]
  )

  // Clear active tag filter automatically if the tag no longer exists on any meeting
  useEffect(() => {
    if (!activeTagFilter || activeTagFilter === UNTAGGED_FILTER_KEY) return
    const exists = sortedAllTags.some((tag) => matchesTagFilter(tag.name, activeTagFilter))
    if (!exists) {
      setActiveTagFilter(null)
    }
  }, [sortedAllTags, activeTagFilter])

  const untaggedCount = useMemo(
    () => meetings.filter((m) => normalizeAndSortTags(m.tags).length === 0).length,
    [meetings]
  )

  const filteredMeetings = useMemo(() => {
    if (!activeTagFilter) return meetings
    if (activeTagFilter === UNTAGGED_FILTER_KEY) {
      return meetings.filter((m) => normalizeAndSortTags(m.tags).length === 0)
    }
    return meetings.filter((m) =>
      normalizeAndSortTags(m.tags).some((tag) => matchesTagFilter(tag, activeTagFilter))
    )
  }, [meetings, activeTagFilter])

  const meetingById = useMemo(() => {
    const map = new Map<string, MeetingRecord>()
    for (const m of meetings) map.set(m.id, m)
    return map
  }, [meetings])

  const filteredMeetingIdSet = useMemo(
    () => new Set(filteredMeetings.map((m) => m.id)),
    [filteredMeetings]
  )

  const visibleSearchResults = useMemo(() => {
    if (!searchResults) return null
    return searchResults.filter((hit) => filteredMeetingIdSet.has(hit.meetingId))
  }, [searchResults, filteredMeetingIdSet])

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
        .search(trimmed, 60)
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
    }, 180)

    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [query, meetingsVersion])

  // Smart date/month buckets (preserving newest-first order)
  const groupedMeetings = useMemo(() => {
    const now = new Date()
    const order: string[] = []
    const map = new Map<
      string,
      { key: string; label: string; isRecent: boolean; items: MeetingRecord[] }
    >()

    for (const m of filteredMeetings) {
      const meta = getMeetingBucketMeta(m.startedAt || m.createdAt, locale, now)
      let bucket = map.get(meta.key)
      if (!bucket) {
        bucket = { key: meta.key, label: meta.label, isRecent: meta.isRecent, items: [] }
        map.set(meta.key, bucket)
        order.push(meta.key)
      }
      bucket.items.push(m)
    }

    return order.map((key) => map.get(key)!)
  }, [filteredMeetings, locale])

  // Inline top tag chips (`内部`/`外部` always first, then pinyin; keeps active overflow tag visible)
  const inlineTags = useMemo(() => {
    const top = sortedAllTags.slice(0, MAX_INLINE_TAGS)
    if (
      activeTagFilter &&
      activeTagFilter !== UNTAGGED_FILTER_KEY &&
      !top.some((t) => matchesTagFilter(t.name, activeTagFilter))
    ) {
      const found = sortedAllTags.find((t) => matchesTagFilter(t.name, activeTagFilter))
      if (found) {
        return [...top.slice(0, MAX_INLINE_TAGS - 1), found].sort((a, b) =>
          compareTagsPinyin(a.name, b.name)
        )
      }
    }
    return top
  }, [sortedAllTags, activeTagFilter])

  const popoverFilteredTags = useMemo(() => {
    const q = tagFilterSearch.trim().toLowerCase()
    if (!q) return sortedAllTags
    return sortedAllTags.filter((tag) => tag.name.toLowerCase().includes(q))
  }, [sortedAllTags, tagFilterSearch])

  const popoverScopeTags = useMemo(
    () => popoverFilteredTags.filter((tag) => isScopeTag(tag.name)),
    [popoverFilteredTags]
  )
  const popoverGeneralTags = useMemo(
    () => popoverFilteredTags.filter((tag) => !isScopeTag(tag.name)),
    [popoverFilteredTags]
  )

  const toggleGroupCollapsed = (key: string) => {
    setCollapsedGroups((prev) => ({ ...prev, [key]: !prev[key] }))
  }

  const getMatchSourceLabel = (src: SearchResult['matchSource']): string => {
    switch (src) {
      case 'title':
        return ui(locale, 'list.matchTitle')
      case 'tags':
        return ui(locale, 'list.matchTags')
      case 'transcript':
        return ui(locale, 'list.matchTranscript')
      case 'summary':
        return ui(locale, 'list.matchSummary')
      case 'notes':
        return ui(locale, 'list.matchNotes')
    }
  }

  return (
    <section className="flex h-full w-[284px] shrink-0 flex-col border-r border-[#E6E9F0] bg-[#F7F8FA] xl:w-[320px] dark:border-white/[0.07] dark:bg-[#0F131C]">
      {/* Fixed Top Control Header: Search + Compact Actions + Tag Filter Strip */}
      <div className="relative z-20 flex shrink-0 flex-col gap-2.5 border-b border-[#E6E9F0] bg-white px-3.5 pt-3.5 pb-3 dark:border-white/[0.07] dark:bg-[#111520]">
        {/* Search Input */}
        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[#94A3B8]" />
          <input
            type="text"
            data-testid="meeting-search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={ui(locale, 'list.searchPlaceholderShort')}
            className="w-full rounded-lg border border-[#E5E8EF] bg-[#F7F8FA] py-1.5 pr-7 pl-8 text-[12.5px] text-[#0F172A] placeholder-[#94A3B8] transition-colors focus:border-indigo-400 focus:bg-white focus:ring-2 focus:ring-indigo-500/12 focus:outline-none dark:border-white/[0.08] dark:bg-[#0B0E14] dark:text-[#F1F5F9] dark:placeholder-[#64748B] dark:focus:border-indigo-500 dark:focus:bg-[#141824]"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              aria-label={ui(locale, 'list.clearSearch')}
              className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-0.5 text-[#94A3B8] hover:bg-slate-200/70 hover:text-[#334155] dark:hover:bg-white/10 dark:hover:text-slate-200"
            >
              {searching ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <X className="h-3.5 w-3.5" />
              )}
            </button>
          )}
        </div>

        {/* Compact Action Row */}
        <div className="grid grid-cols-2 gap-1.5">
          <button
            type="button"
            disabled={recordingBusy}
            onClick={onToggleRecording}
            className={`inline-flex items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[12px] font-medium transition-colors active:scale-[0.98] disabled:opacity-60 ${
              isRecording
                ? 'bg-rose-600 text-white hover:bg-rose-700'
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
            className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-[#E5E8EF] bg-white px-2.5 py-1.5 text-[12px] font-medium text-[#334155] transition-colors hover:bg-[#F7F8FA] hover:text-[#0F172A] disabled:opacity-60 dark:border-white/[0.08] dark:bg-[#171C2B] dark:text-slate-200 dark:hover:bg-[#1E2436]"
          >
            {importingAudio ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Upload className="h-3.5 w-3.5" />
            )}
            <span className="truncate">{t(locale, 'action.importAudio')}</span>
          </button>
        </div>

        {/* One-Click Tag Filter Bar (rendered cleanly whenever tags exist) */}
        {sortedAllTags.length > 0 && (
          <div className="flex flex-wrap items-center gap-1 pt-0.5">
            <button
              type="button"
              data-testid="tag-filter-all"
              onClick={() => setActiveTagFilter(null)}
              className={`rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors ${
                activeTagFilter === null
                  ? 'bg-[#0F172A] text-white dark:bg-slate-100 dark:text-slate-900'
                  : 'bg-[#F1F3F7] text-[#475569] hover:bg-[#E6E9F0] dark:bg-white/[0.06] dark:text-slate-300 dark:hover:bg-white/[0.1]'
              }`}
            >
              {ui(locale, 'list.allTags')}
            </button>

            {inlineTags.map((tag) => {
              const isSelected = Boolean(
                activeTagFilter && matchesTagFilter(tag.name, activeTagFilter)
              )
              const color = getTagColor(tag.name)
              return (
                <button
                  key={tag.name}
                  type="button"
                  data-testid="tag-filter-chip"
                  data-tag-name={tag.name}
                  onClick={() => setActiveTagFilter(isSelected ? null : tag.name)}
                  className={`inline-flex max-w-[112px] items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] font-medium transition-colors ${
                    isSelected ? color.pillActive : color.pill
                  }`}
                >
                  <span className="truncate">{tag.name}</span>
                  <span className="font-mono text-[10px] opacity-65 tabular-nums">{tag.count}</span>
                </button>
              )
            })}

            {(sortedAllTags.length > MAX_INLINE_TAGS || untaggedCount > 0) && (
              <button
                ref={moreTagsBtnRef}
                type="button"
                onClick={() => setTagPopoverOpen((v) => !v)}
                className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] font-medium transition-colors ${
                  activeTagFilter === UNTAGGED_FILTER_KEY
                    ? 'border-[#0F172A] bg-[#0F172A] text-white dark:border-slate-200 dark:bg-slate-100 dark:text-slate-900'
                    : 'border-[#E5E8EF] bg-white text-[#64748B] hover:border-slate-300 hover:text-[#0F172A] dark:border-white/[0.08] dark:bg-[#171C2B] dark:text-slate-400 dark:hover:text-slate-200'
                }`}
              >
                <Filter className="h-2.5 w-2.5" />
                <span>
                  {activeTagFilter === UNTAGGED_FILTER_KEY
                    ? ui(locale, 'list.untagged')
                    : sortedAllTags.length > MAX_INLINE_TAGS
                      ? `+${sortedAllTags.length - MAX_INLINE_TAGS}`
                      : ui(locale, 'list.moreTags')}
                </span>
              </button>
            )}

            <FloatingPopover
              open={tagPopoverOpen}
              anchorRef={moreTagsBtnRef}
              onClose={closeTagPopover}
              align="left"
              minWidth={236}
              maxHeight={340}
              className="w-[248px] rounded-xl border border-[#E2E6F0] bg-white p-2 shadow-xl shadow-slate-900/12 dark:border-white/[0.1] dark:bg-[#141824] dark:shadow-black/55"
            >
              {sortedAllTags.length > 5 && (
                <div className="relative mb-2">
                  <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3 w-3 -translate-y-1/2 text-[#94A3B8]" />
                  <input
                    type="text"
                    autoFocus
                    value={tagFilterSearch}
                    onChange={(e) => setTagFilterSearch(e.target.value)}
                    placeholder={ui(locale, 'list.filterTagPlaceholder')}
                    className="w-full rounded-lg border border-[#E5E8EF] bg-[#F7F8FA] py-1 pr-2 pl-7 text-xs text-[#0F172A] placeholder-[#94A3B8] focus:border-indigo-400 focus:bg-white focus:outline-none dark:border-white/[0.08] dark:bg-[#0B0E14] dark:text-[#F1F5F9]"
                  />
                </div>
              )}

              <div className="flex flex-col gap-0.5">
                {popoverScopeTags.map((tag) => {
                  const isSelected = Boolean(
                    activeTagFilter && matchesTagFilter(tag.name, activeTagFilter)
                  )
                  const color = getTagColor(tag.name)
                  return (
                    <button
                      key={tag.name}
                      type="button"
                      onClick={() => {
                        setActiveTagFilter(isSelected ? null : tag.name)
                        closeTagPopover()
                      }}
                      className={`flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors ${
                        isSelected
                          ? 'bg-[#F1F4FA] font-medium text-[#0F172A] dark:bg-white/[0.08] dark:text-white'
                          : 'text-[#334155] hover:bg-[#F7F8FA] dark:text-slate-300 dark:hover:bg-white/[0.05]'
                      }`}
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <span className={`h-2 w-2 shrink-0 rounded-full ${color.dot}`} />
                        <span className="truncate">{tag.name}</span>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <span className="font-mono text-[10.5px] text-[#94A3B8] tabular-nums">
                          {tag.count}
                        </span>
                        {isSelected && (
                          <Check className="h-3.5 w-3.5 text-[#4F46E5] dark:text-indigo-400" />
                        )}
                      </div>
                    </button>
                  )
                })}

                {popoverScopeTags.length > 0 && popoverGeneralTags.length > 0 && (
                  <div className="my-1 h-px bg-[#ECEEF2] dark:bg-white/[0.07]" />
                )}

                {popoverGeneralTags.map((tag) => {
                  const isSelected = Boolean(
                    activeTagFilter && matchesTagFilter(tag.name, activeTagFilter)
                  )
                  const color = getTagColor(tag.name)
                  return (
                    <button
                      key={tag.name}
                      type="button"
                      onClick={() => {
                        setActiveTagFilter(isSelected ? null : tag.name)
                        closeTagPopover()
                      }}
                      className={`flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors ${
                        isSelected
                          ? 'bg-[#F1F4FA] font-medium text-[#0F172A] dark:bg-white/[0.08] dark:text-white'
                          : 'text-[#334155] hover:bg-[#F7F8FA] dark:text-slate-300 dark:hover:bg-white/[0.05]'
                      }`}
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <span className={`h-2 w-2 shrink-0 rounded-full ${color.dot}`} />
                        <span className="truncate">{tag.name}</span>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <span className="font-mono text-[10.5px] text-[#94A3B8] tabular-nums">
                          {tag.count}
                        </span>
                        {isSelected && (
                          <Check className="h-3.5 w-3.5 text-[#4F46E5] dark:text-indigo-400" />
                        )}
                      </div>
                    </button>
                  )
                })}

                {untaggedCount > 0 && !tagFilterSearch.trim() && (
                  <>
                    <div className="my-1 h-px bg-[#ECEEF2] dark:bg-white/[0.07]" />
                    <button
                      type="button"
                      onClick={() => {
                        setActiveTagFilter(
                          activeTagFilter === UNTAGGED_FILTER_KEY ? null : UNTAGGED_FILTER_KEY
                        )
                        closeTagPopover()
                      }}
                      className={`flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors ${
                        activeTagFilter === UNTAGGED_FILTER_KEY
                          ? 'bg-[#F1F4FA] font-medium text-[#0F172A] dark:bg-white/[0.08] dark:text-white'
                          : 'text-[#64748B] hover:bg-[#F7F8FA] dark:text-slate-400 dark:hover:bg-white/[0.05]'
                      }`}
                    >
                      <span>{ui(locale, 'list.untagged')}</span>
                      <div className="flex items-center gap-1.5">
                        <span className="font-mono text-[10.5px] text-[#94A3B8] tabular-nums">
                          {untaggedCount}
                        </span>
                        {activeTagFilter === UNTAGGED_FILTER_KEY && (
                          <Check className="h-3.5 w-3.5 text-[#4F46E5] dark:text-indigo-400" />
                        )}
                      </div>
                    </button>
                  </>
                )}
              </div>
            </FloatingPopover>
          </div>
        )}

        {/* Compact Count / Active Filter Indicator */}
        {!query.trim() && meetings.length > 0 && (
          <div className="flex items-center justify-between px-0.5 text-[11px] text-[#94A3B8]">
            <span className="tabular-nums">
              {activeTagFilter
                ? ui(locale, 'list.filteredCount', {
                    shown: filteredMeetings.length,
                    total: meetings.length
                  })
                : ui(locale, 'list.meetingCount', { count: meetings.length })}
            </span>
            {activeTagFilter && (
              <button
                type="button"
                onClick={() => setActiveTagFilter(null)}
                className="font-medium text-[#4F46E5] hover:underline dark:text-indigo-400"
              >
                {ui(locale, 'list.clearFilter')}
              </button>
            )}
          </div>
        )}
      </div>

      {/* Scrollable Meeting List or Search Results (ZERO top/side padding so sticky headers seal flush at y=0) */}
      <div
        data-testid="meeting-list-scroll"
        className="relative z-0 min-h-0 flex-1 overflow-y-auto bg-[#F7F8FA] dark:bg-[#0F131C]"
      >
        {query.trim() ? (
          // Search Results Mode
          <div className="flex flex-col gap-1.5 px-2 py-2.5">
            <div className="flex items-center justify-between px-2 py-0.5 text-[11px] font-medium text-[#64748B] dark:text-[#94A3B8]">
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
              <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300">
                {searchError}
              </div>
            )}

            {!searching && visibleSearchResults && visibleSearchResults.length === 0 && (
              <div className="px-3 py-10 text-center text-xs text-[#64748B] dark:text-[#94A3B8]">
                <p>{t(locale, 'workspace.noSearchResults')}</p>
                {activeTagFilter && (
                  <button
                    type="button"
                    onClick={() => setActiveTagFilter(null)}
                    className="mt-2 font-medium text-[#4F46E5] hover:underline dark:text-indigo-400"
                  >
                    {ui(locale, 'list.clearFilter')}
                  </button>
                )}
              </div>
            )}

            {visibleSearchResults?.map((hit, idx) => {
              const isSelected = hit.meetingId === selectedMeetingId
              const fullMeeting = meetingById.get(hit.meetingId)
              const cleanTitle = getDisplayMeetingTitle(hit.title, fullMeeting?.appName, locale)
              const sortedHitTags = normalizeAndSortTags(fullMeeting?.tags)
              const hitDate = formatCompactMonthDay(hit.startedAt)
              const hitTime = formatTimeOfDay(hit.startedAt, locale)
              return (
                <button
                  key={`${hit.meetingId}-${hit.segmentId ?? hit.matchSource}-${idx}`}
                  type="button"
                  data-testid="meeting-item"
                  data-meeting-id={hit.meetingId}
                  title={cleanTitle}
                  onClick={() => onSelectMeeting(hit.meetingId, hit.startSec)}
                  className={`group w-full rounded-lg border px-2.5 py-2.5 text-left transition-colors ${
                    isSelected
                      ? 'border-[#D5DCF0] bg-white shadow-2xs dark:border-indigo-500/35 dark:bg-[#171C2B]'
                      : 'border-transparent bg-transparent hover:border-[#E5E8EF] hover:bg-white/90 dark:hover:border-white/[0.08] dark:hover:bg-[#151926]'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="line-clamp-1 text-[13px] font-medium text-[#0F172A] dark:text-[#F1F5F9]">
                      <HighlightSnippet text={cleanTitle} query={query} />
                    </div>
                    <span className="shrink-0 rounded bg-[#F1F3F7] px-1.5 py-0.5 text-[10px] font-medium text-[#64748B] dark:bg-white/[0.06] dark:text-slate-400">
                      {getMatchSourceLabel(hit.matchSource)}
                    </span>
                  </div>
                  {hit.snippet && (
                    <p className="mt-1 line-clamp-2 text-[11.5px] leading-relaxed text-[#64748B] dark:text-[#94A3B8]">
                      <HighlightSnippet text={hit.snippet} query={query} />
                    </p>
                  )}
                  <div className="mt-1.5 flex items-center justify-between gap-2 text-[11px] text-[#94A3B8] tabular-nums">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="shrink-0 font-mono text-[10.5px]">
                        {hitDate} {hitTime}
                      </span>
                      {sortedHitTags.length > 0 && (
                        <div className="flex min-w-0 items-center gap-1">
                          {sortedHitTags.slice(0, 2).map((tag) => {
                            const c = getTagColor(tag)
                            return (
                              <span
                                key={tag}
                                className={`inline-flex max-w-[72px] items-center rounded-[5px] border px-1.5 py-0 text-[10px] leading-[16px] font-medium ${c.pill}`}
                              >
                                <span className="truncate">{tag}</span>
                              </span>
                            )
                          })}
                        </div>
                      )}
                    </div>
                    {hit.startSec !== undefined && (
                      <span className="shrink-0 font-mono text-indigo-600 dark:text-indigo-400">
                        @{formatDuration(hit.startSec)}
                      </span>
                    )}
                  </div>
                </button>
              )
            })}
          </div>
        ) : loading ? (
          <div className="flex flex-col gap-2 px-2.5 py-2.5">
            {[1, 2, 3, 4, 5].map((n) => (
              <div
                key={n}
                className="h-[58px] animate-pulse rounded-lg border border-[#ECEEF2] bg-white/70 dark:border-white/[0.06] dark:bg-[#141824]"
              />
            ))}
          </div>
        ) : meetings.length === 0 ? (
          <div className="flex flex-col items-center px-4 py-14 text-center">
            <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-xl border border-[#E6E9F0] bg-white text-[#94A3B8] dark:border-white/[0.08] dark:bg-[#141824] dark:text-[#64748B]">
              <Radio className="h-4.5 w-4.5" />
            </div>
            <div className="text-[13px] font-medium text-[#334155] dark:text-slate-300">
              {t(locale, 'workspace.noMeetings')}
            </div>
            <p className="mt-1.5 text-[11.5px] leading-relaxed text-[#94A3B8] dark:text-[#64748B]">
              {ui(locale, 'list.sidebarEmptyHint')}
            </p>
          </div>
        ) : groupedMeetings.length === 0 ? (
          <div className="flex flex-col items-center px-4 py-12 text-center">
            <p className="text-xs text-[#64748B] dark:text-[#94A3B8]">
              {ui(locale, 'list.filteredEmpty')}
            </p>
            <button
              type="button"
              onClick={() => setActiveTagFilter(null)}
              className="mt-2.5 rounded-lg border border-[#E5E8EF] bg-white px-3 py-1 text-xs font-medium text-[#334155] hover:bg-[#F7F8FA] dark:border-white/[0.08] dark:bg-[#171C2B] dark:text-slate-200"
            >
              {ui(locale, 'list.clearFilter')}
            </button>
          </div>
        ) : (
          // Collapsible Date / Month-Grouped Clean Meeting Rows
          <div className="flex flex-col pb-3">
            {groupedMeetings.map((group, groupIndex) => {
              const isCollapsed = Boolean(collapsedGroups[group.key])
              const isLastGroup = groupIndex === groupedMeetings.length - 1
              return (
                <div key={group.key} className="relative">
                  {/* Sticky Collapsible Section Header: full-bleed, 100% opaque solid bg, zero leak */}
                  <button
                    type="button"
                    data-testid="date-group-header"
                    data-group-key={group.key}
                    onClick={() => toggleGroupCollapsed(group.key)}
                    className="sticky top-0 z-20 flex w-full items-center justify-between border-b border-[#E6E9F0] bg-[#F7F8FA] px-3.5 py-1.5 text-left text-[11px] font-semibold tracking-wide text-[#64748B] transition-colors hover:bg-[#EFF1F6] hover:text-[#0F172A] dark:border-white/[0.07] dark:bg-[#0F131C] dark:text-[#94A3B8] dark:hover:bg-[#151A26] dark:hover:text-slate-200"
                  >
                    <span className="inline-flex items-center gap-1">
                      {isCollapsed ? (
                        <ChevronRight className="h-3 w-3 opacity-75" />
                      ) : (
                        <ChevronDown className="h-3 w-3 opacity-75" />
                      )}
                      <span>{group.label}</span>
                    </span>
                    <span className="font-mono text-[10.5px] font-normal text-[#94A3B8] tabular-nums dark:text-[#64748B]">
                      {group.items.length}
                    </span>
                  </button>

                  {!isCollapsed && (
                    <div
                      className={`flex flex-col gap-1 px-2 pt-1.5 pb-2.5 ${
                        !isLastGroup ? 'border-b border-[#E6E9F0]/75 dark:border-white/[0.05]' : ''
                      }`}
                    >
                      {group.items.map((meeting) => {
                        const isSelected = meeting.id === selectedMeetingId
                        const livePipe = pipelineByMeeting[meeting.id]
                        const isActiveLivePipe = Boolean(
                          livePipe && livePipe.stage !== 'done' && livePipe.stage !== 'error'
                        )
                        const isPipeTranscribing =
                          meeting.status === 'transcribing' ||
                          Boolean(
                            isActiveLivePipe &&
                              ['preparing', 'vad', 'transcribing', 'merging', 'correcting'].includes(
                                livePipe?.stage ?? ''
                              )
                          )
                        const isPipeSummarizing =
                          !isPipeTranscribing &&
                          (meeting.status === 'summarizing' ||
                            (isActiveLivePipe && livePipe?.stage === 'summarizing'))
                        const isBusyStatus =
                          isPipeTranscribing ||
                          isPipeSummarizing ||
                          meeting.status === 'recording'
                        const isIndeterminatePipe = isPipeTranscribing
                          ? livePipe
                            ? Boolean(livePipe.indeterminate || livePipe.progress <= 0)
                            : true
                          : Boolean(livePipe?.indeterminate)
                        const livePct =
                          isActiveLivePipe && livePipe && !isIndeterminatePipe && livePipe.progress > 0
                            ? Math.round(Math.max(1, Math.min(99, livePipe.progress)))
                            : null
                        const compactStageLabel = isPipeTranscribing
                          ? getUpstreamStageLabel(locale, livePipe?.upstreamStage, true)
                          : null
                        const statusLabel = isPipeTranscribing
                          ? isIndeterminatePipe
                            ? compactStageLabel ??
                              ui(locale, 'pipeline.listTranscribingIndeterminate')
                            : livePct !== null
                              ? ui(locale, 'pipeline.listTranscribing', { pct: livePct })
                              : getMeetingStatusLabel(locale, meeting.status)
                          : isPipeSummarizing
                            ? livePct !== null
                              ? ui(locale, 'pipeline.listSummarizing', { pct: livePct })
                              : getMeetingStatusLabel(locale, meeting.status)
                            : getMeetingStatusLabel(locale, meeting.status)

                        // Only show status pill when active or needing action; completed stays serene
                        const showStatusPill =
                          meeting.status !== 'completed' || isPipeTranscribing || isPipeSummarizing
                        const cleanTitle = getDisplayMeetingTitle(
                          meeting.title,
                          meeting.appName,
                          locale
                        )
                        const appVisual = getAppVisual(meeting.appId, meeting.appName)
                        const appShort =
                          appVisual.iconKind === 'manual' && meeting.appName
                            ? meeting.appName
                            : locale === 'zh-CN'
                              ? appVisual.shortLabelZh
                              : appVisual.shortLabelEn
                        const sortedTags = normalizeAndSortTags(meeting.tags)
                        const startedIso = meeting.startedAt || meeting.createdAt
                        const timeStr = formatTimeOfDay(startedIso, locale)
                        const dateStr = formatCompactMonthDay(startedIso)
                        const isTodayOrYesterday =
                          group.key === 'today' || group.key === 'yesterday'

                        return (
                          <button
                            key={meeting.id}
                            type="button"
                            data-testid="meeting-item"
                            data-meeting-id={meeting.id}
                            title={cleanTitle}
                            onClick={() => onSelectMeeting(meeting.id)}
                            className={`group relative w-full rounded-lg border px-2.5 py-2.5 text-left transition-colors focus-visible:ring-2 focus-visible:ring-indigo-500/35 focus-visible:outline-none ${
                              isSelected
                                ? 'border-[#DCE1EE] bg-white shadow-2xs dark:border-white/[0.11] dark:bg-[#171C2B]'
                                : 'border-transparent bg-transparent hover:bg-white/80 dark:hover:bg-[#151A27]'
                            }`}
                          >
                            {isSelected && (
                              <span className="absolute top-2.5 bottom-2.5 left-0 w-[2.5px] rounded-r-full bg-[#4F46E5] dark:bg-[#6366F1]" />
                            )}

                            <div className="flex items-start justify-between gap-2.5">
                              {/* Left Main Column: Clean Topic Title + Unified Quiet Meta & Tags Row */}
                              <div className="min-w-0 flex-1">
                                <div
                                  className={`truncate text-[13px] leading-[18px] ${
                                    isSelected
                                      ? 'font-semibold text-[#0F172A] dark:text-[#F8FAFC]'
                                      : 'font-medium text-[#1E293B] dark:text-[#E2E8F0]'
                                  }`}
                                >
                                  {cleanTitle}
                                </div>

                                {/* Unified Bottom Meta + Dot-Free Tag Pills Row */}
                                <div className="mt-1.5 flex flex-wrap items-center gap-x-1.5 gap-y-1">
                                  <span className="inline-flex shrink-0 items-center gap-1 text-[11px] leading-[17px] text-[#64748B] dark:text-[#94A3B8]">
                                    <span className="text-[#94A3B8] dark:text-[#64748B]">
                                      {renderQuietSourceIcon(appVisual.iconKind)}
                                    </span>
                                    <span className="max-w-[58px] truncate">{appShort}</span>
                                    <span className="text-[#CBD5E1] dark:text-slate-700">·</span>
                                    <span className="font-mono text-[10.5px] text-[#94A3B8] tabular-nums dark:text-[#64748B]">
                                      {formatDuration(meeting.durationSec)}
                                    </span>
                                  </span>

                                  {sortedTags.slice(0, 2).map((tag) => {
                                    const color = getTagColor(tag)
                                    return (
                                      <span
                                        key={tag}
                                        data-testid="meeting-card-tag"
                                        className={`inline-flex max-w-[84px] items-center rounded-[5px] border px-1.5 py-0 text-[10px] leading-[16px] font-medium ${color.pill}`}
                                      >
                                        <span className="truncate">{tag}</span>
                                      </span>
                                    )
                                  })}

                                  {sortedTags.length > 2 && (
                                    <span
                                      title={sortedTags.join(' · ')}
                                      className="inline-flex items-center rounded-[5px] bg-[#ECEFF5] px-1.5 py-0 font-mono text-[10px] leading-[16px] text-[#64748B] tabular-nums dark:bg-white/[0.07] dark:text-slate-400"
                                    >
                                      +{sortedTags.length - 2}
                                    </span>
                                  )}
                                </div>
                              </div>

                              {/* Dedicated Right-Hand Time & Status Column (uniform aligned tabular-nums) */}
                              <div
                                data-testid="meeting-card-time"
                                className={`flex shrink-0 flex-col items-end text-right whitespace-nowrap tabular-nums ${
                                  showStatusPill ? 'min-w-[44px]' : 'w-[42px]'
                                }`}
                              >
                                {showStatusPill ? (
                                  <>
                                    <span
                                      title={
                                        isActiveLivePipe && livePipe?.message
                                          ? livePipe.message
                                          : undefined
                                      }
                                      className={`inline-flex items-center gap-1 rounded border px-1.5 py-[1px] text-[10px] leading-[15px] font-medium tabular-nums ${getStatusPillClass(
                                        isPipeTranscribing
                                          ? 'transcribing'
                                          : isPipeSummarizing
                                            ? 'summarizing'
                                            : meeting.status
                                      )}`}
                                    >
                                      {isPipeTranscribing || isPipeSummarizing ? (
                                        <Loader2 className="h-2.5 w-2.5 shrink-0 animate-spin" />
                                      ) : (
                                        isBusyStatus && (
                                          <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-current" />
                                        )
                                      )}
                                      {statusLabel}
                                    </span>
                                    <span className="mt-1.5 font-mono text-[10.5px] leading-[17px] text-[#94A3B8] dark:text-[#64748B]">
                                      {isTodayOrYesterday ? timeStr : `${dateStr} ${timeStr}`}
                                    </span>
                                  </>
                                ) : isTodayOrYesterday ? (
                                  <span className="font-mono text-[11px] leading-[18px] font-medium text-[#64748B] dark:text-[#94A3B8]">
                                    {timeStr}
                                  </span>
                                ) : (
                                  <>
                                    <span className="font-mono text-[11px] leading-[18px] font-medium text-[#64748B] dark:text-[#94A3B8]">
                                      {dateStr}
                                    </span>
                                    <span className="mt-1.5 font-mono text-[10.5px] leading-[17px] text-[#94A3B8] dark:text-[#64748B]">
                                      {timeStr}
                                    </span>
                                  </>
                                )}
                              </div>
                            </div>
                          </button>
                        )
                      })}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>
    </section>
  )
}
