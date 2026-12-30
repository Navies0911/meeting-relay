import { execFile, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'

/**
 * Fallback audio decoder callback (e.g. Electron renderer Chromium Web Audio API)
 * that converts any compressed audio file into a 16kHz mono PCM16 WAV Buffer.
 */
export type AudioDecodeFallback = (
  filePath: string,
  signal?: AbortSignal
) => Promise<Buffer | null>

export interface DecodeAudioOptions {
  decodeFallback?: AudioDecodeFallback
  signal?: AbortSignal
  ffmpegPath?: string
  timeoutMs?: number
}

export interface CompressWavToMp3Options {
  bitrateKbps?: number
  signal?: AbortSignal
  ffmpegPath?: string
  timeoutMs?: number
}

const DEFAULT_FFMPEG_TIMEOUT_MS = 120_000
const DEFAULT_MP3_COMPRESS_TIMEOUT_MS = 30_000
const FFMPEG_PROBE_TIMEOUT_MS = 5_000

let cachedEnvKey: string | undefined
let cachedEnvResolved: string | null = null
let cachedSystemPath: string | null | undefined
let cachedSystemHasLibmp3lame: boolean | undefined

function createAbortError(message = 'Audio decode aborted'): Error {
  const err = new Error(message)
  err.name = 'AbortError'
  return err
}

function isValidWavBuffer(raw: Buffer | Uint8Array | null | undefined): Buffer | null {
  if (!raw) {
    return null
  }
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength)
  if (
    buf.length < 44 ||
    buf.toString('ascii', 0, 4) !== 'RIFF' ||
    buf.toString('ascii', 8, 12) !== 'WAVE'
  ) {
    return null
  }
  return buf
}

function probeExecutable(binPath: string): boolean {
  try {
    execFileSync(binPath, ['-version'], {
      stdio: 'ignore',
      timeout: FFMPEG_PROBE_TIMEOUT_MS,
      windowsHide: true
    })
    return true
  } catch {
    return false
  }
}

/**
 * Resets the cached ffmpeg binary lookup (intended for tests or PATH changes).
 */
export function resetFfmpegBinaryCache(): void {
  cachedEnvKey = undefined
  cachedEnvResolved = null
  cachedSystemPath = undefined
  cachedSystemHasLibmp3lame = undefined
}

/**
 * Finds an available ffmpeg executable cross-platform (Windows + Linux/macOS).
 * Checks `process.env.FFMPEG_PATH` first, then locates `ffmpeg.exe` (win32) via `where.exe`
 * or `ffmpeg` (POSIX) via `which`, falling back to a direct `-version` probe.
 * Results are cached per process.
 */
export function findFfmpegBinary(): string | null {
  const envPath = process.env.FFMPEG_PATH?.trim()
  if (envPath) {
    if (cachedEnvKey === envPath) {
      if (cachedEnvResolved) {
        return cachedEnvResolved
      }
    } else {
      cachedEnvKey = envPath
      cachedEnvResolved = probeExecutable(envPath) ? envPath : null
      if (cachedEnvResolved) {
        return cachedEnvResolved
      }
    }
  }

  if (cachedSystemPath !== undefined) {
    return cachedSystemPath
  }

  const isWin = process.platform === 'win32'
  const locator = isWin ? 'where.exe' : 'which'
  const target = isWin ? 'ffmpeg.exe' : 'ffmpeg'

  try {
    const out = execFileSync(locator, [target], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: FFMPEG_PROBE_TIMEOUT_MS,
      windowsHide: true
    })
    const candidates = out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
    for (const candidate of candidates) {
      if (existsSync(candidate)) {
        cachedSystemPath = candidate
        return candidate
      }
    }
  } catch {
    // Locator command unavailable or ffmpeg not found on PATH; fall through to direct probe
  }

  if (probeExecutable(target)) {
    cachedSystemPath = target
    return target
  }

  if (isWin && probeExecutable('ffmpeg')) {
    cachedSystemPath = 'ffmpeg'
    return 'ffmpeg'
  }

  cachedSystemPath = null
  return null
}

