import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

export interface StorageRootResolveOptions {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  homeDir?: string
}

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

/**
 * Resolves the OS default storage root, honoring `MEETING_RELAY_DATA_DIR` first.
 * - Windows: %APPDATA%\MeetingRelay
 * - macOS: ~/Library/Application Support/MeetingRelay
 * - Linux: $XDG_DATA_HOME/meeting-relay or ~/.local/share/meeting-relay
 */
export function resolveDefaultStorageRoot(options?: StorageRootResolveOptions): string {
  const env = options?.env ?? process.env
  const platform = options?.platform ?? process.platform
  const home = options?.homeDir ?? homedir()

  const envOverride = env.MEETING_RELAY_DATA_DIR?.trim()
  if (envOverride) {
    return resolve(envOverride)
  }

  if (platform === 'win32') {
    const appData = env.APPDATA?.trim()
    if (appData) {
      return join(appData, 'MeetingRelay')
    }
    return join(home, 'AppData', 'Roaming', 'MeetingRelay')
  }

  if (platform === 'darwin') {
    return join(home, 'Library', 'Application Support', 'MeetingRelay')
  }

  const xdgDataHome = env.XDG_DATA_HOME?.trim()
  if (xdgDataHome) {
    return join(xdgDataHome, 'meeting-relay')
  }
  return join(home, '.local', 'share', 'meeting-relay')
}

/**
 * Resolves the active data root given an optional saved `config.storageRoot`.
 */
export function resolveStorageRoot(
  configuredStorageRoot?: string | null,
  options?: StorageRootResolveOptions
): string {
  const trimmed = configuredStorageRoot?.trim()
  if (trimmed) {
    return resolve(trimmed)
  }
  return resolveDefaultStorageRoot(options)
}

export function getConfigPath(root: string): string {
  return join(root, 'config.json')
}

export function getSecretsPath(root: string): string {
  return join(root, 'secrets.enc')
}

export function getSecretsKeyPath(root: string): string {
  return join(root, '.secrets.key')
}

export function getDatabasePath(root: string): string {
  return join(root, 'meeting-relay.sqlite')
}

export function getMeetingsRoot(root: string): string {
  return join(root, 'meetings')
}

export function getLogsRoot(root: string): string {
  return join(root, 'logs')
}

