/**
 * System Tray manager (`TrayManager`) for Windows and Ubuntu Linux.
 *
 * - Loads `tray-idle.png` / `tray-recording.png` from packaged resources or dev `resources/`.
 * - Dynamically switches tray icon, tooltip, and context menu on recording/mode/locale updates.
 * - Provides Status header, Start/Stop Recording, Recording Mode submenu (Auto / Ask / Manual),
 *   Open Meeting Relay, and Quit actions.
 */

import {
  app,
  Menu,
  nativeImage,
  Tray,
  type MenuItemConstructorOptions,
  type NativeImage
} from 'electron'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { getRecordingModeLabel, t } from '@shared/i18n'
import type { LocaleCode, RecordingMode, RecordingState } from '@shared/types'

export interface TrayManagerCallbacks {
  onOpenWindow: () => void
  onStartRecording: () => void
  onStopRecording: () => void
  onChangeMode: (mode: RecordingMode) => void
  onQuit: () => void
}

export interface TrayStateSnapshot {
  isRecording: boolean
  appName: string | null
  durationMs: number
  recordingMode: RecordingMode
  locale: LocaleCode
}

export function resolveTrayResourcePath(fileName: string): string {
  const candidates: string[] = []
  if (app.isPackaged) {
    candidates.push(join(process.resourcesPath, 'resources', fileName))
    candidates.push(join(process.resourcesPath, fileName))
  }
  candidates.push(join(app.getAppPath(), 'resources', fileName))
  candidates.push(join(__dirname, '..', '..', 'resources', fileName))
  candidates.push(join(__dirname, '..', '..', '..', 'resources', fileName))
  candidates.push(join(process.cwd(), 'resources', fileName))

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate
    }
  }
  return candidates[0]
}

function formatClockDuration(durationMs: number): string {
  const totalSec = Math.max(0, Math.floor(durationMs / 1000))
  const hours = Math.floor(totalSec / 3600)
  const minutes = Math.floor((totalSec % 3600) / 60)
  const seconds = totalSec % 60
  const mm = String(minutes).padStart(2, '0')
  const ss = String(seconds).padStart(2, '0')
  if (hours > 0) {
    return `${hours}:${mm}:${ss}`
  }
  return `${mm}:${ss}`
}

function loadTrayIcon(fileName: string): NativeImage {
  const iconPath = resolveTrayResourcePath(fileName)
  const img = nativeImage.createFromPath(iconPath)
  if (img.isEmpty()) {
    return img
  }
  // Keep crisp icon dimensions for Windows taskbar (16/32px) and Ubuntu AppIndicator (22px)
  if (process.platform === 'linux') {
    return img.resize({ width: 22, height: 22 })
  }
  return img
}

export class TrayManager {
  private readonly callbacks: TrayManagerCallbacks
  private tray: Tray | null = null
  private idleIcon: NativeImage | null = null
  private recordingIcon: NativeImage | null = null

  private state: TrayStateSnapshot
  private lastMenuSignature = ''
  private lastTooltip = ''
  private lastIconRecording: boolean | null = null

  public constructor(initial: TrayStateSnapshot, callbacks: TrayManagerCallbacks) {
    this.state = { ...initial }
    this.callbacks = callbacks
  }

  public init(): void {
    if (this.tray) return

    this.idleIcon = loadTrayIcon('tray-idle.png')
    this.recordingIcon = loadTrayIcon('tray-recording.png')

    const initialIcon = this.state.isRecording
      ? this.recordingIcon
      : this.idleIcon

    try {
      this.tray = new Tray(initialIcon)
    } catch {
      // Gracefully skip if desktop environment has no tray support (e.g. headless CI)
      this.tray = null
      return
    }

    this.tray.on('click', () => {
      this.callbacks.onOpenWindow()
    })
    this.tray.on('double-click', () => {
      this.callbacks.onOpenWindow()
    })

    this.syncTrayVisuals(true)
  }

  public updateFromRecordingState(recording: RecordingState): void {
    this.state.isRecording = recording.isRecording
    this.state.appName = recording.appName
    this.state.durationMs = recording.durationMs
    this.syncTrayVisuals(false)
  }

  public updateModeAndLocale(recordingMode: RecordingMode, locale: LocaleCode): void {
    const changed = this.state.recordingMode !== recordingMode || this.state.locale !== locale
    this.state.recordingMode = recordingMode
    this.state.locale = locale
    if (changed) {
      this.syncTrayVisuals(true)
    }
  }

  public isActive(): boolean {
    return this.tray !== null
  }

  public destroy(): void {
    if (this.tray) {
      this.tray.destroy()
      this.tray = null
    }
  }

  private syncTrayVisuals(forceMenuRebuild: boolean): void {
    if (!this.tray) return

    const { isRecording, appName, durationMs, recordingMode, locale } = this.state
    const clock = formatClockDuration(durationMs)
    const modeLabel = getRecordingModeLabel(locale, recordingMode)

    // 1. Update icon only when idle <-> recording state changes
    if (this.lastIconRecording !== isRecording) {
      const icon = isRecording ? this.recordingIcon : this.idleIcon
      if (icon && !icon.isEmpty()) {
        this.tray.setImage(icon)
      }
      this.lastIconRecording = isRecording
    }

    // 2. Update tooltip
    const tooltip = isRecording
      ? locale === 'en-US'
        ? `Meeting Relay — Recording${appName ? ` (${appName})` : ''} ${clock}`
        : `Meeting Relay — 正在录制${appName ? `（${appName}）` : ''} ${clock}`
      : `Meeting Relay — ${modeLabel}`

    if (tooltip !== this.lastTooltip) {
      this.tray.setToolTip(tooltip)
      this.lastTooltip = tooltip
    }

    // 3. Rebuild context menu only when state/mode/locale or recording minute changes
    //    (prevents flicker on every 150ms audio telemetry tick)
    const durationBucket = isRecording ? Math.floor(durationMs / 5000) : 0
    const menuSignature = `${isRecording}|${appName ?? ''}|${durationBucket}|${recordingMode}|${locale}`
    if (!forceMenuRebuild && menuSignature === this.lastMenuSignature) {
      return
    }
    this.lastMenuSignature = menuSignature

    const statusHeaderLabel = isRecording
      ? locale === 'en-US'
        ? `● Recording${appName ? ` · ${appName}` : ''} (${clock})`
        : `● 正在录制${appName ? ` · ${appName}` : ''} (${clock})`
      : locale === 'en-US'
        ? `○ Idle · ${modeLabel}`
        : `○ 待机中 · ${modeLabel}`

    const template: MenuItemConstructorOptions[] = [
      {
        label: statusHeaderLabel,
        enabled: false
      },
      { type: 'separator' },
      isRecording
        ? {
            label: t(locale, 'tray.stopRecording'),
            click: () => this.callbacks.onStopRecording()
          }
        : {
            label: t(locale, 'tray.startManual'),
            click: () => this.callbacks.onStartRecording()
          },
      {
        label: `${t(locale, 'tray.modePrefix')} (${modeLabel})`,
        submenu: (['auto', 'ask', 'manual'] as const).map((mode) => ({
          label: getRecordingModeLabel(locale, mode),
          type: 'radio' as const,
          checked: recordingMode === mode,
          click: () => this.callbacks.onChangeMode(mode)
        }))
      },
      { type: 'separator' },
      {
        label: t(locale, 'tray.open'),
        click: () => this.callbacks.onOpenWindow()
      },
      {
        label: t(locale, 'tray.quit'),
        click: () => this.callbacks.onQuit()
      }
    ]

    this.tray.setContextMenu(Menu.buildFromTemplate(template))
  }
}