/**
 * Decodes any ffmpeg-supported audio/video file to a 16kHz mono 16-bit PCM WAV Buffer.
 * Uses `execFile` with argument arrays (no shell interpolation) and `windowsHide: true`,
 * writing to a temporary `.wav` file in `os.tmpdir()` to avoid stdout buffer limits and
 * guarantee a complete RIFF header with accurate data size.
 */
export async function decodeWithFfmpeg(
  filePath: string,
  signal?: AbortSignal,
  ffmpegPath?: string,
  timeoutMs = DEFAULT_FFMPEG_TIMEOUT_MS
): Promise<Buffer> {
  if (signal?.aborted) {
    throw createAbortError()
  }

  const bin = ffmpegPath !== undefined ? ffmpegPath.trim() : findFfmpegBinary()
  if (!bin) {
    throw new Error('ffmpeg binary not found')
  }

  const safeTimeoutMs =
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.floor(timeoutMs) : DEFAULT_FFMPEG_TIMEOUT_MS

  const tmpOut = join(
    tmpdir(),
    `meeting-relay-decode-${process.pid}-${Date.now()}-${randomUUID()}.wav`
  )

  const args = [
    '-nostdin',
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-i',
    filePath,
    '-vn',
    '-ac',
    '1',
    '-ar',
    '16000',
    '-c:a',
    'pcm_s16le',
    tmpOut
  ]

  try {
    await new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(createAbortError())
        return
      }

      let settled = false
      let timedOut = false
      let aborted = false
      let forceKillTimer: NodeJS.Timeout | null = null

      const finish = (err?: Error): void => {
        if (settled) {
          return
        }
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        if (err) {
          reject(err)
        } else {
          resolve()
        }
      }

      const killChild = (): void => {
        try {
          if (!child.killed && child.exitCode === null) {
            child.kill()
            if (process.platform !== 'win32') {
              forceKillTimer = setTimeout(() => {
                try {
                  if (!child.killed && child.exitCode === null) {
                    child.kill('SIGKILL')
                  }
                } catch {
                  // Ignore follow-up kill error
                }
              }, 2_000)
              forceKillTimer.unref?.()
            }
          }
        } catch {
          // Ignore kill error if process already exited
        }
      }

      const onAbort = (): void => {
        aborted = true
        killChild()
        finish(createAbortError())
      }

      const child = execFile(
        bin,
        args,
        {
          windowsHide: true,
          maxBuffer: 4 * 1024 * 1024
        },
        (error, _stdout, stderr) => {
          if (forceKillTimer) {
            clearTimeout(forceKillTimer)
            forceKillTimer = null
          }
          if (aborted) {
            finish(createAbortError())
            return
          }
          if (timedOut) {
            finish(new Error(`ffmpeg decode timed out after ${safeTimeoutMs}ms`))
            return
          }
          if (error) {
            const detail = typeof stderr === 'string' ? stderr.trim() : ''
            finish(
              new Error(
                detail ? `ffmpeg decode failed: ${detail}` : `ffmpeg decode failed: ${error.message}`
              )
            )
            return
          }
          finish()
        }
      )

      // On Windows, if killed mid-write, temp file handle may only release once child closes
      child.once('close', () => {
        if (forceKillTimer) {
          clearTimeout(forceKillTimer)
          forceKillTimer = null
        }
        if (aborted || timedOut) {
          try {
            rmSync(tmpOut, { force: true })
          } catch {
            // Ignore cleanup failure
          }
        }
      })

      const timer = setTimeout(() => {
        timedOut = true
        killChild()
        finish(new Error(`ffmpeg decode timed out after ${safeTimeoutMs}ms`))
      }, safeTimeoutMs)

      signal?.addEventListener('abort', onAbort, { once: true })
    })

    if (signal?.aborted) {
      throw createAbortError()
    }

    const wavBuffer = await readFile(tmpOut)
    const validated = isValidWavBuffer(wavBuffer)
    if (!validated) {
      throw new Error('ffmpeg produced an invalid or empty WAV output')
    }
    return validated
  } finally {
    try {
      await rm(tmpOut, { force: true })
    } catch {
      // Ignore temp file cleanup error (e.g. file already removed or locked briefly on Windows)
    }
  }
}