export function ensureBaseDirectories(root: string): void {
  mkdirSync(root, { recursive: true })
  mkdirSync(getMeetingsRoot(root), { recursive: true })
  mkdirSync(getLogsRoot(root), { recursive: true })
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

function toSafeDate(input: Date | string): Date {
  const date = typeof input === 'string' ? new Date(input) : input
  return Number.isNaN(date.getTime()) ? new Date() : date
}

/**
 * Formats local calendar date as `YYYY-MM-DD` for clean date-based folder grouping.
 */
export function formatDateFolderName(startedAt: Date | string): string {
  const d = toSafeDate(startedAt)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

/**
 * Formats local date and time as `YYYY-MM-DD HH:mm` for unified meeting title prefixes.
 */
export function formatDateTimePrefix(startedAt: Date | string): string {
  const d = toSafeDate(startedAt)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

/**
 * Formats local date and time as filesystem-safe `YYYY-MM-DD HH-mm` (no colons).
 */
export function formatDateTimeFilePrefix(startedAt: Date | string): string {
  const d = toSafeDate(startedAt)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}-${pad2(d.getMinutes())}`
}

/**
 * Strips any leading `【tag】` bracket prefixes so tag-prefixed filenames stay idempotent.
 */
export function stripLeadingTagPrefixes(text: string): string {
  return text
    .trim()
    .replace(/^(?:【[^】]*】\s*)+/u, '')
    .trim()
}

/**
 * Sanitizes a single tag label for safe inclusion inside `【tag】` cross-platform filenames.
 */
export function sanitizeTagForFileName(tag: string, maxCodePoints = 20): string {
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

/**
 * Formats one or more tags into a clean filename prefix such as `【内部】` or `【内部】【星云科技】`.
 * Caps total prefix budget so paths stay readable and safely below OS filename limits.
 */
export function formatTagFilePrefix(tags?: readonly string[]): string {
  if (!tags || tags.length === 0) return ''
  const seen = new Set<string>()
  const parts: string[] = []
  let totalChars = 0

  for (const raw of tags) {
    const clean = sanitizeTagForFileName(raw)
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
 * Strips any existing leading `YYYY-MM-DD HH:mm` / `YYYY-MM-DD HH-mm` / `YYYY/MM/DD_HHmm` prefix
 * so formatting unified `日期时间 + 主题` titles never doubles timestamps.
 */
export function stripLeadingDateTimePrefix(text: string): string {
  return text
    .trim()
    .replace(
      /^\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?(?:[\s_T]+\d{1,2}[:\-时点]\d{2}(?:[:\-分]\d{2})?)?[\s_\-—·:：]*/u,
      ''
    )
    .trim()
}

/**
 * Builds the canonical unified meeting title format: `YYYY-MM-DD HH:mm 主题`.
 */
export function formatMeetingTitleWithDateTime(
  startedAt: Date | string,
  topic: string
): string {
  const prefix = formatDateTimePrefix(startedAt)
  const cleanTopic = stripLeadingDateTimePrefix(topic)
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return cleanTopic ? `${prefix} ${cleanTopic}` : prefix
}

/**
 * Builds the sanitized cross-platform file/folder base name with optional `【标签】` prefix:
 * - Untagged: `2026-12-25 14-30 主题`
 * - Tagged:   `【内部】2026-12-25 14-30 主题`
 */
export function formatTaggedFileNameBase(
  startedAt: Date | string,
  titleOrHint: string,
  tags?: readonly string[]
): string {
  const untaggedTitle = stripLeadingTagPrefixes(titleOrHint)
  const formattedTitle = formatMeetingTitleWithDateTime(startedAt, untaggedTitle)
  const tagPrefix = formatTagFilePrefix(tags)
  return sanitizeFileNameBase(`${tagPrefix}${formattedTitle}`, 96)
}

/**
 * Converts an arbitrary app name or meeting title into a safe, concise cross-platform slug.
 * Preserves CJK characters and ASCII alphanumerics while removing forbidden path characters.
 */
export function slugifyForPath(input: string, maxCodePoints = 32): string {
  const cleaned = input
    .normalize('NFKC')
    // Remove ASCII control characters and filesystem-forbidden characters
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, ' ')
    // Collapse punctuation & whitespace runs into a single hyphen
    .replace(/[\s_.,;!@#$%^&+=~`()[\]{}'"，。；：！？、（）【】《》“”‘’]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')

  const codePoints = Array.from(cleaned)
  let slug = codePoints.slice(0, maxCodePoints).join('').replace(/^[-.]+|[-.]+$/g, '')

  if (!slug || WINDOWS_RESERVED_NAMES.has(slug.toUpperCase())) {
    slug = 'meeting'
  }
  return slug
}

/**
 * Produces a clean, human-readable cross-platform filename/folder base (preserving spaces & CJK,
 * converting `HH:mm` colons to `HH-mm`, stripping forbidden path characters & Windows trailing dots).
 */
export function sanitizeFileNameBase(input: string, maxCodePoints = 96): string {
  const cleaned = input
    .normalize('NFKC')
    // Convert time colons `14:30` -> `14-30` before stripping forbidden chars
    .replace(/(\d{1,2}):(\d{2})/g, '$1-$2')
    // Replace control characters and filesystem-forbidden characters with spaces
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, ' ')
    // Collapse whitespace runs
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
 * Builds clean audio filename matching meeting title (`YYYY-MM-DD HH-mm 主题_mic.wav`,
 * `YYYY-MM-DD HH-mm 主题_system.wav`, or `YYYY-MM-DD HH-mm 主题.<ext>` for single imported audio).
 */
export function buildAudioFileName(
  titleOrBase: string,
  kind: 'mic' | 'system' | 'imported',
  ext = '.wav'
): string {
  const safeBase = sanitizeFileNameBase(titleOrBase, 96)
  const normalizedExt = ext.startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}`
  if (kind === 'mic') {
    return `${safeBase}_mic${normalizedExt}`
  }
  if (kind === 'system') {
    return `${safeBase}_system${normalizedExt}`
  }
  return `${safeBase}${normalizedExt}`
}

/**
 * Computes clean date-organized path: `meetings/YYYY-MM-DD/[【标签】]YYYY-MM-DD HH-mm <topic>/` under `dataRoot`.
 */
export function buildMeetingDirPath(
  dataRoot: string,
  startedAt: Date | string,
  titleOrHint: string,
  _meetingId?: string,
  tags?: readonly string[]
): string {
  const dateFolder = formatDateFolderName(startedAt)
  const folderName = formatTaggedFileNameBase(startedAt, titleOrHint, tags)
  return join(getMeetingsRoot(dataRoot), dateFolder, folderName)
}

/**
 * Returns a collision-free directory path, appending ` (2)`, ` (3)`, ... only when another folder
 * already occupies `desiredDir`. Handles case-only renames safely on Windows.
 */
export function resolveUniqueDirPath(desiredDir: string, currentDir?: string): string {
  const isSameDir = (candidate: string): boolean => {
    if (!currentDir) return false
    const a = resolve(candidate)
    const b = resolve(currentDir)
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
  }

  if (isSameDir(desiredDir) || !existsSync(desiredDir)) {
    return desiredDir
  }

  for (let i = 2; i <= 999; i++) {
    const candidate = `${desiredDir} (${i})`
    if (isSameDir(candidate) || !existsSync(candidate)) {
      return candidate
    }
  }

  return `${desiredDir}-${randomBytes(3).toString('hex')}`
}

export function createMeetingDir(
  dataRoot: string,
  startedAt: Date | string,
  titleOrHint: string,
  meetingId?: string,
  tags?: readonly string[]
): string {
  const desired = buildMeetingDirPath(dataRoot, startedAt, titleOrHint, meetingId, tags)
  const uniqueDir = resolveUniqueDirPath(desired)
  mkdirSync(uniqueDir, { recursive: true })
  return uniqueDir
}

export interface AtomicWriteOptions {
  mode?: number
}

/**
 * Writes a file atomically via sibling temporary file + rename.
 * Handles Windows transient EPERM/EBUSY rename locks gracefully.
 */
export function atomicWriteFileSync(
  filePath: string,
  content: string | Uint8Array,
  options?: AtomicWriteOptions
): void {
  const parentDir = dirname(filePath)
  mkdirSync(parentDir, { recursive: true })

  const suffix = `${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}`
  const tempPath = `${filePath}.${suffix}.tmp`

  try {
    if (options?.mode !== undefined) {
      writeFileSync(tempPath, content, { mode: options.mode })
      if (process.platform !== 'win32') {
        chmodSync(tempPath, options.mode)
      }
    } else {
      writeFileSync(tempPath, content)
    }

    let renamed = false
    let lastError: unknown = null
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        renameSync(tempPath, filePath)
        renamed = true
        break
      } catch (error) {
        lastError = error
        const code = (error as NodeJS.ErrnoException)?.code
        if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') {
          throw error
        }
      }
    }

    if (!renamed) {
      // Fallback for locked target file on Windows: copy over and remove temp file
      try {
        copyFileSync(tempPath, filePath)
        unlinkSync(tempPath)
      } catch {
        throw lastError
      }
    }

    if (options?.mode !== undefined && process.platform !== 'win32') {
      chmodSync(filePath, options.mode)
    }
  } catch (error) {
    if (existsSync(tempPath)) {
      try {
        unlinkSync(tempPath)
      } catch {
        // Ignore cleanup failure
      }
    }
    throw error
  }
}
