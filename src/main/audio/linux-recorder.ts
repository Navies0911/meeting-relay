/**
 * Synchronized dual-track Linux audio recorder for Ubuntu 22.04 PulseAudio 15.99
 * and PipeWire-Pulse.
 *
 * - Prefers `parec` (`pulseaudio-utils`) with automatic fallback to `pw-record`.
 * - Mic track: `parec --device=<selected|@DEFAULT_SOURCE@> --format=s16le --rate=16000 --channels=1 --raw --latency-msec=30`
 * - System track:
 *     - Per-app isolation when `scope !== 'system'` and `targetSinkInputId` is available:
 *       `parec --monitor-stream=<sinkInputId> --format=s16le --rate=16000 --channels=1 --raw --latency-msec=30`
 *     - Automatic seamless fallback to `@DEFAULT_MONITOR@` (or `<outputDeviceId>.monitor`)
 *       if the per-app stream exits or fails mid-call!
 * - Graceful single-track degradation if either mic or system capture is unavailable.
 * - Both tracks write through `CrashSafeWavWriter` sharing one monotonic start timestamp
 *   with 2-second (64,000-byte) RIFF header flush + fsync.
 * - Real-time 150ms telemetry callbacks (`micRms`, `micPeak`, `sysRms`, `sysPeak`, `durationMs`, `scope`).
 */

import { execFileSync, spawn, type ChildProcessByStdio } from 'node:child_process'
import type { Readable } from 'node:stream'
import type { AudioScope } from '@shared/types'
import { CrashSafeWavWriter, type AudioLevelMetrics } from './wav-file-writer'

export type LinuxCaptureBinary = 'parec' | 'pw-record'

export interface LinuxRecordStartOptions {
  micOutPath: string
  sysOutPath: string
  micDeviceId?: string
  outputDeviceId?: string
  scope?: AudioScope
  targetSinkInputId?: number
  telemetryIntervalMs?: number
}

export interface LinuxRecordLevelEvent {
  micRms: number
  micPeak: number
  sysRms: number
  sysPeak: number
  durationMs: number
  scope: 'app' | 'system'
}

export interface LinuxRecordWarningEvent {
  code: string
  message: string
}

export interface LinuxRecordCallbacks {
  onLevel?: (event: LinuxRecordLevelEvent) => void
  onWarning?: (event: LinuxRecordWarningEvent) => void
  onUnexpectedStop?: (error: Error) => void
}

export interface LinuxRecordStartedInfo {
  backend: LinuxCaptureBinary
  scope: 'app' | 'system'
  micActive: boolean
  sysActive: boolean
}

export interface LinuxRecordStopResult {
  durationMs: number
  micBytes: number
  sysBytes: number
  scope: 'app' | 'system'
}

type CaptureProcess = ChildProcessByStdio<null, Readable, Readable>

/**
 * Pure CLI argument builder for `parec` microphone capture.
 */
export function buildParecMicArgs(micDeviceId?: string): string[] {
  const device = micDeviceId && micDeviceId !== 'default' ? micDeviceId : '@DEFAULT_SOURCE@'
  return [
    `--device=${device}`,
    '--format=s16le',
    '--rate=16000',
    '--channels=1',
    '--raw',
    '--latency-msec=30'
  ]
}

/**
 * Pure CLI argument builder for `parec` system/app capture.
 */
export function buildParecSystemArgs(options: {
  scope?: AudioScope
  targetSinkInputId?: number
  outputDeviceId?: string
}): { args: string[]; effectiveScope: 'app' | 'system' } {
  const wantsApp =
    options.scope !== 'system' &&
    typeof options.targetSinkInputId === 'number' &&
    Number.isInteger(options.targetSinkInputId) &&
    options.targetSinkInputId >= 0

  if (wantsApp) {
    return {
      effectiveScope: 'app',
      args: [
        `--monitor-stream=${options.targetSinkInputId}`,
        '--format=s16le',
        '--rate=16000',
        '--channels=1',
        '--raw',
        '--latency-msec=30'
      ]
    }
  }

  let monitorDevice = '@DEFAULT_MONITOR@'
  if (options.outputDeviceId && options.outputDeviceId !== 'default') {
    monitorDevice = options.outputDeviceId.endsWith('.monitor')
      ? options.outputDeviceId
      : `${options.outputDeviceId}.monitor`
  }

  return {
    effectiveScope: 'system',
    args: [
      `--device=${monitorDevice}`,
      '--format=s16le',
      '--rate=16000',
      '--channels=1',
      '--raw',
      '--latency-msec=30'
    ]
  }
}

