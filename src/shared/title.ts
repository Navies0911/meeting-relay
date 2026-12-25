/**
 * Shared domain logic for meeting display titles vs. timestamped + tagged storage filenames:
 * - UI display titles are ALWAYS clean topic text (no leading `【tag】` prefixes, no embedded timestamps).
 * - Persisted files, folders, and exported Markdown filenames keep canonical
 *   `<sorted 【tag】 prefix><YYYY-MM-DD HH-mm> <cleanTopic>` naming.
 */

import { normalizeAndSortTags } from './tags'
import type { LocaleCode } from './types'

const WINDOWS_RESERVED_NAMES = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  'COM1',
  'COM2',
  'COM3',
  'COM4',
  'COM5',
  'COM6',
  'COM7',
  'COM8',
  'COM9',
  'LPT1',
  'LPT2',
  'LPT3',
  'LPT4',
  'LPT5',
  'LPT6',
  'LPT7',
  'LPT8',
  'LPT9'
])

// Leading tag bracket prefix: one or more `【...】` or `[...]` followed by optional separators
const LEADING_BRACKET_TAG_RE = /^(?:(?:【[^】]*】|\[[^\]]*\])[\s_\-—–·:：|/]*)+/u

// Leading/trailing date & datetime patterns:
// - YYYY-MM-DD[ HH:mm[:ss] | HH-mm[-ss] | THH:mm:ss(.sss)?Z? | _HHmm]
// - YYYY/MM/DD[...], YYYY.MM.DD[...], YYYY_MM_DD[...]
// - YYYY年M月D日[ HH:mm | HH时mm分 | HH点mm(分)?]
// - Compact YYYYMMDD[_- ]HH[:]mm([:]ss)?
const DATE_CORE_PATTERN =
  '(?:(?:19|20)\\d{2}[-/.年_](?:0?[1-9]|1[0-2])[-/.月_](?:0?[1-9]|[12]\\d|3[01])日?(?![0-9])(?:(?:[\\s_T]+)(?:[01]?\\d|2[0-3])[:\\-时点][0-5]\\d(?:分)?(?:[:\\-分][0-5]\\d(?:\\.\\d+)?秒?)?Z?(?![0-9])|[_T](?:[01]\\d|2[0-3])[0-5]\\d(?![0-9]))?|(?:19|20)\\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\\d|3[01])[\\s_\\-]+(?:[01]\\d|2[0-3])[:\\-]?[0-5]\\d(?:[:\\-]?[0-5]\\d)?(?![0-9]))'

const LEADING_DATETIME_RE = new RegExp(
  `^${DATE_CORE_PATTERN}(?:[\\s_—–·:：|/]+|\\s+-\\s*|-(?=\\s)|-(?=[^\\d]))*`,
  'u'
)

// Trailing parenthesized/bracketed date or datetime: ` (2026-12-25 14:32)`, `（2026年12月25日）`, `[2026-12-25 14:32]`
const TRAILING_WRAPPED_DATETIME_RE = new RegExp(
  `[\\s_\\-—–·]*[\\(（\\[【]\\s*${DATE_CORE_PATTERN}\\s*[\\)）\\]】]\\s*$`,
  'u'
)

// Trailing separated datetime or date: ` - 2026-12-25 14:32`, ` 2026-12-25 14:32`, `_2026-12-25_14-32`, ` - 2026-12-25`
const TRAILING_SEPARATED_DATETIME_RE = new RegExp(
  `(?:[\\s_]*[\\-—–·|/][\\s_]*|[\\s_]+)${DATE_CORE_PATTERN}\\s*$`,
  'u'
)

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

function toSafeDate(input: Date | string): Date {
  const d = typeof input === 'string' ? new Date(input) : input
  return Number.isNaN(d.getTime()) ? new Date() : d
}

/**
 * Iteratively strips any leading `【...】` / `[...]` tag prefixes, leading timestamps/dates,
 * and trailing redundant timestamps/dates, returning clean topic text (or empty string if
 * the raw title only contained prefixes/timestamps).
 */
export function stripTitlePrefixes(rawTitle: string): string {
  if (typeof rawTitle !== 'string') return ''

  let current = rawTitle
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  if (!current) return ''

  // Iteratively peel leading tags and leading/trailing timestamps until fixed point
  for (let pass = 0; pass < 12 && current.length > 0; pass++) {
    const before = current

    current = current.replace(LEADING_BRACKET_TAG_RE, '').trim()
    current = current.replace(LEADING_DATETIME_RE, '').trim()
    current = current.replace(TRAILING_WRAPPED_DATETIME_RE, '').trim()
    current = current.replace(TRAILING_SEPARATED_DATETIME_RE, '').trim()

    if (current === before) {
      break
    }
  }

  return current.replace(/\s+/g, ' ').trim()
}

