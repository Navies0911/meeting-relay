/**
 * Unified cross-platform recording orchestrator (`RecorderManager`).
 *
 * Coordinates:
 *  - Windows (`WinHelperBridge` -> `meeting-relay-win-helper.exe`)
 *  - Linux (`LinuxDualTrackSession` -> `parec` / `pw-record` + per-app `sinkInputId`)
 *  - Pre-flight disk space guard (`fs.statfsSync` against `minFreeDiskMb`)
 *  - `SilenceWatch` sliding 60s window auto-stop (`micPeak < 0.015 && sysPeak < 0.015`
 *    continuously for `silenceAutoStopMinutes`, disabled when `0`)
 *  - Electron `powerSaveBlocker` (`prevent-app-suspension`) while recording
 */

import { existsSync, statfsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import type {
  AppConfig,
  AudioScope,
  LocaleCode,
  RecordingState,
  RecordingWarning
} from '@shared/types'
import {
  LinuxAudioDetector,
  WinHelperBridge,
  type WinRecordSession
} from '../platform'
import { LinuxDualTrackSession } from './linux-recorder'

export const SILENCE_PEAK_THRESHOLD = 0.015
export const SILENCE_SLIDING_WINDOW_MS = 60_000

export interface DiskSpaceCheckResult {
  ok: boolean
  freeBytes: number
  requiredBytes: number
  checkedPath: string
  errorMessage?: string
}

/**
 * Checks available free disk space on the filesystem containing `targetDir` (or its
 * nearest existing ancestor) using `fs.statfsSync`.
 */
export function checkDiskSpace(
  targetDir: string,
  minFreeDiskMb: number,
  locale: LocaleCode = 'zh-CN'
): DiskSpaceCheckResult {
  const requiredMb = Math.max(0, minFreeDiskMb)
  const requiredBytes = requiredMb * 1024 * 1024

  let probePath = resolve(targetDir)
  while (!existsSync(probePath)) {
    const parent = dirname(probePath)
    if (parent === probePath) {
      break
    }
    probePath = parent
  }

  let freeBytes = 0
  try {
    const stats = statfsSync(probePath)
    freeBytes = Number(stats.bavail) * Number(stats.bsize)
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    return {
      ok: true,
      freeBytes: 0,
      requiredBytes,
      checkedPath: probePath,
      errorMessage: `statfsSync unavailable (${detail})`
    }
  }

  if (requiredBytes > 0 && freeBytes < requiredBytes) {
    const freeMb = Math.floor(freeBytes / (1024 * 1024))
    const freeGbStr = (freeBytes / (1024 * 1024 * 1024)).toFixed(2)
    const reqGbStr = (requiredMb / 1024).toFixed(2)
    const errorMessage =
      locale === 'en-US'
        ? `Insufficient free disk space: only ${freeMb} MB (${freeGbStr} GB) available, at least ${requiredMb} MB (${reqGbStr} GB) required to start recording.`
        : `磁盘可用空间不足：当前仅剩 ${freeMb} MB（${freeGbStr} GB），至少需要 ${requiredMb} MB（${reqGbStr} GB）才能开始录制。`

    return {
      ok: false,
      freeBytes,
      requiredBytes,
      checkedPath: probePath,
      errorMessage
    }
  }

  return {
    ok: true,
    freeBytes,
    requiredBytes,
    checkedPath: probePath
  }
}

export interface SilenceWatchOptions {
  autoStopMinutes: number
  peakThreshold?: number
  windowMs?: number
  startTimeMs?: number
}

export interface SilenceWatchTickResult {
  isWindowSilent: boolean
  silentDurationMs: number
  shouldAutoStop: boolean
}

/**
 * Tracks a sliding 60-second window of audio peaks (`micPeak` & `sysPeak`).
 * Triggers auto-stop once both tracks remain below `peakThreshold` (default 0.015)
 * continuously for `autoStopMinutes` (disabled when `autoStopMinutes <= 0`).
 */
export class SilenceWatch {
  private autoStopMinutes: number
  private readonly peakThreshold: number
  private readonly windowMs: number
  private readonly startTimeMs: number

  private windowSamples: Array<{ timeMs: number; maxPeak: number }> = []
  private lastSoundAtMs: number | null = null
  private continuousSilenceSinceMs: number | null = null
  private triggered = false

  public constructor(options: SilenceWatchOptions) {
    this.autoStopMinutes = Math.max(0, options.autoStopMinutes)
    this.peakThreshold = options.peakThreshold ?? SILENCE_PEAK_THRESHOLD
    this.windowMs = options.windowMs ?? SILENCE_SLIDING_WINDOW_MS
    this.startTimeMs = options.startTimeMs ?? Date.now()
  }

  public setAutoStopMinutes(minutes: number): void {
    this.autoStopMinutes = Math.max(0, minutes)
  }

  public feed(nowMs: number, micPeak: number, sysPeak: number): SilenceWatchTickResult {
    const maxPeak = Math.max(micPeak, sysPeak)
    this.windowSamples.push({ timeMs: nowMs, maxPeak })

    // Evict samples older than the sliding 60-second window
    const cutoff = nowMs - this.windowMs
    while (this.windowSamples.length > 0 && this.windowSamples[0].timeMs < cutoff) {
      this.windowSamples.shift()
    }

    if (maxPeak >= this.peakThreshold) {
      this.lastSoundAtMs = nowMs
      this.continuousSilenceSinceMs = null
      return {
        isWindowSilent: false,
        silentDurationMs: 0,
        shouldAutoStop: false
      }
    }

    const hasSoundInWindow = this.windowSamples.some((s) => s.maxPeak >= this.peakThreshold)
    if (hasSoundInWindow) {
      return {
        isWindowSilent: false,
        silentDurationMs: 0,
        shouldAutoStop: false
      }
    }

    if (this.continuousSilenceSinceMs === null) {
      this.continuousSilenceSinceMs = this.lastSoundAtMs ?? this.startTimeMs
    }

    const silentDurationMs = Math.max(0, nowMs - this.continuousSilenceSinceMs)
    const targetMs = this.autoStopMinutes * 60_000
    const shouldAutoStop =
      !this.triggered && this.autoStopMinutes > 0 && silentDurationMs >= targetMs

    if (shouldAutoStop) {
      this.triggered = true
    }

    return {
      isWindowSilent: true,
      silentDurationMs,
      shouldAutoStop
    }
  }

  public reset(nowMs = Date.now()): void {
    this.windowSamples = []
    this.lastSoundAtMs = nowMs
    this.continuousSilenceSinceMs = null
    this.triggered = false
  }
}

export interface PowerSaveBlockerAdapter {
  start(type: 'prevent-app-suspension'): number
  stop(id: number): void
  isStarted(id: number): boolean
}

function tryGetElectronPowerSaveBlocker(): PowerSaveBlockerAdapter | null {
  if (!process.versions?.electron) {
    return null
  }
  try {
    const req = createRequire(import.meta.url)
    const mod = req('electron') as { powerSaveBlocker?: PowerSaveBlockerAdapter } | undefined
    return mod?.powerSaveBlocker ?? null
  } catch {
    return null
  }
}

export type RecordingStopReason = 'manual' | 'meeting_ended' | 'silence_timeout' | 'shutdown' | 'error'

export interface RecorderStartRequest {
  meetingId: string
  meetingDir: string
  micOutPath: string
  sysOutPath: string
  appId?: string | null
  appName?: string | null
  targetPid?: number
  targetSinkInputId?: number
  scope?: AudioScope
  autoStopEligible?: boolean
}

export interface RecorderStopSummary {
  meetingId: string
  appId: string | null
  appName: string | null
  micOutPath: string
  sysOutPath: string
  durationMs: number
  micBytes: number
  sysBytes: number
  scope: 'app' | 'system'
  reason: RecordingStopReason
  startedAt: string
  endedAt: string
  warnings: RecordingWarning[]
}

export interface RecorderManagerCallbacks {
  onStateChange?: (state: RecordingState) => void
  onAutoStopped?: (summary: RecorderStopSummary) => void
  onUnexpectedError?: (error: Error, partialSummary: RecorderStopSummary) => void
}

export interface RecorderManagerOptions {
  config: AppConfig
  winBridge?: WinHelperBridge
  linuxDetector?: LinuxAudioDetector
  powerSaveBlocker?: PowerSaveBlockerAdapter | null
  callbacks?: RecorderManagerCallbacks
  platform?: NodeJS.Platform
}

function createIdleRecordingState(): RecordingState {
  return {
    isRecording: false,
    meetingId: null,
    appId: null,
    appName: null,
    scope: null,
    durationMs: 0,
    micLevel: 0,
    sysLevel: 0,
    micPeak: 0,
    sysPeak: 0,
    micActive: false,
    sysActive: false,
    startedAt: null,
    warnings: []
  }
}

interface ActiveSessionContext {
  request: RecorderStartRequest
  startedAt: string
  platformBackend: 'win32' | 'linux'
  winSession?: WinRecordSession
  linuxSession?: LinuxDualTrackSession
  silenceWatch: SilenceWatch
  powerBlockerId: number | null
}

export class RecorderManager {
  private config: AppConfig
  private readonly winBridge: WinHelperBridge
  private readonly linuxDetector: LinuxAudioDetector
  private readonly powerSaveBlocker: PowerSaveBlockerAdapter | null
  private readonly callbacks: RecorderManagerCallbacks
  private readonly platform: NodeJS.Platform

  private state: RecordingState = createIdleRecordingState()
  private active: ActiveSessionContext | null = null
  private stopInFlight: Promise<RecorderStopSummary | null> | null = null

  public constructor(options: RecorderManagerOptions) {
    this.config = options.config
    this.winBridge = options.winBridge ?? new WinHelperBridge()
    this.linuxDetector = options.linuxDetector ?? new LinuxAudioDetector()
    this.powerSaveBlocker =
      options.powerSaveBlocker !== undefined
        ? options.powerSaveBlocker
        : tryGetElectronPowerSaveBlocker()
    this.callbacks = options.callbacks ?? {}
    this.platform = options.platform ?? process.platform
  }

  public updateConfig(config: AppConfig): void {
    this.config = config
    if (this.active) {
      this.active.silenceWatch.setAutoStopMinutes(config.detection.silenceAutoStopMinutes)
    }
  }

  public getState(): RecordingState {
    return {
      ...this.state,
      warnings: this.state.warnings.map((w) => ({ ...w }))
    }
  }

  public isRecording(): boolean {
    return this.active !== null && this.state.isRecording
  }

  public getActiveMeetingId(): string | null {
    return this.active?.request.meetingId ?? null
  }

  public async startRecording(request: RecorderStartRequest): Promise<RecordingState> {
    if (this.active || this.stopInFlight) {
      throw new Error(
        this.config.locale === 'en-US'
          ? 'A recording is already in progress.'
          : '当前已有正在进行的录制，请先停止后再开始新的录制。'
      )
    }

    // 1. Pre-flight disk space guard
    const diskCheck = checkDiskSpace(
      request.meetingDir,
      this.config.detection.minFreeDiskMb,
      this.config.locale
    )
    if (!diskCheck.ok) {
      throw new Error(diskCheck.errorMessage ?? 'Insufficient disk space')
    }

    // 2. Acquire Electron powerSaveBlocker to keep system awake while recording
    let powerBlockerId: number | null = null
    if (this.powerSaveBlocker) {
      try {
        powerBlockerId = this.powerSaveBlocker.start('prevent-app-suspension')
      } catch {
        powerBlockerId = null
      }
    }

    const startedAt = new Date().toISOString()
    const scope = request.scope ?? this.config.audio.scope
    const silenceWatch = new SilenceWatch({
      autoStopMinutes: this.config.detection.silenceAutoStopMinutes,
      startTimeMs: Date.now()
    })

    const ctx: ActiveSessionContext = {
      request,
      startedAt,
      platformBackend: this.platform === 'win32' ? 'win32' : 'linux',
      silenceWatch,
      powerBlockerId
    }

    this.active = ctx

    const handleWarning = (code: string, message: string): void => {
      if (this.active !== ctx) return
      const warning: RecordingWarning = {
        code,
        message,
        timestamp: new Date().toISOString()
      }
      this.state.warnings = [...this.state.warnings.slice(-19), warning]
      if (code === 'process_loopback_fallback') {
        this.state.scope = 'system'
      }
      if (code === 'mic_unavailable') {
        this.state.micActive = false
      }
      if (code === 'sys_unavailable') {
        this.state.sysActive = false
      }
      this.emitState()
    }

    const handleLevel = (lvl: {
      micRms: number
      micPeak: number
      sysRms: number
      sysPeak: number
      durationMs: number
      scope: 'app' | 'system'
    }): void => {
      if (this.active !== ctx) return
      this.state.micLevel = lvl.micRms
      this.state.sysLevel = lvl.sysRms
      this.state.micPeak = lvl.micPeak
      this.state.sysPeak = lvl.sysPeak
      this.state.durationMs = lvl.durationMs
      this.state.scope = lvl.scope
      this.emitState()

      const silenceResult = ctx.silenceWatch.feed(Date.now(), lvl.micPeak, lvl.sysPeak)
      if (silenceResult.shouldAutoStop) {
        void this.triggerSilenceAutoStop(ctx)
      }
    }

    try {
      if (this.platform === 'win32') {
        const winSession = await this.winBridge.startRecord(
          {
            micOutPath: request.micOutPath,
            sysOutPath: request.sysOutPath,
            targetPid: request.targetPid,
            micDeviceId: this.config.audio.micDeviceId,
            scope
          },
          {
            onLevel: (evt) => handleLevel(evt),
            onWarning: (evt) => handleWarning(evt.code, evt.message),
            onError: (evt) => handleWarning(evt.code, evt.message),
            onExit: ({ unexpected, code }) => {
              if (unexpected && this.active === ctx) {
                void this.handleUnexpectedStop(
                  ctx,
                  new Error(`Windows audio helper exited unexpectedly (code ${code ?? 'null'})`)
                )
              }
            }
          }
        )

        ctx.winSession = winSession
        this.state = {
          isRecording: true,
          meetingId: request.meetingId,
          appId: request.appId ?? null,
          appName: request.appName ?? null,
          scope: winSession.startedInfo.scope,
          durationMs: 0,
          micLevel: 0,
          sysLevel: 0,
          micPeak: 0,
          sysPeak: 0,
          micActive: winSession.startedInfo.micActive,
          sysActive: winSession.startedInfo.sysActive,
          startedAt,
          warnings: this.state.warnings
        }
      } else if (this.platform === 'linux') {
        let sinkInputId = request.targetSinkInputId
        if (
          sinkInputId === undefined &&
          scope !== 'system' &&
          typeof request.targetPid === 'number' &&
          request.targetPid > 0
        ) {
          const found = await this.linuxDetector.findActiveSinkInputForPid(request.targetPid)
          if (found !== null) {
            sinkInputId = found
          }
        }

        const linuxSession = await LinuxDualTrackSession.start(
          {
            micOutPath: request.micOutPath,
            sysOutPath: request.sysOutPath,
            micDeviceId: this.config.audio.micDeviceId,
            outputDeviceId: this.config.audio.outputDeviceId,
            scope,
            targetSinkInputId: sinkInputId
          },
          {
            onLevel: (evt) => handleLevel(evt),
            onWarning: (evt) => handleWarning(evt.code, evt.message),
            onUnexpectedStop: (err) => {
              if (this.active === ctx) {
                void this.handleUnexpectedStop(ctx, err)
              }
            }
          }
        )

        ctx.linuxSession = linuxSession
        this.state = {
          isRecording: true,
          meetingId: request.meetingId,
          appId: request.appId ?? null,
          appName: request.appName ?? null,
          scope: linuxSession.startedInfo.scope,
          durationMs: 0,
          micLevel: 0,
          sysLevel: 0,
          micPeak: 0,
          sysPeak: 0,
          micActive: linuxSession.startedInfo.micActive,
          sysActive: linuxSession.startedInfo.sysActive,
          startedAt,
          warnings: this.state.warnings
        }
      } else {
        throw new Error(`Unsupported recording platform: ${this.platform}`)
      }

      this.emitState()
      return this.getState()
    } catch (err) {
      this.releasePowerBlocker(ctx.powerBlockerId)
      if (this.active === ctx) {
        this.active = null
        this.state = createIdleRecordingState()
        this.emitState()
      }
      throw err
    }
  }

  public async stopRecording(
    reason: RecordingStopReason = 'manual'
  ): Promise<RecorderStopSummary | null> {
    if (this.stopInFlight) {
      return this.stopInFlight
    }
    const ctx = this.active
    if (!ctx) {
      return null
    }

    this.stopInFlight = (async () => {
      const warningsSnapshot = [...this.state.warnings]
      const fallbackScope = this.state.scope ?? 'system'
      let durationMs = this.state.durationMs
      let micBytes = 0
      let sysBytes = 0
      let finalScope: 'app' | 'system' = fallbackScope

      try {
        if (ctx.winSession) {
          const res = await ctx.winSession.stop()
          durationMs = res.durationMs
          micBytes = res.micBytes
          sysBytes = res.sysBytes
          finalScope = res.scope
        } else if (ctx.linuxSession) {
          const res = await ctx.linuxSession.stop()
          durationMs = res.durationMs
          micBytes = res.micBytes
          sysBytes = res.sysBytes
          finalScope = res.scope
        }
      } finally {
        this.releasePowerBlocker(ctx.powerBlockerId)
        if (this.active === ctx) {
          this.active = null
        }
        this.state = createIdleRecordingState()
        this.emitState()
      }

      const summary: RecorderStopSummary = {
        meetingId: ctx.request.meetingId,
        appId: ctx.request.appId ?? null,
        appName: ctx.request.appName ?? null,
        micOutPath: ctx.request.micOutPath,
        sysOutPath: ctx.request.sysOutPath,
        durationMs,
        micBytes,
        sysBytes,
        scope: finalScope,
        reason,
        startedAt: ctx.startedAt,
        endedAt: new Date().toISOString(),
        warnings: warningsSnapshot
      }

      return summary
    })()

    try {
      return await this.stopInFlight
    } finally {
      this.stopInFlight = null
    }
  }

  private async triggerSilenceAutoStop(ctx: ActiveSessionContext): Promise<void> {
    if (this.active !== ctx) return
    const summary = await this.stopRecording('silence_timeout')
    if (summary) {
      this.callbacks.onAutoStopped?.(summary)
    }
  }

  private async handleUnexpectedStop(ctx: ActiveSessionContext, err: Error): Promise<void> {
    if (this.active !== ctx) return
    const summary = await this.stopRecording('error')
    if (summary) {
      this.callbacks.onUnexpectedError?.(err, summary)
    }
  }

  private releasePowerBlocker(id: number | null): void {
    if (id === null || !this.powerSaveBlocker) return
    try {
      if (this.powerSaveBlocker.isStarted(id)) {
        this.powerSaveBlocker.stop(id)
      }
    } catch {
      // Ignore cleanup error during shutdown.
    }
  }

  private emitState(): void {
    this.callbacks.onStateChange?.(this.getState())
  }
}
