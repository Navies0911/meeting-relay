/**
 * Internal cross-platform audio session, window, and detection snapshot types.
 */

import type { AudioDeviceList, AudioScope } from '@shared/types'

export interface ProcessAncestor {
  pid: number
  name: string
  exePath?: string
  cmdline?: string
}

export interface NormalizedAudioSession {
  pid: number
  processName: string
  exePath?: string
  cmdline?: string
  ancestors: ProcessAncestor[]
  /** PulseAudio / PipeWire sink-input index for per-app recording via `parec --monitor-stream=<id>`. */
  sinkInputId?: number
  /** PulseAudio / PipeWire source-output index, if available. */
  sourceOutputId?: number
  /** Optional audio stream application/media label from OS audio backend. */
  appNameHint?: string
}

export interface NormalizedWindow {
  pid: number
  processName: string
  className?: string
  title: string
}

export interface DetectionSnapshot {
  timestampMs: number
  platform: 'win32' | 'linux' | 'darwin'
  osBuild?: number
  captureSessions: NormalizedAudioSession[]
  renderSessions: NormalizedAudioSession[]
  windows: NormalizedWindow[]
}

export interface WinHelperRecordStartedEvent {
  type: 'started'
  scope: 'app' | 'system'
  osBuild: number
  micActive: boolean
  sysActive: boolean
}

export interface WinHelperRecordLevelEvent {
  type: 'level'
  micRms: number
  micPeak: number
  sysRms: number
  sysPeak: number
  durationMs: number
  scope: 'app' | 'system'
}

export interface WinHelperRecordWarningEvent {
  type: 'warning'
  code: string
  message: string
}

export interface WinHelperRecordErrorEvent {
  type: 'error'
  code: string
  message: string
}

export interface WinHelperRecordStoppedEvent {
  type: 'stopped'
  durationMs: number
  micBytes: number
  sysBytes: number
}

export type WinHelperRecordEvent =
  | WinHelperRecordStartedEvent
  | WinHelperRecordLevelEvent
  | WinHelperRecordWarningEvent
  | WinHelperRecordErrorEvent
  | WinHelperRecordStoppedEvent

export interface PlatformDetectorProvider {
  readonly platform: 'win32' | 'linux' | 'darwin'
  isAvailable(): boolean
  listDevices(): Promise<AudioDeviceList>
  detectSnapshot(): Promise<DetectionSnapshot>
}

export interface WinRecordStartOptions {
  micOutPath: string
  sysOutPath: string
  targetPid?: number
  micDeviceId?: string
  scope?: AudioScope
}