function resolveLocalizedAppLabel(appName: string, locale: LocaleCode): string {
  const trimmed = appName.trim()
  if (!trimmed) return ''

  if (trimmed.includes(' / ')) {
    const parts = trimmed
      .split(' / ')
      .map((part) => part.trim())
      .filter(Boolean)
    if (parts.length >= 2) {
      return locale === 'en-US' ? parts[parts.length - 1] : parts[0]
    }
  }

  return trimmed
}

/**
 * Returns a clean, uniform display title for UI surfaces:
 * - Strips all leading `【tag】` prefixes and leading/trailing timestamps.
 * - If empty after stripping, falls back cleanly to `<fallbackAppName>会议` / `<fallbackAppName> Meeting`
 *   (avoiding duplicate `会议会议` or `Meeting Meeting`), or `未命名会议` / `Untitled Meeting`.
 */
export function getDisplayMeetingTitle(
  rawTitle: string,
  fallbackAppName?: string,
  locale: LocaleCode = 'zh-CN'
): string {
  const cleaned = stripTitlePrefixes(rawTitle)
  if (cleaned) {
    return cleaned
  }

  const app = fallbackAppName ? resolveLocalizedAppLabel(fallbackAppName, locale) : ''
  if (app) {
    if (locale === 'en-US') {
      if (/(?:meeting|recording|import|call)$/i.test(app) || /(?:会议|录制|导入)$/.test(app)) {
        return app
      }
      return `${app} Meeting`
    }

    if (/(?:会议|录制|导入)$/.test(app) || /(?:meeting|recording|import)$/i.test(app)) {
      return app
    }
    return `${app}会议`
  }

  return locale === 'en-US' ? 'Untitled Meeting' : '未命名会议'
}

/**
 * Formats an ISO timestamp (or Date) into local `YYYY-MM-DD HH:mm` (`display`)
 * or filesystem-safe `YYYY-MM-DD HH-mm` (`filename`).
 */
export function formatLocalDateTimeForTitle(
  iso: string | Date,
  style: 'display' | 'filename' = 'display'
): string {
  const d = toSafeDate(iso)
  const datePart = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
  const timeSep = style === 'filename' ? '-' : ':'
  return `${datePart} ${pad2(d.getHours())}${timeSep}${pad2(d.getMinutes())}`
}

function sanitizeTagForStorageFile(tag: string, maxCodePoints = 20): string {
  const cleaned = tag
    .normalize('NFKC')
    .replace(/[【】\[\]]+/g, '')
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s-]+|[.\s-]+$/g, '')

  if (!cleaned) return ''
  return Array.from(cleaned).slice(0, maxCodePoints).join('').trim()
}

function sanitizeStorageBaseName(input: string, maxCodePoints = 96): string {
  const cleaned = input
    .normalize('NFKC')
    // Convert time colons `14:30` -> `14-30` before stripping forbidden path characters
    .replace(/(\d{1,2}):(\d{2})/g, '$1-$2')
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s-]+|[.\s-]+$/g, '')

  const codePoints = Array.from(cleaned)
  let base = codePoints
    .slice(0, maxCodePoints)
    .join('')
    .trim()
    .replace(/^[.\s-]+|[.\s-]+$/g, '')

  if (!base || WINDOWS_RESERVED_NAMES.has(base.toUpperCase())) {
    base = 'meeting'
  }
  return base
}

/**
 * Formats sorted tags into a clean, bounded `【tag】` file prefix (e.g. `【内部】【星云科技】`).
 */
export function formatSortedTagPrefix(tags?: readonly string[] | null): string {
  const sorted = normalizeAndSortTags(tags)
  if (sorted.length === 0) return ''

  const seen = new Set<string>()
  const parts: string[] = []
  let totalChars = 0

  for (const raw of sorted) {
    const clean = sanitizeTagForStorageFile(raw)
    if (!clean) continue
    const key = clean.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)

    const token = `【${clean}】`
    const tokenLen = Array.from(token).length
    if (parts.length > 0 && (parts.length >= 3 || totalChars + tokenLen > 36)) {
      break
    }
    parts.push(token)
    totalChars += tokenLen
  }

  return parts.join('')
}

/**
 * Constructs the canonical timestamped + sorted-tag-prefixed base name for files, folders,
 * and Markdown exports on disk:
 *   `<sorted 【tag】 prefix><YYYY-MM-DD HH-mm> <cleanTopic>`
 * Never duplicates tag prefixes or timestamps, even when given legacy prefixed titles.
 */
export function buildStorageFileTitle(
  startedAtIso: string | Date,
  rawTitle: string,
  tags?: readonly string[] | null
): string {
  const datePart = formatLocalDateTimeForTitle(startedAtIso, 'filename')
  const cleanTopic = stripTitlePrefixes(rawTitle)
  const tagPrefix = formatSortedTagPrefix(tags)
  const combined = cleanTopic ? `${tagPrefix}${datePart} ${cleanTopic}` : `${tagPrefix}${datePart}`
  return sanitizeStorageBaseName(combined, 96)
}
