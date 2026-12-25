/**
 * Shared domain logic for meeting tags:
 * - Mutual exclusivity between scope tags (`内部` / `外部`, plus English `Internal` / `External`)
 * - Deterministic ordering: scope tag (`内部` / `外部`) ALWAYS first, then Chinese Pinyin order
 */

export const INTERNAL_TAG = '内部'
export const EXTERNAL_TAG = '外部'
export const SCOPE_TAGS = [INTERNAL_TAG, EXTERNAL_TAG] as const

const INTERNAL_MATCH_SET = new Set(['内部', 'internal'])
const EXTERNAL_MATCH_SET = new Set(['外部', 'external'])

// GB2312 Level-1 pinyin initial boundary characters (used only if runtime ICU lacks zh pinyin collation)
const PINYIN_BOUNDARY_CHARS = '阿八嚓哒妸发旮哈讥咔垃妈拿噢妑七呥扨它穵夕丫帀'
const PINYIN_BOUNDARY_LETTERS = 'ABCDEFGHJKLMNOPQRSTWXYZ'

function createPinyinCollators(): {
  base: Intl.Collator | null
  variant: Intl.Collator | null
} {
  const locales = ['zh-CN-u-co-pinyin', 'zh-Hans-CN-u-co-pinyin', 'zh-CN']
  for (const locale of locales) {
    try {
      const base = new Intl.Collator(locale, { sensitivity: 'base', numeric: true })
      // Verify the runtime ICU actually uses Chinese Pinyin collation rather than Unicode codepoint order:
      // Unicode codepoints: 北(5317) < 售(552E) < 客(5BA2) < 星(661F) < 测(6D4B) < 珞(73DE) < 阿(963F)
      // Pinyin order:       阿(a)   < 北(b)   < 测(c)   < 客(k)   < 珞(l)   < 售(s)   < 星(x)
      const isTruePinyin =
        base.compare('阿坝', '北京擎天') < 0 &&
        base.compare('北京擎天', '测试') < 0 &&
        base.compare('测试', '客户') < 0 &&
        base.compare('客户', '珞石') < 0 &&
        base.compare('珞石', '售后') < 0 &&
        base.compare('售后', '星动纪元') < 0

      if (isTruePinyin) {
        const variant = new Intl.Collator(locale, { sensitivity: 'variant', numeric: true })
        return { base, variant }
      }
    } catch {
      // Try next locale
    }
  }
  return { base: null, variant: null }
}

const PINYIN_COLLATORS = createPinyinCollators()
const FALLBACK_EN_COLLATOR = new Intl.Collator('en-US', { sensitivity: 'base', numeric: true })