/**
 * Decodes an audio file to a 16kHz mono PCM16 WAV Buffer:
 * - `.wav` files are read directly from disk.
 * - Non-WAV files try `ffmpeg` first (if available), then fall back to `options.decodeFallback`
 *   (e.g. Electron Chromium Web Audio API).
 * - Never throws unhandled; returns `null` if decoding fails or is aborted.
 */
export async function decodeAudioFileToWavBuffer(
  filePath: string,
  options?: DecodeAudioOptions
): Promise<Buffer | null> {
  if (options?.signal?.aborted) {
    return null
  }

  const ext = extname(filePath).toLowerCase()
  if (ext === '.wav') {
    try {
      if (!existsSync(filePath)) {
        return null
      }
      const raw = readFileSync(filePath)
      return raw.length > 0 ? raw : null
    } catch {
      return null
    }
  }

  const resolvedFfmpeg =
    options?.ffmpegPath !== undefined ? options.ffmpegPath.trim() || null : findFfmpegBinary()

  if (resolvedFfmpeg) {
    try {
      const wavBuffer = await decodeWithFfmpeg(
        filePath,
        options?.signal,
        resolvedFfmpeg,
        options?.timeoutMs
      )
      if (options?.signal?.aborted) {
        return null
      }
      return wavBuffer
    } catch {
      if (options?.signal?.aborted) {
        return null
      }
      // Fall through to decodeFallback
    }
  }

  if (options?.signal?.aborted) {
    return null
  }

  if (options?.decodeFallback) {
    try {
      const fallbackRaw = await options.decodeFallback(filePath, options.signal)
      if (options?.signal?.aborted) {
        return null
      }
      return isValidWavBuffer(fallbackRaw)
    } catch {
      return null
    }
  }

  return null
}

/**
 * Compresses an in-memory WAV chunk into a compact mono 16kHz MP3 Buffer (default 48 kbps)
 * using `ffmpeg` / `ffmpeg.exe` (`libmp3lame`) to cut WAN upload size by ~5.5x.
 *
 * Uses `execFile` argument arrays (no shell interpolation) and `windowsHide: true`, cleaning
 * all temporary files in `finally`. Never throws: returns `null` safely if `ffmpeg`,
 * `libmp3lame`, or encoding is unavailable/aborted so callers seamlessly keep the WAV buffer.
 */
