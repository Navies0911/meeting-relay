import { useMemo, useState, type RefObject } from 'react'
import { Check, Plus, Search, Tag } from 'lucide-react'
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
  /** All known tags across meetings sorted by usage count. */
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

  const selectedSet = useMemo(
    () => new Set(selectedTags.map((t) => t.trim().toLowerCase())),
    [selectedTags]
  )

  const trimmedInput = input.trim().replace(/\s+/g, ' ')
  const lowerQuery = trimmedInput.toLowerCase()

  const existingFiltered = useMemo(() => {
    if (!lowerQuery) return allTags
    return allTags.filter((item) => item.name.toLowerCase().includes(lowerQuery))
  }, [allTags, lowerQuery])

  const presetSuggestions = useMemo(() => {
    const knownLower = new Set(allTags.map((t) => t.name.toLowerCase()))
    const presets = getPresetTagSuggestions(locale).filter(
      (p) => !knownLower.has(p.toLowerCase())
    )
    if (!lowerQuery) return presets
    return presets.filter((p) => p.toLowerCase().includes(lowerQuery))
  }, [allTags, locale, lowerQuery])

  const exactMatchExists = useMemo(() => {
    if (!lowerQuery) return true
    return (
      allTags.some((t) => t.name.toLowerCase() === lowerQuery) ||
      getPresetTagSuggestions(locale).some((p) => p.toLowerCase() === lowerQuery) ||
      selectedSet.has(lowerQuery)
    )
  }, [allTags, locale, lowerQuery, selectedSet])

  const toggleTag = (tagName: string) => {
    if (busy) return
    const clean = tagName.trim().replace(/\s+/g, ' ')
    if (!clean) return
    const key = clean.toLowerCase()
    const exists = selectedTags.some((t) => t.toLowerCase() === key)
    const next = exists
      ? selectedTags.filter((t) => t.toLowerCase() !== key)
      : [...selectedTags, clean]
    onChangeTags(next)
  }

  const handleCreateFromInput = () => {
    if (!trimmedInput || busy) return
    if (!selectedSet.has(lowerQuery)) {
      onChangeTags([...selectedTags, trimmedInput])
    }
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
      maxHeight={360}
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

      {/* Existing Workspace Tags */}
      {existingFiltered.length > 0 && (
        <div className="mb-1.5">
          <div className="px-2 py-1 text-[10.5px] font-medium text-[#94A3B8]">
            {ui(locale, 'tags.existingGroup')}
          </div>
          <div className="flex flex-col gap-0.5">
            {existingFiltered.map((item) => {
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
                    {checked && <Check className="h-3.5 w-3.5 text-[#4F46E5] dark:text-indigo-400" />}
                  </div>
                </button>
              )
            })}
          </div>
        </div>
      )}

      {/* Built-in Quick Suggestions */}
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
                  className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium transition-all ${
                    checked ? color.pillActive : color.pill
                  }`}
                >
                  <span className={`h-1.5 w-1.5 rounded-full ${checked ? 'bg-white' : color.dot}`} />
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