/**
 * Pure CLI argument builder for `pw-record` microphone capture fallback.
 */
export function buildPwRecordMicArgs(micDeviceId?: string): string[] {
  const args = ['--format=s16', '--rate=16000', '--channels=1', '--raw']
  if (micDeviceId && micDeviceId !== 'default') {
    args.push(`--target=${micDeviceId}`)
  }
  args.push('-')
  return args
}

/**
 * Pure CLI argument builder for `pw-record` system sink monitor capture fallback.
 */
export function buildPwRecordSystemArgs(outputDeviceId?: string): string[] {
  const args = [
    '--format=s16',
    '--rate=16000',
    '--channels=1',
    '--raw',
    '-P',
    'stream.capture.sink=true'
  ]
  if (outputDeviceId && outputDeviceId !== 'default') {
    args.push(`--target=${outputDeviceId}`)
  }
  args.push('-')
  return args
}

function commandExists(binary: string): boolean {
  try {
    execFileSync('which', [binary], { stdio: 'ignore', timeout: 1500 })
    return true
  } catch {
    return false
  }
}

export function detectLinuxCaptureBinary(): LinuxCaptureBinary | null {
  if (commandExists('parec')) {
    return 'parec'
  }
  if (commandExists('pw-record')) {
    return 'pw-record'
  }
  return null
}

function terminateChildGracefully(child: CaptureProcess | null, timeoutMs = 2000): Promise<void> {
  if (!child) return Promise.resolve()
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve()
  }

  return new Promise<void>((resolve) => {
    let settled = false
    const finish = (): void => {
      if (!settled) {
        settled = true
        clearTimeout(killTimer)
        resolve()
      }
    }

    child.once('close', finish)
    child.once('error', finish)

    try {
      child.kill('SIGTERM')
    } catch {
      finish()
      return
    }

    const killTimer = setTimeout(() => {
      try {
        if (child.exitCode === null) {
          child.kill('SIGKILL')
        }
      } catch {
        // Ignore already-dead process.
      }
      finish()
    }, timeoutMs)
  })
}

export class LinuxDualTrackSession {
  public readonly startedInfo: LinuxRecordStartedInfo

  private readonly backend: LinuxCaptureBinary
  private readonly options: LinuxRecordStartOptions
  private readonly callbacks: LinuxRecordCallbacks
  private readonly startTimeMs: number
  private readonly micWriter: CrashSafeWavWriter
  private readonly sysWriter: CrashSafeWavWriter

  private micProc: CaptureProcess | null = null
  private sysProc: CaptureProcess | null = null
  private micActive = false
  private sysActive = false
  private currentScope: 'app' | 'system' = 'system'
  private micFallbackAttempted = false
  private sysFallbackAttempted = false

  private lastMicLevels: AudioLevelMetrics = { rms: 0, peak: 0 }
  private lastSysLevels: AudioLevelMetrics = { rms: 0, peak: 0 }
  private lastMicChunkAt = 0
  private lastSysChunkAt = 0

  private telemetryTimer: ReturnType<typeof setInterval> | null = null
  private stopping = false
  private stopPromise: Promise<LinuxRecordStopResult> | null = null

  private constructor(
    backend: LinuxCaptureBinary,
    options: LinuxRecordStartOptions,
    callbacks: LinuxRecordCallbacks,
    startTimeMs: number,
    micWriter: CrashSafeWavWriter,
    sysWriter: CrashSafeWavWriter
  ) {
    this.backend = backend
    this.options = options
    this.callbacks = callbacks
    this.startTimeMs = startTimeMs
    this.micWriter = micWriter
    this.sysWriter = sysWriter
    this.startedInfo = {
      backend,
      scope: 'system',
      micActive: false,
      sysActive: false
    }
  }

  public get isRunning(): boolean {
    return !this.stopping && (this.micActive || this.sysActive)
  }

  public static async start(
    options: LinuxRecordStartOptions,
    callbacks: LinuxRecordCallbacks = {},
    forcedBinary?: LinuxCaptureBinary
  ): Promise<LinuxDualTrackSession> {
    const backend = forcedBinary ?? detectLinuxCaptureBinary()
    if (!backend) {
      throw new Error(
        'Neither `parec` (pulseaudio-utils) nor `pw-record` (pipewire-bin) is installed on this Linux system.'
      )
    }

    const startTimeMs = performance.now()
    const micWriter = new CrashSafeWavWriter(options.micOutPath, { startTimeMs })
    const sysWriter = new CrashSafeWavWriter(options.sysOutPath, { startTimeMs })

    const session = new LinuxDualTrackSession(
      backend,
      options,
      callbacks,
      startTimeMs,
      micWriter,
      sysWriter
    )

    try {
      await session.launchTracks()
    } catch (err) {
      await session.cleanupOnStartFailure()
      throw err
    }

    return session
  }