function cleanTagText(raw: string): string {
  if (typeof raw !== 'string') return ''
  return raw
    .normalize('NFKC')
    .replace(/[【】\[\]]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function getFallbackPinyinKey(text: string): string {
  // Fallback when ICU pinyin collation is unavailable: map each char to a sortable key.
  let out = ''
  for (const ch of text) {
    if (/[\u4e00-\u9fff]/.test(ch)) {
      let bucket = 'Z'
      for (let i = PINYIN_BOUNDARY_CHARS.length - 1; i >= 0; i--) {
        if (ch.localeCompare(PINYIN_BOUNDARY_CHARS[i], 'zh-CN') >= 0) {
          bucket = PINYIN_BOUNDARY_LETTERS[i]
          break
        }
      }
      out += `\u0002${bucket}${ch}`
    } else {
      out += `\u0001${ch.toLowerCase()}`
    }
  }
  return out
}

export function isInternalTag(tag: string): boolean {
  const clean = cleanTagText(tag)
  if (!clean) return false
  return INTERNAL_MATCH_SET.has(clean.toLowerCase())
}

export function isExternalTag(tag: string): boolean {
  const clean = cleanTagText(tag)
  if (!clean) return false
  return EXTERNAL_MATCH_SET.has(clean.toLowerCase())
}

export function isScopeTag(tag: string): boolean {
  return isInternalTag(tag) || isExternalTag(tag)
}

export function getOppositeScopeTag(tag: string): string | null {
  if (isInternalTag(tag)) return EXTERNAL_TAG
  if (isExternalTag(tag)) return INTERNAL_TAG
  return null
}

function getScopeSortRank(tag: string): number {
  if (isInternalTag(tag)) return 0
  if (isExternalTag(tag)) return 1
  return 2
}

/**
 * Compares two meeting tags:
 * 1. Scope tags always come first (`内部` before `外部`, both ahead of all other tags).
 * 2. All remaining tags sort in Chinese Pinyin order (case-insensitive, numeric-aware).
 */
export function compareTagsPinyin(a: string, b: string): number {
  const cleanA = cleanTagText(a)
  const cleanB = cleanTagText(b)

  const rankA = getScopeSortRank(cleanA)
  const rankB = getScopeSortRank(cleanB)
  if (rankA !== rankB) {
    return rankA - rankB
  }

  if (PINYIN_COLLATORS.base) {
    const primary = PINYIN_COLLATORS.base.compare(cleanA, cleanB)
    if (primary !== 0) return primary
    if (PINYIN_COLLATORS.variant) {
      const secondary = PINYIN_COLLATORS.variant.compare(cleanA, cleanB)
      if (secondary !== 0) return secondary
    }
  } else {
    const keyA = getFallbackPinyinKey(cleanA)
    const keyB = getFallbackPinyinKey(cleanB)
    const fallbackCmp = FALLBACK_EN_COLLATOR.compare(keyA, keyB)
    if (fallbackCmp !== 0) return fallbackCmp
  }

  if (cleanA === cleanB) return 0
  return cleanA < cleanB ? -1 : 1
}

function matchesTag(existingTag: string, targetTag: string): boolean {
  const cleanExisting = cleanTagText(existingTag)
  const cleanTarget = cleanTagText(targetTag)
  if (!cleanExisting || !cleanTarget) return false
  if (isInternalTag(cleanTarget)) return isInternalTag(cleanExisting)
  if (isExternalTag(cleanTarget)) return isExternalTag(cleanExisting)
  return cleanExisting.toLowerCase() === cleanTarget.toLowerCase()
}

/**
 * Cleans, deduplicates, enforces `内部` ↔ `外部` mutual exclusivity, and sorts tags
 * with scope tag first followed by Chinese Pinyin order.
 *
 * When both `内部` and `外部` (or `Internal` / `External`) appear in `tags`:
 * - If `options.preferTag` is a scope tag present in `tags`, that scope tag is kept.
 * - Otherwise, the later-occurring scope tag in `tags` wins.
 */
export function normalizeAndSortTags(
  tags: readonly string[] | undefined | null,
  options?: { preferTag?: string }
): string[] {
  if (!Array.isArray(tags) || tags.length === 0) {
    return []
  }

  const preferClean = options?.preferTag ? cleanTagText(options.preferTag) : ''
  const preferIsInternal = preferClean ? isInternalTag(preferClean) : false
  const preferIsExternal = preferClean ? isExternalTag(preferClean) : false
  const preferKey = preferClean.toLowerCase()

  let selectedScopeTag: string | null = null
  let matchedPreferredScope = false

  const seenNonScope = new Map<string, string>()

  for (const raw of tags) {
    if (typeof raw !== 'string') continue
    const clean = cleanTagText(raw)
    if (!clean) continue

    if (isScopeTag(clean)) {
      if (preferIsInternal && isInternalTag(clean)) {
        selectedScopeTag = preferClean
        matchedPreferredScope = true
      } else if (preferIsExternal && isExternalTag(clean)) {
        selectedScopeTag = preferClean
        matchedPreferredScope = true
      } else if (!matchedPreferredScope) {
        // Later-occurring scope tag wins when no preferred scope tag has matched
        selectedScopeTag = clean
      }
      continue
    }

    const key = clean.toLowerCase()
    if (!seenNonScope.has(key)) {
      seenNonScope.set(key, preferKey && key === preferKey ? preferClean : clean)
    } else if (preferKey && key === preferKey) {
      seenNonScope.set(key, preferClean)
    }
  }

  const result: string[] = []
  if (selectedScopeTag) {
    result.push(selectedScopeTag)
  }
  for (const tag of seenNonScope.values()) {
    result.push(tag)
  }

  return result.sort(compareTagsPinyin)
}

/**
 * Toggles a tag on a meeting:
 * - If already present (matching scope for `内部`/`外部`, case-insensitively otherwise), removes it.
 * - If absent, adds it with `preferTag: tag` (automatically replacing opposite scope tag) and sorts.
 */
export function toggleMeetingTag(
  currentTags: readonly string[] | undefined | null,
  tag: string
): string[] {
  const clean = cleanTagText(tag)
  if (!clean) {
    return normalizeAndSortTags(currentTags)
  }

  const normalized = normalizeAndSortTags(currentTags)
  const exists = normalized.some((existing) => matchesTag(existing, clean))
  if (exists) {
    return removeMeetingTag(normalized, clean)
  }
  return applyMeetingTag(normalized, clean)
}

/**
 * Adds a tag to a meeting (replacing opposite scope tag if `内部` / `外部`) and returns the sorted list.
 */
export function applyMeetingTag(
  currentTags: readonly string[] | undefined | null,
  tag: string
): string[] {
  const clean = cleanTagText(tag)
  if (!clean) {
    return normalizeAndSortTags(currentTags)
  }
  return normalizeAndSortTags([...(currentTags ?? []), clean], { preferTag: clean })
}

/**
 * Removes a tag from a meeting and returns the normalized, sorted list.
 */
export function removeMeetingTag(
  currentTags: readonly string[] | undefined | null,
  tag: string
): string[] {
  const clean = cleanTagText(tag)
  if (!clean) {
    return normalizeAndSortTags(currentTags)
  }
  const remaining = (currentTags ?? []).filter(
    (item) => typeof item === 'string' && !matchesTag(item, clean)
  )
  return normalizeAndSortTags(remaining)
}
