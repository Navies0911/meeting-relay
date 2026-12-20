/**
 * Windows native helper bridge (`meeting-relay-win-helper.exe`).
 *
 * Wraps:
 *  - `devices`
 *  - `detect`
 *  - `detect --watch <intervalMs>`
 *  - `record --mic-out <p> --sys-out <p> [--target-pid <pid>] [--mic-device <id>] [--scope auto|app|system]`
 *
 * Uses safe line-buffered NDJSON parsing, timeouts, clean stdin `stop\n` shutdown
 * with kill fallback, and zero uncaught spawn/pipe errors.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AudioDeviceInfo, AudioDeviceList } from '@shared/types'
import type {
  DetectionSnapshot,
  NormalizedAudioSession,
  NormalizedWindow,
  PlatformDetectorProvider,
  ProcessAncestor,
  WinHelperRecordErrorEvent,
  WinHelperRecordEvent,
  WinHelperRecordLevelEvent,
  WinHelperRecordStartedEvent,
  WinHelperRecordStoppedEvent,
  WinHelperRecordWarningEvent,
  WinRecordStartOptions
} from './types'

const WIN_HELPER_FILENAME = 'meeting-relay-win-helper.exe'

interface RawWinDevicesOutput {
  osBuild?: number
  supportsProcessLoopback?: boolean
  microphones?: AudioDeviceInfo[]
  outputs?: AudioDeviceInfo[]
}

interface RawWinSession {
  pid?: number
  processName?: string
  exePath?: string
  ancestors?: Array<{ pid?: number; name?: string }>
}

interface RawWinWindow {
  pid?: number
  processName?: string
  className?: string
  title?: string
}

interface RawWinDetectOutput {
  osBuild?: number
  captureSessions?: RawWinSession[]
  renderSessions?: RawWinSession[]
  windows?: RawWinWindow[]
}

export interface WinHelperPathOptions {
  customHelperPath?: string
  isPackaged?: boolean
  resourcesPath?: string
  appPath?: string
  cwd?: string
}

export interface WinDetectWatchCallbacks {
  onSnapshot: (snapshot: DetectionSnapshot) => void
  onError?: (error: Error) => void
  onExit?: (code: number | null, signal: NodeJS.Signals | null) => void
}

export interface WinDetectWatcher {
  stop(): Promise<void>
  readonly isRunning: boolean
}

export interface WinRecordCallbacks {
  onLevel?: (event: WinHelperRecordLevelEvent) => void
  onWarning?: (event: WinHelperRecordWarningEvent) => void
  onError?: (event: WinHelperRecordErrorEvent) => void
  onExit?: (info: { code: number | null; signal: NodeJS.Signals | null; unexpected: boolean }) => void
}

export interface WinRecordStopResult {
  durationMs: number
  micBytes: number
  sysBytes: number
  scope: 'app' | 'system'
}

export interface WinRecordSession {
  readonly startedInfo: WinHelperRecordStartedEvent
  readonly isRunning: boolean
  stop(): Promise<WinRecordStopResult>
}

interface ElectronAppLike {
  isPackaged?: boolean
  getAppPath?: () => string
}

function tryGetElectronApp(): ElectronAppLike | null {
  if (!process.versions?.electron) {
    return null
  }
  try {
    const req = createRequire(import.meta.url)
    const mod = req('electron') as { app?: ElectronAppLike } | undefined
    return mod?.app ?? null
  } catch {
    return null
  }
}

/**
 * Pure line-buffered NDJSON parser supporting arbitrary chunk boundaries and LF/CRLF endings.
 */
export function createNdjsonLineParser(
  onLine: (line: string) => void
): { push: (chunk: Buffer | string) => void; flush: () => void } {
  let buffer = ''

  const emitLines = (): void => {
    let newlineIndex = buffer.indexOf('\n')
    while (newlineIndex !== -1) {
      const rawLine = buffer.slice(0, newlineIndex).replace(/\r$/, '').trim()
      buffer = buffer.slice(newlineIndex + 1)
      if (rawLine.length > 0) {
        onLine(rawLine)
      }
      newlineIndex = buffer.indexOf('\n')
    }
  }

  return {
    push(chunk: Buffer | string): void {
      buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      emitLines()
    },
    flush(): void {
      const remaining = buffer.replace(/\r$/, '').trim()
      buffer = ''
      if (remaining.length > 0) {
        onLine(remaining)
      }
    }
  }
}

