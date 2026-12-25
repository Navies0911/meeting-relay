import { getDisplayMeetingTitle } from '../../../shared/title'
import type { LocaleCode, MeetingStatus, PipelineStage } from '../../../shared/types'

/**
 * Format seconds as MM:SS or H:MM:SS (for tabular-nums display).
 */
export function formatDuration(totalSec: number): string {
  if (!Number.isFinite(totalSec) || totalSec < 0) return '00:00'
  const rounded = Math.floor(totalSec)
  const hrs = Math.floor(rounded / 3600)
  const mins = Math.floor((rounded % 3600) / 60)
  const secs = rounded % 60
  const mm = String(mins).padStart(2, '0')
  const ss = String(secs).padStart(2, '0')
  if (hrs > 0) {
    return `${hrs}:${mm}:${ss}`
  }
  return `${mm}:${ss}`
}

export function formatDurationMs(ms: number): string {
  return formatDuration(Math.max(0, ms) / 1000)
}

export function formatTimestamp(sec: number): string {
  return formatDuration(sec)
}

/**
 * Parse "MM:SS" or "HH:MM:SS" into seconds. Returns null if invalid.
 */
export function parseTimestampToSec(raw: string): number | null {
  const cleaned = raw.trim().replace(/^\[|\]$/g, '')
  const parts = cleaned.split(':').map((p) => Number(p))
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return null
  if (parts.length === 2) {
    const [m, s] = parts
    return m * 60 + s
  }
  if (parts.length === 3) {
    const [h, m, s] = parts
    return h * 3600 + m * 60 + s
  }
  return null
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let val = bytes
  let idx = 0
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024
    idx++
  }
  const fixed = val >= 100 || idx === 0 ? 0 : val >= 10 ? 1 : 2
  return `${val.toFixed(fixed)} ${units[idx]}`
}

export function formatTimeOfDay(iso: string, locale: LocaleCode): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  try {
    return new Intl.DateTimeFormat(locale, {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).format(d)
  } catch {
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  }
}

export function formatShortDate(iso: string, locale: LocaleCode): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  try {
    return new Intl.DateTimeFormat(locale, {
      month: 'short',
      day: 'numeric'
    }).format(d)
  } catch {
    return `${d.getMonth() + 1}/${d.getDate()}`
  }
}

/**
 * Formats an ISO timestamp into fixed-width `MM/DD` for aligned right-hand list columns.
 */
export function formatCompactMonthDay(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  return `${mm}/${dd}`
}

export function formatFullDateTime(iso: string, locale: LocaleCode): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  try {
    return new Intl.DateTimeFormat(locale, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).format(d)
  } catch {
    return d.toLocaleString()
  }
}

export type DateGroupKey = 'today' | 'yesterday' | 'last7days' | 'earlier'

export function getDateGroupKey(iso: string, now: Date = new Date()): DateGroupKey {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return 'earlier'

  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const startOfYesterday = startOfToday - 24 * 3600 * 1000
  const startOf7Days = startOfToday - 6 * 24 * 3600 * 1000
  const ts = d.getTime()

  if (ts >= startOfToday) return 'today'
  if (ts >= startOfYesterday) return 'yesterday'
  if (ts >= startOf7Days) return 'last7days'
  return 'earlier'
}

/**
 * Computes a refined grouping key + label for long meeting lists:
 * Today -> Yesterday -> Last 7 Days -> Monthly buckets (e.g. "2026年11月" / "Nov 2026").
 */
export function getMeetingBucketMeta(
  iso: string,
  locale: LocaleCode,
  now: Date = new Date()
): { key: string; label: string; isRecent: boolean } {
  const base = getDateGroupKey(iso, now)
  if (base === 'today') {
    return { key: 'today', label: locale === 'zh-CN' ? '今天' : 'Today', isRecent: true }
  }
  if (base === 'yesterday') {
    return { key: 'yesterday', label: locale === 'zh-CN' ? '昨天' : 'Yesterday', isRecent: true }
  }
  if (base === 'last7days') {
    return { key: 'last7days', label: locale === 'zh-CN' ? '近 7 天' : 'Last 7 Days', isRecent: true }
  }

  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) {
    return { key: 'earlier', label: locale === 'zh-CN' ? '更早' : 'Earlier', isRecent: false }
  }
  const year = d.getFullYear()
  const month = d.getMonth() + 1
  const key = `month-${year}-${String(month).padStart(2, '0')}`
  const label =
    locale === 'zh-CN'
      ? `${year}年${month}月`
      : new Intl.DateTimeFormat('en-US', { year: 'numeric', month: 'short' }).format(d)
  return { key, label, isRecent: false }
}

