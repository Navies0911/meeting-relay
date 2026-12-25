import { compareTagsPinyin, isExternalTag, isInternalTag } from '../../../shared/tags'
import type { LocaleCode } from '../../../shared/types'

export interface TagColorStyle {
  /** Pill background, text, and subtle border classes (light + dark). */
  pill: string
  /** Active/selected filter chip classes. */
  pillActive: string
  /** Small solid color dot class. */
  dot: string
}

/**
 * Dedicated semantic styles for mutually-exclusive scope tags (`内部` / `外部`)
 * so they remain immediately recognizable and never collide with custom tags.
 */
const INTERNAL_TAG_STYLE: TagColorStyle = {
  pill: 'bg-indigo-50/95 text-indigo-700 border-indigo-200/80 dark:bg-indigo-500/16 dark:text-indigo-300 dark:border-indigo-400/30',
  pillActive:
    'bg-indigo-600 text-white border-indigo-600 dark:bg-indigo-500 dark:text-white dark:border-indigo-500',
  dot: 'bg-indigo-500 dark:bg-indigo-400'
}

const EXTERNAL_TAG_STYLE: TagColorStyle = {
  pill: 'bg-amber-50/95 text-amber-800 border-amber-200/85 dark:bg-amber-500/16 dark:text-amber-300 dark:border-amber-400/30',
  pillActive:
    'bg-amber-600 text-white border-amber-600 dark:bg-amber-500 dark:text-slate-950 dark:border-amber-500',
  dot: 'bg-amber-500 dark:bg-amber-400'
}

/**
 * Curated, calm pastel palette (9 visually distinct tones excluding indigo/amber reserved for
 * scope tags, with no near-duplicate pink/rose pairs) tuned for both light & dark modes.
 * Colors are assigned deterministically via FNV-1a hash of the normalized tag label so each
 * custom tag keeps a consistent, well-separated identity across the workspace.
 */
const TAG_PALETTE: readonly TagColorStyle[] = [
  {
    pill: 'bg-sky-50/90 text-sky-700 border-sky-200/75 dark:bg-sky-500/14 dark:text-sky-300 dark:border-sky-500/25',
    pillActive: 'bg-sky-600 text-white border-sky-600 dark:bg-sky-500 dark:text-white dark:border-sky-500',
    dot: 'bg-sky-500 dark:bg-sky-400'
  },
  {
    pill: 'bg-lime-50/90 text-lime-800 border-lime-200/80 dark:bg-lime-500/14 dark:text-lime-300 dark:border-lime-500/25',
    pillActive: 'bg-lime-600 text-white border-lime-600 dark:bg-lime-500 dark:text-slate-950 dark:border-lime-500',
    dot: 'bg-lime-500 dark:bg-lime-400'
  },
  {
    pill: 'bg-violet-50/90 text-violet-700 border-violet-200/75 dark:bg-violet-500/14 dark:text-violet-300 dark:border-violet-500/25',
    pillActive: 'bg-violet-600 text-white border-violet-600 dark:bg-violet-500 dark:text-white dark:border-violet-500',
    dot: 'bg-violet-500 dark:bg-violet-400'
  },
  {
    pill: 'bg-rose-50/90 text-rose-700 border-rose-200/75 dark:bg-rose-500/14 dark:text-rose-300 dark:border-rose-500/25',
    pillActive: 'bg-rose-600 text-white border-rose-600 dark:bg-rose-500 dark:text-white dark:border-rose-500',
    dot: 'bg-rose-500 dark:bg-rose-400'
  },
  {
    pill: 'bg-cyan-50/90 text-cyan-700 border-cyan-200/75 dark:bg-cyan-500/14 dark:text-cyan-300 dark:border-cyan-500/25',
    pillActive: 'bg-cyan-600 text-white border-cyan-600 dark:bg-cyan-500 dark:text-white dark:border-cyan-500',
    dot: 'bg-cyan-500 dark:bg-cyan-400'
  },
  {
    pill: 'bg-teal-50/90 text-teal-700 border-teal-200/75 dark:bg-teal-500/14 dark:text-teal-300 dark:border-teal-500/25',
    pillActive: 'bg-teal-600 text-white border-teal-600 dark:bg-teal-500 dark:text-white dark:border-teal-500',
    dot: 'bg-teal-500 dark:bg-teal-400'
  },
  {
    pill: 'bg-orange-50/90 text-orange-700 border-orange-200/80 dark:bg-orange-500/14 dark:text-orange-300 dark:border-orange-500/25',
    pillActive: 'bg-orange-600 text-white border-orange-600 dark:bg-orange-500 dark:text-white dark:border-orange-500',
    dot: 'bg-orange-500 dark:bg-orange-400'
  },
  {
    pill: 'bg-emerald-50/90 text-emerald-700 border-emerald-200/75 dark:bg-emerald-500/14 dark:text-emerald-300 dark:border-emerald-500/25',
    pillActive: 'bg-emerald-600 text-white border-emerald-600 dark:bg-emerald-500 dark:text-white dark:border-emerald-500',
    dot: 'bg-emerald-500 dark:bg-emerald-400'
  },
  {
    pill: 'bg-fuchsia-50/90 text-fuchsia-700 border-fuchsia-200/75 dark:bg-fuchsia-500/14 dark:text-fuchsia-300 dark:border-fuchsia-500/25',
    pillActive: 'bg-fuchsia-600 text-white border-fuchsia-600 dark:bg-fuchsia-500 dark:text-white dark:border-fuchsia-500',
    dot: 'bg-fuchsia-500 dark:bg-fuchsia-400'
  }
] as const

function hashTagString(input: string): number {
  const normalized = input.trim().toLowerCase()
  let hash = 2166136261
  for (let i = 0; i < normalized.length; i++) {
    hash ^= normalized.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

export function getTagColor(tag: string): TagColorStyle {
  if (isInternalTag(tag)) return INTERNAL_TAG_STYLE
  if (isExternalTag(tag)) return EXTERNAL_TAG_STYLE
  const idx = hashTagString(tag) % TAG_PALETTE.length
  return TAG_PALETTE[idx]
}

const PRESET_ZH = ['产品', '复盘', '客户', '面试', '评审', '售后', '项目'].sort(compareTagsPinyin)
const PRESET_EN = ['Client', 'Follow-up', 'Interview', 'Product', 'Project', 'Review'].sort(
  compareTagsPinyin
)

/**
 * Common non-scope category suggestions (sorted in pinyin / alphabetical order;
 * `内部` / `外部` live in their dedicated mutually-exclusive Scope selector).
 */
export function getPresetTagSuggestions(locale: LocaleCode): readonly string[] {
  return locale === 'en-US' ? PRESET_EN : PRESET_ZH
}