/**
 * Resolves the path to `meeting-relay-win-helper.exe` across packaged Electron,
 * electron-vite dev mode, and standalone Vitest/CLI invocations.
 */
export function resolveWinHelperPath(options: WinHelperPathOptions = {}): string {
  if (options.customHelperPath) {
    return options.customHelperPath
  }

  const electronApp = tryGetElectronApp()
  const isPackaged = options.isPackaged ?? Boolean(electronApp?.isPackaged)
  const resourcesPath =
    options.resourcesPath ??
    (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  const appPath = options.appPath ?? electronApp?.getAppPath?.()
  const cwd = options.cwd ?? process.cwd()

  const candidates: string[] = []

  if (isPackaged && resourcesPath) {
    candidates.push(join(resourcesPath, 'bin', WIN_HELPER_FILENAME))
  }

  if (appPath) {
    candidates.push(join(appPath, 'native', 'win-helper', 'dist', WIN_HELPER_FILENAME))
    candidates.push(join(appPath, 'native', 'win-helper', 'build', 'Release', WIN_HELPER_FILENAME))
  }

  candidates.push(join(cwd, 'native', 'win-helper', 'dist', WIN_HELPER_FILENAME))
  candidates.push(join(cwd, 'native', 'win-helper', 'build', 'Release', WIN_HELPER_FILENAME))

  if (resourcesPath) {
    candidates.push(join(resourcesPath, 'bin', WIN_HELPER_FILENAME))
  }

  try {
    const currentDir = dirname(fileURLToPath(import.meta.url))
    // 2 levels up when bundled into `out/main/index.js`, 3 levels up from `src/main/platform/`
    candidates.push(
      join(currentDir, '..', '..', 'native', 'win-helper', 'dist', WIN_HELPER_FILENAME)
    )
    candidates.push(
      join(currentDir, '..', '..', 'native', 'win-helper', 'build', 'Release', WIN_HELPER_FILENAME)
    )
    candidates.push(
      join(currentDir, '..', '..', '..', 'native', 'win-helper', 'dist', WIN_HELPER_FILENAME)
    )
    candidates.push(
      join(
        currentDir,
        '..',
        '..',
        '..',
        'native',
        'win-helper',
        'build',
        'Release',
        WIN_HELPER_FILENAME
      )
    )
  } catch {
    // Ignore when import.meta.url cannot be resolved to a file path.
  }

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate
    }
  }

  return candidates[0] ?? join(cwd, 'native', 'win-helper', 'dist', WIN_HELPER_FILENAME)
}

function normalizeWinSession(raw: RawWinSession): NormalizedAudioSession {
  const ancestors: ProcessAncestor[] = Array.isArray(raw.ancestors)
    ? raw.ancestors
        .filter((a) => a && typeof a.name === 'string' && a.name.length > 0)
        .map((a) => ({
          pid: typeof a.pid === 'number' ? a.pid : 0,
          name: a.name ?? ''
        }))
    : []

  return {
    pid: typeof raw.pid === 'number' ? raw.pid : 0,
    processName: typeof raw.processName === 'string' ? raw.processName : '',
    exePath: typeof raw.exePath === 'string' && raw.exePath.length > 0 ? raw.exePath : undefined,
    ancestors
  }
}

function normalizeWinWindow(raw: RawWinWindow): NormalizedWindow {
  return {
    pid: typeof raw.pid === 'number' ? raw.pid : 0,
    processName: typeof raw.processName === 'string' ? raw.processName : '',
    className:
      typeof raw.className === 'string' && raw.className.length > 0 ? raw.className : undefined,
    title: typeof raw.title === 'string' ? raw.title : ''
  }
}

export function normalizeWinDetectPayload(
  raw: RawWinDetectOutput,
  timestampMs = Date.now()
): DetectionSnapshot {
  return {
    timestampMs,
    platform: 'win32',
    osBuild: typeof raw.osBuild === 'number' ? raw.osBuild : undefined,
    captureSessions: Array.isArray(raw.captureSessions)
      ? raw.captureSessions.map(normalizeWinSession)
      : [],
    renderSessions: Array.isArray(raw.renderSessions)
      ? raw.renderSessions.map(normalizeWinSession)
      : [],
    windows: Array.isArray(raw.windows) ? raw.windows.map(normalizeWinWindow) : []
  }
}