/**
 * Returns a clean, uniform display title stripped of leading `【tag】` prefixes
 * and leading/trailing timestamps, delegating to the shared domain title utility.
 */
export function getCleanDisplayTitle(
  title: string,
  fallbackAppName?: string,
  locale?: LocaleCode
): string {
  return getDisplayMeetingTitle(title, fallbackAppName, locale)
}

export interface AppVisualMeta {
  badgeClass: string
  dotClass: string
  shortLabelZh: string
  shortLabelEn: string
  iconKind: 'feishu' | 'wechat' | 'tencent' | 'wecom' | 'dingtalk' | 'zoom' | 'teams' | 'browser' | 'import' | 'manual'
}

export function getAppVisual(appId: string, appName?: string): AppVisualMeta {
  const key = (appId || '').toLowerCase()
  const nameLower = (appName || '').toLowerCase()

  if (key === 'feishu' || nameLower.includes('飞书') || nameLower.includes('lark')) {
    return {
      badgeClass:
        'bg-sky-50 text-sky-700 border-sky-200/70 dark:bg-sky-500/12 dark:text-sky-300 dark:border-sky-500/25',
      dotClass: 'bg-sky-500',
      shortLabelZh: '飞书',
      shortLabelEn: 'Feishu',
      iconKind: 'feishu'
    }
  }
  if (key === 'wecom' || nameLower.includes('企业微信') || nameLower.includes('wecom')) {
    return {
      badgeClass:
        'bg-teal-50 text-teal-700 border-teal-200/70 dark:bg-teal-500/12 dark:text-teal-300 dark:border-teal-500/25',
      dotClass: 'bg-teal-500',
      shortLabelZh: '企业微信',
      shortLabelEn: 'WeCom',
      iconKind: 'wecom'
    }
  }
  if (key === 'wechat' || nameLower.includes('微信') || nameLower.includes('wechat')) {
    return {
      badgeClass:
        'bg-emerald-50 text-emerald-700 border-emerald-200/70 dark:bg-emerald-500/12 dark:text-emerald-300 dark:border-emerald-500/25',
      dotClass: 'bg-emerald-500',
      shortLabelZh: '微信',
      shortLabelEn: 'WeChat',
      iconKind: 'wechat'
    }
  }
  if (
    key === 'tencent-meeting' ||
    key === 'wemeet' ||
    nameLower.includes('腾讯') ||
    nameLower.includes('voov')
  ) {
    return {
      badgeClass:
        'bg-blue-50 text-blue-700 border-blue-200/70 dark:bg-blue-500/12 dark:text-blue-300 dark:border-blue-500/25',
      dotClass: 'bg-blue-500',
      shortLabelZh: '腾讯会议',
      shortLabelEn: 'Tencent',
      iconKind: 'tencent'
    }
  }
  if (key === 'dingtalk' || nameLower.includes('钉钉') || nameLower.includes('dingtalk')) {
    return {
      badgeClass:
        'bg-cyan-50 text-cyan-700 border-cyan-200/70 dark:bg-cyan-500/12 dark:text-cyan-300 dark:border-cyan-500/25',
      dotClass: 'bg-cyan-500',
      shortLabelZh: '钉钉',
      shortLabelEn: 'DingTalk',
      iconKind: 'dingtalk'
    }
  }
  if (key === 'zoom' || nameLower.includes('zoom')) {
    return {
      badgeClass:
        'bg-indigo-50 text-indigo-700 border-indigo-200/70 dark:bg-indigo-500/12 dark:text-indigo-300 dark:border-indigo-500/25',
      dotClass: 'bg-indigo-500',
      shortLabelZh: 'Zoom',
      shortLabelEn: 'Zoom',
      iconKind: 'zoom'
    }
  }
  if (key === 'teams' || nameLower.includes('teams')) {
    return {
      badgeClass:
        'bg-violet-50 text-violet-700 border-violet-200/70 dark:bg-violet-500/12 dark:text-violet-300 dark:border-violet-500/25',
      dotClass: 'bg-violet-500',
      shortLabelZh: 'Teams',
      shortLabelEn: 'Teams',
      iconKind: 'teams'
    }
  }
  if (key === 'browser' || nameLower.includes('浏览器') || nameLower.includes('browser') || nameLower.includes('meet')) {
    return {
      badgeClass:
        'bg-amber-50 text-amber-700 border-amber-200/70 dark:bg-amber-500/12 dark:text-amber-300 dark:border-amber-500/25',
      dotClass: 'bg-amber-500',
      shortLabelZh: '浏览器',
      shortLabelEn: 'Browser',
      iconKind: 'browser'
    }
  }
  if (key === 'import' || nameLower.includes('导入') || nameLower.includes('import')) {
    return {
      badgeClass:
        'bg-purple-50 text-purple-700 border-purple-200/70 dark:bg-purple-500/12 dark:text-purple-300 dark:border-purple-500/25',
      dotClass: 'bg-purple-500',
      shortLabelZh: '导入',
      shortLabelEn: 'Import',
      iconKind: 'import'
    }
  }
  return {
    badgeClass:
      'bg-slate-100 text-slate-700 border-slate-200/80 dark:bg-slate-800/80 dark:text-slate-300 dark:border-slate-700/70',
    dotClass: 'bg-slate-400',
    shortLabelZh: appName || '手动录制',
    shortLabelEn: appName || 'Manual',
    iconKind: 'manual'
  }
}

