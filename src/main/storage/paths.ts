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

/**
 * Converts an arbitrary app name or meeting title into a safe, concise cross-platform directory slug.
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

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

/**
 * Computes `meetings/YYYY/MM/dd-HHmm-<slug>-<shortId>/` under `dataRoot`.
 */
export function buildMeetingDirPath(
  dataRoot: string,
  startedAt: Date | string,
  slugHint: string,
  meetingId: string
): string {
  const date = typeof startedAt === 'string' ? new Date(startedAt) : startedAt
  const safeDate = Number.isNaN(date.getTime()) ? new Date() : date

  const year = String(safeDate.getFullYear())
  const month = pad2(safeDate.getMonth() + 1)
  const day = pad2(safeDate.getDate())
  const hours = pad2(safeDate.getHours())
  const minutes = pad2(safeDate.getMinutes())

  const slug = slugifyForPath(slugHint)
  const shortId =
    meetingId
      .replace(/[^a-zA-Z0-9]/g, '')
      .slice(0, 8)
      .toLowerCase() || randomBytes(4).toString('hex')

  return join(getMeetingsRoot(dataRoot), year, month, `${day}-${hours}${minutes}-${slug}-${shortId}`)
}

export function createMeetingDir(
  dataRoot: string,
  startedAt: Date | string,
  slugHint: string,
  meetingId: string
): string {
  const dirPath = buildMeetingDirPath(dataRoot, startedAt, slugHint, meetingId)
  mkdirSync(dirPath, { recursive: true })
  return dirPath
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