function getWavPayloadBytesFromDisk(filePath: string): number {
  try {
    const size = statSync(filePath).size
    return size > 44 ? size - 44 : 0
  } catch {
    return 0
  }
}

function safeWriteStop(child: ChildProcessWithoutNullStreams): void {
  try {
    if (!child.stdin.destroyed && child.stdin.writable) {
      child.stdin.write('stop\n')
      child.stdin.end()
    }
  } catch {
    // Ignore EPIPE / already closed stdin.
  }
}

function safeKillChild(child: ChildProcessWithoutNullStreams): void {
  try {
    if (child.exitCode === null && !child.killed) {
      child.kill()
    }
  } catch {
    // Ignore kill failures on already-exited processes.
  }
}

export class WinHelperBridge implements PlatformDetectorProvider {
  public readonly platform = 'win32' as const
  private readonly pathOptions: WinHelperPathOptions

  public constructor(pathOptions: WinHelperPathOptions = {}) {
    this.pathOptions = pathOptions
  }

  public getHelperPath(): string {
    return resolveWinHelperPath(this.pathOptions)
  }

  public isAvailable(): boolean {
    if (process.platform !== 'win32' && !this.pathOptions.customHelperPath) {
      return false
    }
    return existsSync(this.getHelperPath())
  }

  public async listDevices(timeoutMs = 8000): Promise<AudioDeviceList> {
    const helperPath = this.getHelperPath()
    if (!existsSync(helperPath)) {
      return {
        platform: 'win32',
        supportsProcessLoopback: false,
        audioBackend: 'wasapi',
        microphones: [],
        outputs: [],
        error: `Windows audio helper not found at ${helperPath}`
      }
    }

    try {
      const stdout = await this.execSingleShot(['devices'], timeoutMs)
      const parsed = this.parseLastJsonLine<RawWinDevicesOutput>(stdout)
      return {
        platform: 'win32',
        osBuild: typeof parsed.osBuild === 'number' ? parsed.osBuild : undefined,
        supportsProcessLoopback: Boolean(parsed.supportsProcessLoopback),
        audioBackend: 'wasapi',
        microphones: Array.isArray(parsed.microphones) ? parsed.microphones : [],
        outputs: Array.isArray(parsed.outputs) ? parsed.outputs : []
      }
    } catch (err) {
      return {
        platform: 'win32',
        supportsProcessLoopback: false,
        audioBackend: 'wasapi',
        microphones: [],
        outputs: [],
        error: err instanceof Error ? err.message : String(err)
      }
    }
  }

  public async detectSnapshot(timeoutMs = 5000): Promise<DetectionSnapshot> {
    const helperPath = this.getHelperPath()
    if (!existsSync(helperPath)) {
      throw new Error(`Windows audio helper not found at ${helperPath}`)
    }

    const stdout = await this.execSingleShot(['detect'], timeoutMs)
    const parsed = this.parseLastJsonLine<RawWinDetectOutput>(stdout)
    return normalizeWinDetectPayload(parsed, Date.now())
  }

  public watchDetect(
    intervalMs: number,
    callbacks: WinDetectWatchCallbacks
  ): WinDetectWatcher {
    const helperPath = this.getHelperPath()
    const safeInterval = Math.max(250, Math.round(intervalMs))
    let running = true
    let stopping = false
    let stopPromise: Promise<void> | null = null

    if (!existsSync(helperPath)) {
      running = false
      const err = new Error(`Windows audio helper not found at ${helperPath}`)
      queueMicrotask(() => {
        callbacks.onError?.(err)
        callbacks.onExit?.(null, null)
      })
      return {
        get isRunning(): boolean {
          return false
        },
        stop: async () => undefined
      }
    }

    let child: ChildProcessWithoutNullStreams
    try {
      child = spawn(helperPath, ['detect', '--watch', String(safeInterval)], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true
      })
    } catch (err) {
      running = false
      const spawnErr = err instanceof Error ? err : new Error(String(err))
      queueMicrotask(() => {
        callbacks.onError?.(spawnErr)
        callbacks.onExit?.(null, null)
      })
      return {
        get isRunning(): boolean {
          return false
        },
        stop: async () => undefined
      }
    }

