/**
 * Custom `meeting-audio://` Electron protocol handler with full RFC 9110
 * HTTP Range (`206 Partial Content`) seeking support and strict path traversal protection.
 *
 * Security invariants:
 *  - Every requested file path MUST resolve strictly inside `<DATA_ROOT>/meetings/`.
 *  - Rejects `..`, null bytes, malformed percent-encoding, backslashes, and symlink escapes.
 */

import { createReadStream, existsSync, realpathSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { extname, isAbsolute, relative, resolve, sep } from 'node:path'

export const MEETING_AUDIO_SCHEME = 'meeting-audio'
export const MEETING_AUDIO_HOST = 'local'

export type ParsedByteRange =
  | { status: 'none' }
  | { status: 'valid'; start: number; end: number }
  | { status: 'unsatisfiable' }

/**
 * Pure RFC 9110 single byte-range parser supporting:
 *  - `bytes=start-end`
 *  - `bytes=start-`
 *  - `bytes=-suffixLength`
 */
export function parseByteRange(rangeHeader: string | null, totalSize: number): ParsedByteRange {
  if (!rangeHeader || !rangeHeader.trim()) {
    return { status: 'none' }
  }

  const trimmed = rangeHeader.trim()
  const match = /^bytes=(\d*)-(\d*)$/i.exec(trimmed)
  if (!match) {
    return { status: 'unsatisfiable' }
  }

  if (totalSize <= 0) {
    return { status: 'unsatisfiable' }
  }

  const startStr = match[1]
  const endStr = match[2]

  if (startStr === '' && endStr === '') {
    return { status: 'unsatisfiable' }
  }

  // Suffix range: bytes=-500 (last 500 bytes)
  if (startStr === '') {
    const suffixLen = Number.parseInt(endStr, 10)
    if (!Number.isFinite(suffixLen) || suffixLen <= 0) {
      return { status: 'unsatisfiable' }
    }
    const start = Math.max(0, totalSize - suffixLen)
    return { status: 'valid', start, end: totalSize - 1 }
  }

  const start = Number.parseInt(startStr, 10)
  if (!Number.isFinite(start) || start < 0 || start >= totalSize) {
    return { status: 'unsatisfiable' }
  }

  if (endStr === '') {
    return { status: 'valid', start, end: totalSize - 1 }
  }

  const requestedEnd = Number.parseInt(endStr, 10)
  if (!Number.isFinite(requestedEnd) || requestedEnd < start) {
    return { status: 'unsatisfiable' }
  }

  return {
    status: 'valid',
    start,
    end: Math.min(requestedEnd, totalSize - 1)
  }
}

export function getAudioMimeType(filePath: string): string {
  switch (extname(filePath).toLowerCase()) {
    case '.wav':
      return 'audio/wav'
    case '.mp3':
      return 'audio/mpeg'
    case '.m4a':
    case '.mp4':
      return 'audio/mp4'
    case '.ogg':
    case '.oga':
      return 'audio/ogg'
    case '.webm':
      return 'audio/webm'
    case '.flac':
      return 'audio/flac'
    case '.aac':
      return 'audio/aac'
    default:
      return 'application/octet-stream'
  }
}

/**
 * Builds a canonical `meeting-audio://local/<encoded-relative-path>` URL for a file
 * strictly inside `meetingsRoot`. Returns `null` if the file lies outside `meetingsRoot`.
 */
export function buildMeetingAudioUrl(
  meetingsRoot: string,
  absoluteFilePath: string
): string | null {
  const rootResolved = resolve(meetingsRoot)
  const fileResolved = resolve(absoluteFilePath)
  const rel = relative(rootResolved, fileResolved)

  if (!rel || rel === '.' || rel.startsWith('..') || isAbsolute(rel)) {
    return null
  }

  const segments = rel
    .split(sep)
    .filter((s) => s.length > 0)
    .map((s) => encodeURIComponent(s))

  if (segments.length === 0) {
    return null
  }

  return `${MEETING_AUDIO_SCHEME}://${MEETING_AUDIO_HOST}/${segments.join('/')}`
}

/**
 * Safely maps a `meeting-audio://` request URL to an absolute file path strictly inside
 * `meetingsRoot`. Returns `null` if the URL is invalid or attempts path/symlink traversal.
 */
export function resolveSafeMeetingAudioPath(
  meetingsRoot: string,
  requestUrl: string
): string | null {
  // Reject raw traversal tokens (including percent-encoded dot-segments like `%2e%2e`,
  // which WHATWG `new URL()` silently normalizes away before exposing `parsed.pathname`).
  const schemePrefix = `${MEETING_AUDIO_SCHEME}://`
  if (!requestUrl.toLowerCase().startsWith(schemePrefix) || requestUrl.includes('\\')) {
    return null
  }
  const afterScheme = requestUrl.slice(schemePrefix.length)
  const firstSlash = afterScheme.indexOf('/')
  if (firstSlash === -1) {
    return null
  }
  const rawPathOnly = afterScheme.slice(firstSlash).split(/[?#]/, 1)[0]
  for (const rawPart of rawPathOnly.split('/')) {
    if (!rawPart) continue
    let decodedPart: string
    try {
      decodedPart = decodeURIComponent(rawPart)
    } catch {
      return null
    }
    if (
      decodedPart === '.' ||
      decodedPart === '..' ||
      decodedPart.includes('\0') ||
      decodedPart.includes('/') ||
      decodedPart.includes('\\') ||
      decodedPart.includes(':')
    ) {
      return null
    }
  }

  let parsed: URL
  try {
    parsed = new URL(requestUrl)
  } catch {
    return null
  }

  if (parsed.protocol !== `${MEETING_AUDIO_SCHEME}:`) {
    return null
  }

  const rawSegments = parsed.pathname.split('/').filter((s) => s.length > 0)
  if (rawSegments.length === 0) {
    return null
  }

  const decodedSegments: string[] = []
  for (const rawSeg of rawSegments) {
    let decoded: string
    try {
      decoded = decodeURIComponent(rawSeg)
    } catch {
      return null
    }

    if (
      !decoded ||
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('\0') ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      decoded.includes(':')
    ) {
      return null
    }
    decodedSegments.push(decoded)
  }

  const rootResolved = resolve(meetingsRoot)
  const targetResolved = resolve(rootResolved, ...decodedSegments)
  const rel = relative(rootResolved, targetResolved)

  if (!rel || rel === '.' || rel.startsWith('..') || isAbsolute(rel)) {
    return null
  }

  // Symlink escape protection when both root and target exist on disk
  if (existsSync(rootResolved) && existsSync(targetResolved)) {
    try {
      const realRoot = realpathSync(rootResolved)
      const realTarget = realpathSync(targetResolved)
      const realRel = relative(realRoot, realTarget)
      if (!realRel || realRel === '.' || realRel.startsWith('..') || isAbsolute(realRel)) {
        return null
      }
      return realTarget
    } catch {
      return null
    }
  }

  return targetResolved
}

function createWebStreamFromFileRange(
  filePath: string,
  start: number,
  end: number
): ReadableStream<Uint8Array> {
  let nodeStream: ReturnType<typeof createReadStream> | null = null

  return new ReadableStream<Uint8Array>({
    start(controller) {
      nodeStream = createReadStream(filePath, { start, end })
      nodeStream.on('data', (chunk: string | Buffer) => {
        const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
        try {
          controller.enqueue(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength))
        } catch {
          nodeStream?.destroy()
        }
      })
      nodeStream.once('end', () => {
        try {
          controller.close()
        } catch {
          // Stream already canceled/closed.
        }
      })
      nodeStream.once('error', (err) => {
        try {
          controller.error(err)
        } catch {
          // Stream already canceled/closed.
        }
      })
    },
    cancel() {
      nodeStream?.destroy()
      nodeStream = null
    }
  })
}

/**
 * Pure Fetch API handler for `meeting-audio://` requests with `206 Partial Content` support.
 */
export async function handleMeetingAudioRequest(
  request: Request,
  meetingsRoot: string
): Promise<Response> {
  const method = request.method.toUpperCase()
  if (method !== 'GET' && method !== 'HEAD') {
    return new Response('Method Not Allowed', { status: 405 })
  }

  const resolvedPath = resolveSafeMeetingAudioPath(meetingsRoot, request.url)
  if (!resolvedPath) {
    return new Response('Forbidden', { status: 403 })
  }

  let fileStat: ReturnType<typeof statSync>
  try {
    fileStat = statSync(resolvedPath)
  } catch {
    return new Response('Not Found', { status: 404 })
  }

  if (!fileStat.isFile()) {
    return new Response('Not Found', { status: 404 })
  }

  const totalSize = fileStat.size
  const contentType = getAudioMimeType(resolvedPath)
  const rangeHeader = request.headers.get('range')
  const parsedRange = parseByteRange(rangeHeader, totalSize)

  if (parsedRange.status === 'unsatisfiable') {
    return new Response('Range Not Satisfiable', {
      status: 416,
      headers: {
        'Content-Range': `bytes */${totalSize}`,
        'Accept-Ranges': 'bytes'
      }
    })
  }

  if (parsedRange.status === 'valid') {
    const { start, end } = parsedRange
    const chunkLength = end - start + 1
    const headers = new Headers({
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
      'Content-Range': `bytes ${start}-${end}/${totalSize}`,
      'Content-Length': String(chunkLength),
      'Cache-Control': 'no-cache'
    })

    if (method === 'HEAD') {
      return new Response(null, { status: 206, headers })
    }

    const body = createWebStreamFromFileRange(resolvedPath, start, end)
    return new Response(body, { status: 206, headers })
  }

  const headers = new Headers({
    'Content-Type': contentType,
    'Accept-Ranges': 'bytes',
    'Content-Length': String(totalSize),
    'Cache-Control': 'no-cache'
  })

  if (method === 'HEAD' || totalSize === 0) {
    return new Response(null, { status: 200, headers })
  }

  const body = createWebStreamFromFileRange(resolvedPath, 0, totalSize - 1)
  return new Response(body, { status: 200, headers })
}

function getElectronProtocol(): typeof import('electron').protocol {
  const req = createRequire(import.meta.url)
  const mod = req('electron') as typeof import('electron')
  return mod.protocol
}

/**
 * Registers `meeting-audio` as a privileged scheme. MUST be called before `app.whenReady()`.
 */
export function registerMeetingAudioScheme(): void {
  const protocol = getElectronProtocol()
  protocol.registerSchemesAsPrivileged([
    {
      scheme: MEETING_AUDIO_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        stream: true,
        corsEnabled: true
      }
    }
  ])
}

/**
 * Registers the runtime `meeting-audio://` protocol handler. Call after `app.whenReady()`.
 */
export function registerMeetingAudioProtocol(getMeetingsRoot: () => string): void {
  const protocol = getElectronProtocol()
  protocol.handle(MEETING_AUDIO_SCHEME, (request) =>
    handleMeetingAudioRequest(request, getMeetingsRoot())
  )
}