  private async launchTracks(): Promise<void> {
    const customMic = Boolean(this.options.micDeviceId && this.options.micDeviceId !== 'default')
    this.spawnMicTrack(customMic ? this.options.micDeviceId : undefined)

    const wantsAppStream =
      this.backend === 'parec' &&
      this.options.scope !== 'system' &&
      typeof this.options.targetSinkInputId === 'number' &&
      this.options.targetSinkInputId >= 0

    if (wantsAppStream) {
      this.spawnSystemTrack(this.options.targetSinkInputId)
    } else {
      if (this.options.scope === 'app') {
        this.emitWarning(
          'process_loopback_fallback',
          'Per-app PulseAudio sink-input not available; falling back to system monitor capture.'
        )
      }
      this.spawnSystemTrack(undefined)
    }

    // Brief startup verification window so immediate spawn/device errors trigger fallbacks cleanly
    await new Promise<void>((resolve) => setTimeout(resolve, 250))

    if (!this.micActive && !this.sysActive) {
      throw new Error('no_audio_sources: Neither microphone nor system audio capture could start.')
    }

    this.startedInfo.scope = this.currentScope
    this.startedInfo.micActive = this.micActive
    this.startedInfo.sysActive = this.sysActive

    const intervalMs = Math.max(50, this.options.telemetryIntervalMs ?? 150)
    this.telemetryTimer = setInterval(() => {
      this.emitTelemetry()
    }, intervalMs)
  }