    child.stdin.on('error', () => {
      // Prevent EPIPE unhandled error events during shutdown.
    })

    const parser = createNdjsonLineParser((line) => {
      try {
        const parsed = JSON.parse(line) as RawWinDetectOutput
        callbacks.onSnapshot(normalizeWinDetectPayload(parsed, Date.now()))
      } catch (err) {
        callbacks.onError?.(
          new Error(
            `Failed to parse win-helper detect NDJSON: ${err instanceof Error ? err.message : String(err)}`
          )
        )
      }
    })

    child.stdout.on('data', (chunk: Buffer) => {
      parser.push(chunk)
    })

    let stderrText = ''
    child.stderr.on('data', (chunk: Buffer) => {
      stderrText += chunk.toString('utf8')
      if (stderrText.length > 4096) {
        stderrText = stderrText.slice(-4096)
      }
    })

    child.on('error', (err) => {
      running = false
      callbacks.onError?.(err)
    })

    const exitPromise = new Promise<void>((resolve) => {
      child.once('close', (code, signal) => {
        parser.flush()
        running = false
        if (!stopping && code !== 0 && stderrText.trim().length > 0) {
          callbacks.onError?.(new Error(stderrText.trim()))
        }
        callbacks.onExit?.(code, signal)
        resolve()
      })
    })