export async function compressWavChunkToMp3(
  wavBuffer: Buffer,
  options?: CompressWavToMp3Options
): Promise<Buffer | null> {
  if (options?.signal?.aborted) {
    return null
  }

  const validWav = isValidWavBuffer(wavBuffer)
  if (!validWav) {
    return null
  }

  const usingExplicitPath = options?.ffmpegPath !== undefined
  if (!usingExplicitPath && cachedSystemHasLibmp3lame === false) {
    return null
  }

  const bin = usingExplicitPath ? options.ffmpegPath!.trim() || null : findFfmpegBinary()
  if (!bin) {
    return null
  }

  const bitrateKbps = Math.max(16, Math.min(192, Math.round(options?.bitrateKbps ?? 48)))
  const safeTimeoutMs =
    Number.isFinite(options?.timeoutMs) && (options?.timeoutMs ?? 0) > 0
      ? Math.floor(options!.timeoutMs!)
      : DEFAULT_MP3_COMPRESS_TIMEOUT_MS

  const uid = `${process.pid}-${Date.now()}-${randomUUID()}`
  const tmpIn = join(tmpdir(), `meeting-relay-mp3-in-${uid}.wav`)
  const tmpOut = join(tmpdir(), `meeting-relay-mp3-out-${uid}.mp3`)

  const args = [
    '-nostdin',
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-i',
    tmpIn,
    '-vn',
    '-ac',
    '1',
    '-ar',
    '16000',
    '-c:a',
    'libmp3lame',
    '-b:a',
    `${bitrateKbps}k`,
    tmpOut
  ]

  try {
    await writeFile(tmpIn, validWav)
    if (options?.signal?.aborted) {
      return null
    }

    await new Promise<void>((resolve, reject) => {
      if (options?.signal?.aborted) {
        reject(createAbortError('MP3 compression aborted'))
        return
      }

      let settled = false
      let timedOut = false
      let aborted = false
      let forceKillTimer: NodeJS.Timeout | null = null

      const finish = (err?: Error): void => {
        if (settled) {
          return
        }
        settled = true
        clearTimeout(timer)
        options?.signal?.removeEventListener('abort', onAbort)
        if (err) {
          reject(err)
        } else {
          resolve()
        }
      }

      const killChild = (): void => {
        try {
          if (!child.killed && child.exitCode === null) {
            child.kill()
            if (process.platform !== 'win32') {
              forceKillTimer = setTimeout(() => {
                try {
                  if (!child.killed && child.exitCode === null) {
                    child.kill('SIGKILL')
                  }
                } catch {
                  // Ignore follow-up kill error
                }
              }, 2_000)
              forceKillTimer.unref?.()
            }
          }
        } catch {
          // Ignore kill error if process already exited
        }
      }

      const onAbort = (): void => {
        aborted = true
        killChild()
        finish(createAbortError('MP3 compression aborted'))
      }

      const child = execFile(
        bin,
        args,
        {
          windowsHide: true,
          maxBuffer: 4 * 1024 * 1024
        },
        (error, _stdout, stderr) => {
          if (forceKillTimer) {
            clearTimeout(forceKillTimer)
            forceKillTimer = null
          }
          if (aborted) {
            finish(createAbortError('MP3 compression aborted'))
            return
          }
          if (timedOut) {
            finish(new Error(`ffmpeg MP3 compression timed out after ${safeTimeoutMs}ms`))
            return
          }
          if (error) {
            const detail = typeof stderr === 'string' ? stderr.trim() : ''
            if (
              !usingExplicitPath &&
              /unknown encoder.*libmp3lame|encoder.*libmp3lame.*not found|libmp3lame.*not available/i.test(
                detail
              )
            ) {
              cachedSystemHasLibmp3lame = false
            }
            finish(new Error(detail || error.message))
            return
          }
          finish()
        }
      )

      child.once('close', () => {
        if (forceKillTimer) {
          clearTimeout(forceKillTimer)
          forceKillTimer = null
        }
        if (aborted || timedOut) {
          for (const p of [tmpIn, tmpOut]) {
            try {
              rmSync(p, { force: true })
            } catch {
              // Ignore cleanup failure
            }
          }
        }
      })

      const timer = setTimeout(() => {
        timedOut = true
        killChild()
        finish(new Error(`ffmpeg MP3 compression timed out after ${safeTimeoutMs}ms`))
      }, safeTimeoutMs)

      options?.signal?.addEventListener('abort', onAbort, { once: true })
    })

    if (options?.signal?.aborted) {
      return null
    }

    const mp3Buffer = await readFile(tmpOut)
    if (mp3Buffer.length === 0) {
      return null
    }
    if (!usingExplicitPath) {
      cachedSystemHasLibmp3lame = true
    }
    return mp3Buffer
  } catch {
    return null
  } finally {
    await Promise.all([
      rm(tmpIn, { force: true }).catch(() => undefined),
      rm(tmpOut, { force: true }).catch(() => undefined)
    ])
  }
}
