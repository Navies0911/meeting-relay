import { useMemo, useState, type RefObject } from 'react'
import { Building2, Check, Globe, Plus, Search, Tag } from 'lucide-react'
import {
  applyMeetingTag,
  compareTagsPinyin,
  EXTERNAL_TAG,
  INTERNAL_TAG,
  isExternalTag,
  isInternalTag,
  isScopeTag,
  normalizeAndSortTags,
  toggleMeetingTag
} from '../../../shared/tags'
import type { LocaleCode } from '../../../shared/types'
import { getPresetTagSuggestions, getTagColor } from '../lib/tagColors'
import { ui } from '../lib/uiText'
import { FloatingPopover } from './FloatingPopover'

interface TagManagerPopoverProps {
  open: boolean
  anchorRef: RefObject<HTMLElement | null>
  onClose: () => void
  align?: 'left' | 'right'
  locale: LocaleCode
  selectedTags: string[]
  /** All known tags across meetings (scope tags first, then pinyin order). */
  allTags: Array<{ name: string; count: number }>
  busy?: boolean
  onChangeTags: (nextTags: string[]) => void
}

export function TagManagerPopover({
  open,
  anchorRef,
  onClose,
  align = 'left',
  locale,
  selectedTags,
  allTags,
  busy = false,
  onChangeTags
}: TagManagerPopoverProps) {
  const [input, setInput] = useState('')

  const normalizedSelected = useMemo(() => normalizeAndSortTags(selectedTags), [selectedTags])

  const selectedSet = useMemo(
    () => new Set(normalizedSelected.map((t) => t.toLowerCase())),
    [normalizedSelected]
  )

  const hasInternal = useMemo(() => normalizedSelected.some(isInternalTag), [normalizedSelected])
  const hasExternal = useMemo(() => normalizedSelected.some(isExternalTag), [normalizedSelected])

  const trimmedInput = input.trim().replace(/\s+/g, ' ')
  const lowerQuery = trimmedInput.toLowerCase()

  const showScopeSection = useMemo(() => {
    if (!lowerQuery) return true
    return (
      INTERNAL_TAG.includes(trimmedInput) ||
      EXTERNAL_TAG.includes(trimmedInput) ||
      'internal'.includes(lowerQuery) ||
      'external'.includes(lowerQuery)
    )
  }, [lowerQuery, trimmedInput])

  // General existing tags (excluding `内部`/`外部` which have the dedicated Scope section above)
  const existingGeneralTags = useMemo(() => {
    const general = allTags
      .filter((item) => !isScopeTag(item.name))
      .sort((a, b) => compareTagsPinyin(a.name, b.name))
    if (!lowerQuery) return general
    return general.filter((item) => item.name.toLowerCase().includes(lowerQuery))
  }, [allTags, lowerQuery])

  // Built-in quick suggestions (non-scope, pinyin-sorted, excluding tags already in workspace)
  const presetSuggestions = useMemo(() => {
    const knownLower = new Set(allTags.map((t) => t.name.toLowerCase()))
    const presets = getPresetTagSuggestions(locale)
      .filter((p) => !isScopeTag(p) && !knownLower.has(p.toLowerCase()))
      .sort(compareTagsPinyin)
    if (!lowerQuery) return presets
    return presets.filter((p) => p.toLowerCase().includes(lowerQuery))
  }, [allTags, locale, lowerQuery])

  const exactMatchExists = useMemo(() => {
    if (!lowerQuery) return true
    return (
      isScopeTag(trimmedInput) ||
      allTags.some((t) => t.name.toLowerCase() === lowerQuery) ||
      getPresetTagSuggestions(locale).some((p) => p.toLowerCase() === lowerQuery) ||
      selectedSet.has(lowerQuery)
    )
  }, [allTags, locale, lowerQuery, selectedSet, trimmedInput])

  const toggleTag = (tagName: string) => {
    if (busy) return
    const next = toggleMeetingTag(normalizedSelected, tagName)
    onChangeTags(next)
  }

  const handleCreateFromInput = () => {
    if (!trimmedInput || busy) return
    const targetTag = isInternalTag(trimmedInput)
      ? INTERNAL_TAG
      : isExternalTag(trimmedInput)
        ? EXTERNAL_TAG
        : trimmedInput
    onChangeTags(applyMeetingTag(normalizedSelected, targetTag))
    setInput('')
  }

  return (
    <FloatingPopover
      open={open}
      anchorRef={anchorRef}
      onClose={() => {
        setInput('')
        onClose()
      }}
      align={align}
      minWidth={268}
      maxHeight={480}
      className="w-[280px] rounded-xl border border-[#E2E6F0] bg-white p-2 shadow-xl shadow-slate-900/12 dark:border-white/[0.1] dark:bg-[#141824] dark:shadow-black/55"
    >
      {/* Search / Create Tag Input */}
      <div className="relative mb-2">
        <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[#9CA3AF]" />
        <input
          type="text"
          autoFocus
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              if (trimmedInput) {
                if (isInternalTag(trimmedInput)) {
                  toggleTag(INTERNAL_TAG)
                  setInput('')
                  return
                }
                if (isExternalTag(trimmedInput)) {
                  toggleTag(EXTERNAL_TAG)
                  setInput('')
                  return
                }
                const exactExisting = allTags.find((t) => t.name.toLowerCase() === lowerQuery)
                if (exactExisting) {
                  toggleTag(exactExisting.name)
                  setInput('')
                } else {
                  handleCreateFromInput()
                }
              }
            }
          }}
          placeholder={ui(locale, 'tags.inputPlaceholder')}
          className="w-full rounded-lg border border-[#E5E7EB] bg-[#F8F9FB] py-1.5 pr-2.5 pl-8 text-xs text-[#111827] placeholder-[#9CA3AF] focus:border-indigo-400 focus:bg-white focus:ring-2 focus:ring-indigo-500/15 focus:outline-none dark:border-white/[0.08] dark:bg-[#0B0E15] dark:text-[#F3F4F6] dark:placeholder-[#6B7280]"
        />
      </div>

      {/* Dedicated Mutually-Exclusive Meeting Scope Section (`内部` / `外部`) */}
      {showScopeSection && (
        <div className="mb-2 rounded-lg border border-[#ECEFF5] bg-[#F8FAFC]/80 p-1.5 dark:border-white/[0.07] dark:bg-white/[0.025]">
          <div className="mb-1.5 flex items-center justify-between px-1">
            <span className="text-[10.5px] font-medium text-[#64748B] dark:text-[#94A3B8]">
              {ui(locale, 'tags.scopeGroup')}
            </span>
            <span className="text-[10px] text-[#94A3B8] dark:text-[#64748B]">
              {ui(locale, 'tags.scopeHint')}
            </span>
          </div>
          <div className="grid grid-cols-2 gap-1.5">
            <button
              type="button"
              data-testid="scope-tag-internal"
              aria-pressed={hasInternal}
              disabled={busy}
              onClick={() => toggleTag(INTERNAL_TAG)}
              className={`flex items-center justify-between gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-all disabled:opacity-60 ${
                hasInternal
                  ? 'border-indigo-500/80 bg-indigo-50 text-indigo-700 ring-1 ring-indigo-500/20 dark:border-indigo-400/60 dark:bg-indigo-500/20 dark:text-indigo-200 dark:ring-indigo-400/20'
                  : 'border-[#E2E6F0] bg-white text-[#334155] hover:border-indigo-300 hover:bg-indigo-50/60 hover:text-indigo-700 dark:border-white/[0.08] dark:bg-[#141824] dark:text-slate-300 dark:hover:border-indigo-400/40 dark:hover:bg-indigo-500/12 dark:hover:text-indigo-300'
              }`}
            >
              <span className="inline-flex min-w-0 items-center gap-1.5">
                <Building2 className="h-3.5 w-3.5 shrink-0 opacity-80" />
                <span className="truncate">
                  {locale === 'en-US' ? `${INTERNAL_TAG} · Internal` : INTERNAL_TAG}
                </span>
              </span>
              {hasInternal && (
                <Check className="h-3.5 w-3.5 shrink-0 text-indigo-600 dark:text-indigo-300" />
              )}
            </button>

            <button
              type="button"
              data-testid="scope-tag-external"
              aria-pressed={hasExternal}
              disabled={busy}
              onClick={() => toggleTag(EXTERNAL_TAG)}
              className={`flex items-center justify-between gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-all disabled:opacity-60 ${
                hasExternal
                  ? 'border-amber-500/80 bg-amber-50 text-amber-800 ring-1 ring-amber-500/20 dark:border-amber-400/60 dark:bg-amber-500/20 dark:text-amber-200 dark:ring-amber-400/20'
                  : 'border-[#E2E6F0] bg-white text-[#334155] hover:border-amber-300 hover:bg-amber-50/60 hover:text-amber-800 dark:border-white/[0.08] dark:bg-[#141824] dark:text-slate-300 dark:hover:border-amber-400/40 dark:hover:bg-amber-500/12 dark:hover:text-amber-300'
              }`}
            >
              <span className="inline-flex min-w-0 items-center gap-1.5">
                <Globe className="h-3.5 w-3.5 shrink-0 opacity-80" />
                <span className="truncate">
                  {locale === 'en-US' ? `${EXTERNAL_TAG} · External` : EXTERNAL_TAG}
                </span>
              </span>
              {hasExternal && (
                <Check className="h-3.5 w-3.5 shrink-0 text-amber-700 dark:text-amber-300" />
              )}
            </button>
          </div>
        </div>
      )}

      {/* Create New Custom Tag Action */}
      {trimmedInput && !exactMatchExists && (
        <button
          type="button"
          disabled={busy}
          onClick={handleCreateFromInput}
          className="mb-2 flex w-full items-center gap-2 rounded-lg bg-indigo-50/90 px-2.5 py-2 text-left text-xs font-medium text-[#4338CA] transition-colors hover:bg-indigo-100/80 dark:bg-indigo-500/15 dark:text-indigo-200 dark:hover:bg-indigo-500/25"
        >
          <Plus className="h-3.5 w-3.5 shrink-0" />
          <span className="truncate">
            {ui(locale, 'tags.createAndApply', { tag: trimmedInput })}
          </span>
        </button>
      )}

      {/* Existing Workspace Tags (Non-Scope, Pinyin-Sorted, internally scrollable) */}
      {existingGeneralTags.length > 0 && (
        <div className="mb-1.5">
          <div className="px-2 py-1 text-[10.5px] font-medium text-[#94A3B8]">
            {ui(locale, 'tags.existingGroup')}
          </div>
          <div className="flex max-h-[164px] flex-col gap-0.5 overflow-y-auto pr-0.5">
            {existingGeneralTags.map((item) => {
              const checked = selectedSet.has(item.name.toLowerCase())
              const color = getTagColor(item.name)
              return (
                <button
                  key={item.name}
                  type="button"
                  disabled={busy}
                  onClick={() => toggleTag(item.name)}
                  className={`flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors ${
                    checked
                      ? 'bg-[#F3F5FA] font-medium text-[#0F172A] dark:bg-white/[0.08] dark:text-[#F8FAFC]'
                      : 'text-[#374151] hover:bg-[#F7F8FA] dark:text-slate-300 dark:hover:bg-white/[0.05]'
                  }`}
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <span className={`h-2 w-2 shrink-0 rounded-full ${color.dot}`} />
                    <span className="truncate">{item.name}</span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <span className="font-mono text-[10.5px] text-[#94A3B8] tabular-nums">
                      {item.count}
                    </span>
                    {checked && (
                      <Check className="h-3.5 w-3.5 text-[#4F46E5] dark:text-indigo-400" />
                    )}
                  </div>
                </button>
              )
            })}
          </div>
        </div>
      )}

      {/* Built-in Quick Suggestions (Non-Scope, Pinyin-Sorted) */}
      {presetSuggestions.length > 0 && (
        <div className="mb-1.5">
          <div className="px-2 py-1 text-[10.5px] font-medium text-[#94A3B8]">
            {ui(locale, 'tags.quickSuggestions')}
          </div>
          <div className="flex flex-wrap gap-1.5 px-1.5 py-1">
            {presetSuggestions.map((tag) => {
              const checked = selectedSet.has(tag.toLowerCase())
              const color = getTagColor(tag)
              return (
                <button
                  key={tag}
                  type="button"
                  disabled={busy}
                  onClick={() => toggleTag(tag)}
                  className={`inline-flex items-center rounded-md border px-2 py-0.5 text-[11px] font-medium transition-all ${
                    checked ? color.pillActive : color.pill
                  }`}
                >
                  <span>{tag}</span>
                </button>
              )
            })}
          </div>
        </div>
      )}

      {/* Subtle Prefix Sync Hint */}
      <div className="mt-1.5 flex items-start gap-1.5 border-t border-[#ECEEF2] px-2 pt-2 text-[10.5px] leading-relaxed text-[#94A3B8] dark:border-white/[0.07]">
        <Tag className="mt-0.5 h-3 w-3 shrink-0" />
        <span>{ui(locale, 'tags.prefixSyncHint')}</span>
      </div>
    </FloatingPopover>
  )
}