    return {
      get isRunning(): boolean {
        return running
      },
      stop(): Promise<void> {
        if (stopPromise) {
          return stopPromise
        }
        stopping = true
        stopPromise = new Promise<void>((resolve) => {
          if (!running) {
            resolve()
            return
          }
          safeWriteStop(child)
          const killTimer = setTimeout(() => {
            safeKillChild(child)
          }, 3000)

          void exitPromise.finally(() => {
            clearTimeout(killTimer)
            resolve()
          })
        })
        return stopPromise
      }
    }
  }

  public async startRecord(
    options: WinRecordStartOptions,
    callbacks: WinRecordCallbacks = {},
    startTimeoutMs = 10000
  ): Promise<WinRecordSession> {
    const helperPath = this.getHelperPath()
    if (!existsSync(helperPath)) {
      throw new Error(`Windows audio helper not found at ${helperPath}`)
    }

    const args = ['record', '--mic-out', options.micOutPath, '--sys-out', options.sysOutPath]
    if (typeof options.targetPid === 'number' && options.targetPid > 0) {
      args.push('--target-pid', String(Math.floor(options.targetPid)))
    }
    if (options.micDeviceId && options.micDeviceId !== 'default') {
      args.push('--mic-device', options.micDeviceId)
    }
    if (options.scope) {
      args.push('--scope', options.scope)
    }

    const child = spawn(helperPath, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    })

    child.stdin.on('error', () => {
      // Prevent EPIPE unhandled error events.
    })

    let running = true
    let stopping = false
    let startedResolved = false
    let currentScope: 'app' | 'system' = options.scope === 'system' ? 'system' : 'app'
    let lastDurationMs = 0
    let stoppedEvent: WinHelperRecordStoppedEvent | null = null
    let lastErrorMessage = ''
    let stderrText = ''

    return new Promise<WinRecordSession>((resolveStart, rejectStart) => {
      let stopPromise: Promise<WinRecordStopResult> | null = null

      const failStart = (err: Error): void => {
        if (!startedResolved) {
          startedResolved = true
          clearTimeout(startTimer)
          safeKillChild(child)
          rejectStart(err)
        }
      }

      const startTimer = setTimeout(() => {
        failStart(new Error(`Windows audio helper did not emit 'started' within ${startTimeoutMs}ms`))
      }, startTimeoutMs)

      let resolveExit!: () => void
      const exitPromise = new Promise<void>((resolve) => {
        resolveExit = resolve
      })

      const parser = createNdjsonLineParser((line) => {
        let evt: WinHelperRecordEvent
        try {
          evt = JSON.parse(line) as WinHelperRecordEvent
        } catch {
          return
        }

        if (evt.type === 'started') {
          currentScope = evt.scope
          if (!startedResolved) {
            startedResolved = true
            clearTimeout(startTimer)

            const session: WinRecordSession = {
              startedInfo: evt,
              get isRunning(): boolean {
                return running
              },
              stop(): Promise<WinRecordStopResult> {
                if (stopPromise) {
                  return stopPromise
                }
                stopping = true
                stopPromise = new Promise<WinRecordStopResult>((resolveStop) => {
                  const buildResult = (): WinRecordStopResult => {
                    if (stoppedEvent) {
                      return {
                        durationMs: stoppedEvent.durationMs,
                        micBytes: stoppedEvent.micBytes,
                        sysBytes: stoppedEvent.sysBytes,
                        scope: currentScope
                      }
                    }
                    return {
                      durationMs: lastDurationMs,
                      micBytes: getWavPayloadBytesFromDisk(options.micOutPath),
                      sysBytes: getWavPayloadBytesFromDisk(options.sysOutPath),
                      scope: currentScope
                    }
                  }

                  if (!running) {
                    resolveStop(buildResult())
                    return
                  }

                  safeWriteStop(child)
                  const killTimer = setTimeout(() => {
                    safeKillChild(child)
                  }, 5000)

                  void exitPromise.finally(() => {
                    clearTimeout(killTimer)
                    resolveStop(buildResult())
                  })
                })
                return stopPromise
              }
            }

            resolveStart(session)
          }
          return
        }

        if (evt.type === 'level') {
          lastDurationMs = evt.durationMs
          currentScope = evt.scope
          callbacks.onLevel?.(evt)
          return
        }

        if (evt.type === 'warning') {
          if (evt.code === 'process_loopback_fallback') {
            currentScope = 'system'
          }
          callbacks.onWarning?.(evt)
          return
        }

        if (evt.type === 'error') {
          lastErrorMessage = `${evt.code}: ${evt.message}`
          callbacks.onError?.(evt)
          if (!startedResolved) {
            failStart(new Error(evt.message || evt.code))
          }
          return
        }

        if (evt.type === 'stopped') {
          stoppedEvent = evt
          lastDurationMs = evt.durationMs
        }
      })

      child.stdout.on('data', (chunk: Buffer) => {
        parser.push(chunk)
      })

      child.stderr.on('data', (chunk: Buffer) => {
        stderrText += chunk.toString('utf8')
        if (stderrText.length > 4096) {
          stderrText = stderrText.slice(-4096)
        }
      })

      child.on('error', (err) => {
        running = false
        failStart(err)
      })

      child.once('close', (code, signal) => {
        parser.flush()
        running = false
        resolveExit()

        if (!startedResolved) {
          const detail = lastErrorMessage || stderrText.trim() || `exit code ${code}`
          failStart(new Error(`Windows audio helper exited before recording started (${detail})`))
          return
        }

        callbacks.onExit?.({
          code,
          signal,
          unexpected: !stopping
        })
      })
    })
  }

  private execSingleShot(args: string[], timeoutMs: number): Promise<string> {
    const helperPath = this.getHelperPath()

    return new Promise<string>((resolve, reject) => {
      let settled = false
      let stdout = ''
      let stderr = ''

      let child: ChildProcessWithoutNullStreams
      try {
        child = spawn(helperPath, args, {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true
        })
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)))
        return
      }

      child.stdin.on('error', () => {
        // Ignore stdin errors.
      })
      try {
        child.stdin.end()
      } catch {
        // Ignore.
      }

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true
          safeKillChild(child)
          reject(new Error(`Windows helper '${args[0]}' timed out after ${timeoutMs}ms`))
        }
      }, timeoutMs)

      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8')
      })

      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8')
      })

      child.on('error', (err) => {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          reject(err)
        }
      })

      child.once('close', (code) => {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          if (code !== 0) {
            reject(
              new Error(
                `Windows helper '${args[0]}' exited with code ${code}${stderr.trim() ? `: ${stderr.trim()}` : ''}`
              )
            )
            return
          }
          resolve(stdout)
        }
      })
    })
  }

  private parseLastJsonLine<T>(stdout: string): T {
    const lines = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0)

    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        return JSON.parse(lines[i]) as T
      } catch {
        // Continue checking earlier lines if any diagnostic text appeared.
      }
    }

    throw new Error(`Windows helper produced invalid JSON output: ${stdout.slice(0, 200)}`)
  }
}