  private spawnMicTrack(deviceId?: string): void {
    const args =
      this.backend === 'parec' ? buildParecMicArgs(deviceId) : buildPwRecordMicArgs(deviceId)
    const spawnedAt = performance.now()

    let child: CaptureProcess
    try {
      child = spawn(this.backend, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, LC_ALL: 'C', LANG: 'C' }
      })
    } catch (err) {
      this.handleMicTrackFailure(
        deviceId,
        spawnedAt,
        err instanceof Error ? err.message : String(err)
      )
      return
    }

    this.micProc = child
    this.micActive = true
    let stderrText = ''

    child.stdout.on('data', (chunk: Buffer) => {
      if (this.stopping) return
      const now = performance.now()
      this.lastMicLevels = this.micWriter.writePcm(chunk, now)
      this.lastMicChunkAt = now
    })

    child.stderr.on('data', (chunk: Buffer) => {
      stderrText += chunk.toString('utf8')
      if (stderrText.length > 1024) stderrText = stderrText.slice(-1024)
    })

    child.on('error', (err) => {
      if (this.micProc !== child) return
      this.handleMicTrackFailure(deviceId, spawnedAt, err.message)
    })

    child.once('close', (code) => {
      if (this.micProc !== child) return
      this.micProc = null
      if (this.stopping) {
        this.micActive = false
        return
      }
      this.handleMicTrackFailure(
        deviceId,
        spawnedAt,
        stderrText.trim() || `exited with code ${code}`
      )
    })
  }

  private handleMicTrackFailure(
    attemptedDeviceId: string | undefined,
    spawnedAt: number,
    reason: string
  ): void {
    if (this.stopping) return
    this.micActive = false
    this.micProc = null

    const ranBriefly = performance.now() - spawnedAt < 2000
    if (attemptedDeviceId && !this.micFallbackAttempted && ranBriefly) {
      this.micFallbackAttempted = true
      this.emitWarning(
        'mic_device_fallback',
        `Selected microphone (${attemptedDeviceId}) failed (${reason}); falling back to default microphone.`
      )
      this.spawnMicTrack(undefined)
      return
    }

    this.emitWarning('mic_unavailable', `Microphone capture unavailable: ${reason}`)
    this.checkIfAllTracksDead(reason)
  }

  private spawnSystemTrack(sinkInputId?: number): void {
    let args: string[]
    if (this.backend === 'parec') {
      const built = buildParecSystemArgs({
        scope: sinkInputId !== undefined ? 'app' : 'system',
        targetSinkInputId: sinkInputId,
        outputDeviceId: this.options.outputDeviceId
      })
      args = built.args
      this.currentScope = built.effectiveScope
    } else {
      args = buildPwRecordSystemArgs(this.options.outputDeviceId)
      this.currentScope = 'system'
    }

    let child: CaptureProcess
    try {
      child = spawn(this.backend, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, LC_ALL: 'C', LANG: 'C' }
      })
    } catch (err) {
      this.handleSystemTrackFailure(
        sinkInputId !== undefined,
        err instanceof Error ? err.message : String(err)
      )
      return
    }

    this.sysProc = child
    this.sysActive = true
    let stderrText = ''

    child.stdout.on('data', (chunk: Buffer) => {
      if (this.stopping) return
      const now = performance.now()
      this.lastSysLevels = this.sysWriter.writePcm(chunk, now)
      this.lastSysChunkAt = now
    })

    child.stderr.on('data', (chunk: Buffer) => {
      stderrText += chunk.toString('utf8')
      if (stderrText.length > 1024) stderrText = stderrText.slice(-1024)
    })

    child.on('error', (err) => {
      if (this.sysProc !== child) return
      this.handleSystemTrackFailure(sinkInputId !== undefined, err.message)
    })

    child.once('close', (code) => {
      if (this.sysProc !== child) return
      this.sysProc = null
      if (this.stopping) {
        this.sysActive = false
        return
      }
      this.handleSystemTrackFailure(
        sinkInputId !== undefined,
        stderrText.trim() || `exited with code ${code}`
      )
    })
  }

  private handleSystemTrackFailure(wasAppMonitorStream: boolean, reason: string): void {
    if (this.stopping) return
    this.sysActive = false
    this.sysProc = null

    if (wasAppMonitorStream && !this.sysFallbackAttempted) {
      this.sysFallbackAttempted = true
      this.currentScope = 'system'
      this.emitWarning(
        'process_loopback_fallback',
        `Per-app monitor stream ended (${reason}); switching seamlessly to @DEFAULT_MONITOR@.`
      )
      this.spawnSystemTrack(undefined)
      return
    }

    this.emitWarning('sys_unavailable', `System audio capture unavailable: ${reason}`)
    this.checkIfAllTracksDead(reason)
  }

  private checkIfAllTracksDead(reason: string): void {
    if (!this.stopping && !this.micActive && !this.sysActive) {
      this.stopping = true
      this.clearTelemetryTimer()
      this.micWriter.close()
      this.sysWriter.close()
      this.callbacks.onUnexpectedStop?.(
        new Error(`All Linux audio capture tracks stopped unexpectedly: ${reason}`)
      )
    }
  }

  private emitWarning(code: string, message: string): void {
    this.callbacks.onWarning?.({ code, message })
  }

  private emitTelemetry(): void {
    if (this.stopping) return
    const now = performance.now()
    const micFresh = now - this.lastMicChunkAt <= 350
    const sysFresh = now - this.lastSysChunkAt <= 350

    this.callbacks.onLevel?.({
      micRms: micFresh ? this.lastMicLevels.rms : 0,
      micPeak: micFresh ? this.lastMicLevels.peak : 0,
      sysRms: sysFresh ? this.lastSysLevels.rms : 0,
      sysPeak: sysFresh ? this.lastSysLevels.peak : 0,
      durationMs: Math.max(0, Math.round(now - this.startTimeMs)),
      scope: this.currentScope
    })
  }

  private clearTelemetryTimer(): void {
    if (this.telemetryTimer !== null) {
      clearInterval(this.telemetryTimer)
      this.telemetryTimer = null
    }
  }

  private async cleanupOnStartFailure(): Promise<void> {
    this.stopping = true
    this.clearTelemetryTimer()
    await Promise.all([
      terminateChildGracefully(this.micProc, 1000),
      terminateChildGracefully(this.sysProc, 1000)
    ])
    this.micProc = null
    this.sysProc = null
    this.micActive = false
    this.sysActive = false
    this.micWriter.close()
    this.sysWriter.close()
  }

  public stop(): Promise<LinuxRecordStopResult> {
    if (this.stopPromise) {
      return this.stopPromise
    }

    this.stopping = true
    this.clearTelemetryTimer()

    this.stopPromise = (async () => {
      const micChild = this.micProc
      const sysChild = this.sysProc
      this.micProc = null
      this.sysProc = null
      this.micActive = false
      this.sysActive = false

      await Promise.all([
        terminateChildGracefully(micChild, 2000),
        terminateChildGracefully(sysChild, 2000)
      ])

      const micClosed = this.micWriter.close()
      const sysClosed = this.sysWriter.close()
      const wallDurationMs = Math.max(0, Math.round(performance.now() - this.startTimeMs))
      const durationMs = Math.max(wallDurationMs, micClosed.durationMs, sysClosed.durationMs)

      return {
        durationMs,
        micBytes: micClosed.dataBytes,
        sysBytes: sysClosed.dataBytes,
        scope: this.currentScope
      }
    })()

    return this.stopPromise
  }
}
