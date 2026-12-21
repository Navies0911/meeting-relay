import { useEffect, useMemo, useRef, useState } from 'react'
import { AlertCircle, Check, ChevronDown, Loader2, RefreshCw, Sparkles } from 'lucide-react'
import type { LocaleCode, ModelOption } from '../../../shared/types'
import { ui } from '../lib/uiText'

interface ModelPickerProps {
  locale: LocaleCode
  label: string
  value: string
  onChange: (next: string) => void
  onCommit: (next: string) => void
  fetchedModels: ModelOption[]
  suggestedModels: readonly string[]
  loading: boolean
  fetchError: string | null
  onFetchModels: () => void
  recommendedModelId?: string
  autoOpenNonce?: number
  testIdPrefix?: string
}

export function ModelPicker({
  locale,
  label,
  value,
  onChange,
  onCommit,
  fetchedModels,
  suggestedModels,
  loading,
  fetchError,
  onFetchModels,
  recommendedModelId,
  autoOpenNonce = 0,
  testIdPrefix
}: ModelPickerProps) {
  const [dropdownOpen, setDropdownOpen] = useState(false)
  const [filterText, setFilterText] = useState('')
  const containerRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (autoOpenNonce > 0 && fetchedModels.length > 0) {
      setFilterText('')
      setDropdownOpen(true)
    }
  }, [autoOpenNonce, fetchedModels.length])

  useEffect(() => {
    const onMouseDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setDropdownOpen(false)
        setFilterText('')
      }
    }
    window.addEventListener('mousedown', onMouseDown)
    return () => window.removeEventListener('mousedown', onMouseDown)
  }, [])

  const allDropdownOptions = useMemo(() => {
    const map = new Map<string, ModelOption>()
    for (const m of fetchedModels) {
      map.set(m.id, m)
    }
    for (const s of suggestedModels) {
      if (!map.has(s)) {
        map.set(s, { id: s })
      }
    }
    return Array.from(map.values())
  }, [fetchedModels, suggestedModels])

  const filteredOptions = useMemo(() => {
    const q = filterText.trim().toLowerCase()
    if (!q) return allDropdownOptions
    return allDropdownOptions.filter(
      (opt) =>
        opt.id.toLowerCase().includes(q) ||
        (opt.displayName && opt.displayName.toLowerCase().includes(q))
    )
  }, [allDropdownOptions, filterText])

  const selectModel = (modelId: string) => {
    onChange(modelId)
    onCommit(modelId)
    setDropdownOpen(false)
    setFilterText('')
  }

  return (
    <div ref={containerRef} className="relative">
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <label className="text-xs font-medium text-[#374151] dark:text-slate-300">
            {label}
          </label>
          {fetchedModels.length > 0 && (
            <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-[10.5px] font-medium text-emerald-700 dark:bg-emerald-500/12 dark:text-emerald-300">
              <Sparkles className="h-2.5 w-2.5" />
              {ui(locale, 'settings.modelsLoaded', { count: fetchedModels.length })}
            </span>
          )}
        </div>

        <button
          type="button"
          data-testid={testIdPrefix ? `${testIdPrefix}-fetch-models` : undefined}
          disabled={loading}
          onClick={onFetchModels}
          className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200/80 bg-indigo-50/70 px-2.5 py-1 text-[11.5px] font-medium text-[#4338CA] transition-all hover:border-indigo-300 hover:bg-indigo-100/80 disabled:opacity-55 dark:border-indigo-500/30 dark:bg-indigo-500/12 dark:text-indigo-300 dark:hover:bg-indigo-500/20"
        >
          {loading ? (
            <Loader2 className="h-3 w-3 animate-spin" />
          ) : (
            <RefreshCw className="h-3 w-3" />
          )}
          <span>{loading ? ui(locale, 'settings.fetchingModels') : ui(locale, 'settings.fetchModels')}</span>
        </button>
      </div>

      {/* Combobox Input + Dropdown Trigger */}
      <div className="relative">
        <input
          type="text"
          data-testid={testIdPrefix ? `${testIdPrefix}-model-input` : undefined}
          value={value}
          onFocus={() => {
            if (allDropdownOptions.length > 0) {
              setDropdownOpen(true)
            }
          }}
          onChange={(e) => {
            const next = e.target.value
            onChange(next)
            setFilterText(next)
            if (allDropdownOptions.length > 0) {
              setDropdownOpen(true)
            }
          }}
          onBlur={() => {
            const trimmed = value.trim()
            if (trimmed) {
              onCommit(trimmed)
            }
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              setDropdownOpen(false)
              setFilterText('')
            } else if (e.key === 'Enter') {
              e.preventDefault()
              const trimmed = value.trim()
              if (trimmed) {
                onCommit(trimmed)
              }
              setDropdownOpen(false)
              setFilterText('')
            }
          }}
          placeholder={ui(locale, 'settings.searchModelsPlaceholder')}
          className="w-full rounded-xl border border-[#E2E5EC] bg-[#F8F9FC] py-2 pr-9 pl-3 font-mono text-xs text-[#111827] placeholder-[#9CA3AF] transition-all focus:border-indigo-400 focus:bg-white focus:ring-2 focus:ring-indigo-500/15 focus:outline-none dark:border-white/[0.08] dark:bg-[#0B0E15] dark:text-[#F3F4F6] dark:focus:border-indigo-500/60 dark:focus:bg-[#111521]"
        />
        <button
          type="button"
          aria-label="Toggle model list"
          onClick={() => {
            setFilterText('')
            setDropdownOpen((v) => !v)
          }}
          className="absolute top-1/2 right-2 -translate-y-1/2 rounded-md p-1 text-[#9CA3AF] transition-colors hover:bg-slate-200/60 hover:text-[#374151] dark:hover:bg-white/[0.06] dark:hover:text-slate-200"
        >
          <ChevronDown
            className={`h-3.5 w-3.5 transition-transform duration-150 ${dropdownOpen ? 'rotate-180' : ''}`}
          />
        </button>

        {/* Searchable Model Dropdown */}
        {dropdownOpen && (
          <div className="animate-mr-fade-in absolute right-0 left-0 z-30 mt-1.5 max-h-64 overflow-y-auto rounded-xl border border-[#E2E5EC] bg-white p-1.5 shadow-xl shadow-slate-900/10 dark:border-white/[0.1] dark:bg-[#151926] dark:shadow-black/40">
            {filteredOptions.length === 0 ? (
              <div className="px-3 py-3 text-center text-[11.5px] text-[#6B7280] dark:text-[#9CA3AF]">
                {ui(locale, 'settings.noMatchedModels')}
              </div>
            ) : (
              filteredOptions.map((opt) => {
                const isSelected = value.trim() === opt.id
                const isRecommended = recommendedModelId === opt.id
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onMouseDown={(e) => {
                      e.preventDefault()
                      selectModel(opt.id)
                    }}
                    className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left transition-colors ${
                      isSelected
                        ? 'bg-indigo-50 text-[#4338CA] dark:bg-indigo-500/18 dark:text-indigo-200'
                        : 'text-[#1F2937] hover:bg-[#F3F5F9] dark:text-slate-200 dark:hover:bg-white/[0.06]'
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate font-mono text-xs font-medium">{opt.id}</span>
                        {isRecommended && (
                          <span className="shrink-0 rounded bg-indigo-100 px-1.5 py-0.25 text-[10px] font-semibold text-[#4338CA] dark:bg-indigo-500/25 dark:text-indigo-300">
                            {ui(locale, 'settings.recommendedBadge')}
                          </span>
                        )}
                      </div>
                      {opt.displayName && opt.displayName !== opt.id && (
                        <div className="mt-0.5 truncate text-[11px] text-[#6B7280] dark:text-[#9CA3AF]">
                          {opt.displayName}
                        </div>
                      )}
                    </div>
                    {isSelected && <Check className="h-3.5 w-3.5 shrink-0 text-[#4F46E5] dark:text-indigo-400" />}
                  </button>
                )
              })
            )}
          </div>
        )}
      </div>

      {/* Fetch error inline notice */}
      {fetchError && (
        <div className="mt-1.5 flex items-center gap-1.5 text-[11px] text-rose-600 dark:text-rose-400">
          <AlertCircle className="h-3 w-3 shrink-0" />
          <span className="truncate">{fetchError}</span>
        </div>
      )}

      {/* Quick suggested model chips */}
      {suggestedModels.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {suggestedModels.map((m) => {
            const active = value.trim() === m
            const isRecommended = recommendedModelId === m
            return (
              <button
                key={m}
                type="button"
                onClick={() => selectModel(m)}
                className={`inline-flex items-center gap-1 rounded-lg border px-2 py-0.5 font-mono text-[11px] transition-all ${
                  active
                    ? 'border-indigo-300 bg-indigo-50 font-medium text-[#4338CA] shadow-2xs dark:border-indigo-500/45 dark:bg-indigo-500/18 dark:text-indigo-200'
                    : 'border-[#E5E7EB] bg-white text-[#6B7280] hover:border-slate-300 hover:text-[#111827] dark:border-white/[0.08] dark:bg-[#191E2D] dark:text-slate-400 dark:hover:border-white/[0.16] dark:hover:text-slate-200'
                }`}
              >
                <span>{m}</span>
                {isRecommended && (
                  <span className="rounded bg-indigo-600/10 px-1 text-[9.5px] font-sans font-semibold text-indigo-600 dark:bg-indigo-400/20 dark:text-indigo-300">
                    {ui(locale, 'settings.recommendedBadge')}
                  </span>
                )}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}