export function getStatusPillClass(status: MeetingStatus): string {
  switch (status) {
    case 'recording':
      return 'bg-rose-50 text-rose-700 border-rose-200/80 dark:bg-rose-500/15 dark:text-rose-300 dark:border-rose-500/30'
    case 'transcribing':
    case 'summarizing':
      return 'bg-indigo-50 text-indigo-700 border-indigo-200/80 dark:bg-indigo-500/15 dark:text-indigo-300 dark:border-indigo-500/30'
    case 'completed':
      return 'bg-emerald-50 text-emerald-700 border-emerald-200/80 dark:bg-emerald-500/15 dark:text-emerald-300 dark:border-emerald-500/30'
    case 'transcribed':
      return 'bg-sky-50 text-sky-700 border-sky-200/80 dark:bg-sky-500/15 dark:text-sky-300 dark:border-sky-500/30'
    case 'error':
      return 'bg-rose-50 text-rose-700 border-rose-200/80 dark:bg-rose-500/15 dark:text-rose-300 dark:border-rose-500/30'
    case 'recorded':
    default:
      return 'bg-amber-50 text-amber-700 border-amber-200/80 dark:bg-amber-500/15 dark:text-amber-300 dark:border-amber-500/30'
  }
}

export function getPipelineStageLabel(stage: PipelineStage, locale: LocaleCode): string {
  const isZh = locale === 'zh-CN'
  switch (stage) {
    case 'preparing':
    case 'vad':
    case 'transcribing':
    case 'merging':
    case 'correcting':
      return isZh ? '正在转写' : 'Transcribing'
    case 'summarizing':
      return isZh ? '正在 AI 润色总结' : 'AI Polishing & Summarizing'
    case 'done':
      return isZh ? '处理完成' : 'Completed'
    case 'error':
      return isZh ? '处理失败' : 'Failed'
  }
}

export function getErrorMessage(err: unknown, fallback = 'Unexpected error'): string {
  if (typeof err === 'string' && err.trim()) return err
  if (err instanceof Error && err.message) {
    // Strip Electron's "Error invoking remote method '...': Error: " prefix for clean UI
    return err.message.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/i, '').trim()
  }
  return fallback
}

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
