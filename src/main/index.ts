/**
 * Electron Main process entrypoint for Meeting Relay.
 *
 * Lifecycle orchestration:
 *  1. Registers privileged `meeting-audio://` scheme BEFORE `app.whenReady()`.
 *  2. Enforces single-instance lock (respecting `MEETING_RELAY_DISABLE_SINGLE_INSTANCE=1`
 *     for isolated Playwright/E2E runs).
 *  3. Bootstraps local-only Storage (`ConfigStore`, `SecretStore`, SQLite WAL+FTS5,
 *     `MeetingRepo`, `CorpusService`, `TemplateService`) and `PipelineManager`.
 *  4. Recovers any stale `recording` meetings left from a prior unexpected crash so
 *     crash-safe WAV files are immediately playable & transcribable.
 *  5. Registers `meeting-audio://` HTTP Range protocol, cross-platform meeting detector
 *     (`WinHelperBridge` / `LinuxAudioDetector`), `RecorderManager`, `TrayManager`,
 *     native OS Notifications, and all IPC channels.
 *  6. Minimizes to tray on close when configured; executes graceful shutdown on quit,
 *     stopping any active recording so WAV headers flush cleanly before exiting.
 */

import {
  app,
  BrowserWindow,
  ipcMain,
  nativeTheme,
  Notification,
  shell
} from 'electron'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, readlinkSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { t } from '@shared/i18n'
import { IPC_CHANNELS } from '@shared/ipc'
import type {
  AppConfig,
  AudioDecodeRequest,
  AudioDecodeResult,
  DetectedMeetingCandidate,
  MeetingRecord,
  NavigateEventPayload,
  RecordingMode,
  RecordingState,
  StartRecordingOptions
} from '@shared/types'
import {
  buildAudioFileName,
  ConfigStore,
  CorpusService,
  formatMeetingTitleWithDateTime,
  getDatabasePath,
  getMeetingsRoot,
  MeetingDatabase,
  MeetingRepo,
  SecretStore,
  TemplateService
} from './storage'
import {
  getAudioMimeType,
  PipelineManager,
  type AudioDecodeFallback
} from './pipeline'
import { FeishuService } from './integrations'
import {
  LinuxAudioDetector,
  MeetingDetectorEngine,
  type PlatformDetectorProvider,
  WinHelperBridge
} from './platform'
import {
  RecorderManager,
  type RecordingStopReason,
  type RecorderStopSummary
} from './audio'
import {
  registerMeetingAudioProtocol,
  registerMeetingAudioScheme
} from './protocol'
import { resolveTrayResourcePath, TrayManager } from './tray'
import {
  applyLaunchAtLogin,
  isAsrConfiguredForAutoTranscribe,
  registerIpcHandlers
} from './ipc-handlers'

// MUST be called synchronously before `app.whenReady()`
registerMeetingAudioScheme()

const disableSingleInstance = process.env.MEETING_RELAY_DISABLE_SINGLE_INSTANCE === '1'
const disableTray = process.env.MEETING_RELAY_DISABLE_TRAY === '1'
const disableDetector = process.env.MEETING_RELAY_DISABLE_DETECTOR === '1'
const disableNotifications = process.env.MEETING_RELAY_DISABLE_NOTIFICATIONS === '1'
const startHidden = process.argv.includes('--hidden')

let mainWindow: BrowserWindow | null = null
let isQuitting = false
let isRelaunchingForUpgrade = false
let hasShownUpgradeFocusNotice = false
let shutdownPromise: Promise<void> | null = null
let shutdownCompleted = false

// Core runtime services initialized once app is ready
let configStore: ConfigStore | null = null
let secretStore: SecretStore | null = null
let db: MeetingDatabase | null = null
let meetingRepo: MeetingRepo | null = null
let corpusService: CorpusService | null = null
let templateService: TemplateService | null = null
let pipelineManager: PipelineManager | null = null
let feishuService: FeishuService | null = null
let platformProvider: PlatformDetectorProvider | null = null
let detectorEngine: MeetingDetectorEngine | null = null
let recorderManager: RecorderManager | null = null
let trayManager: TrayManager | null = null

let activeNotification: Notification | null = null
let recordingStartInFlight = false
let stopFinalizePromise: Promise<MeetingRecord | null> | null = null
const finalizedRecordingIds = new Set<string>()

const RENDERER_AUDIO_DECODE_TIMEOUT_MS = 90_000
const RENDERER_AUDIO_DECODE_MAX_BYTES = 250 * 1024 * 1024

interface PendingAudioDecodeEntry {
  resolve: (wavBuffer: Buffer | null) => void
  cleanup: () => void
}

const pendingAudioDecodes = new Map<string, PendingAudioDecodeEntry>()

function handleRendererAudioDecodeResponse(
  _event: Electron.IpcMainEvent,
  result: AudioDecodeResult
): void {
  if (!result || typeof result.requestId !== 'string') {
    return
  }
  const pending = pendingAudioDecodes.get(result.requestId)
  if (!pending) {
    return
  }
  pending.cleanup()
  if (result.ok && result.wavData && result.wavData.byteLength > 44) {
    pending.resolve(
      Buffer.from(result.wavData.buffer, result.wavData.byteOffset, result.wavData.byteLength)
    )
    return
  }
  if (!result.ok && result.error) {
    console.error('[meeting-relay:pipeline]', 'Renderer Web Audio decode failed:', result.error)
  }
  pending.resolve(null)
}

function clearPendingAudioDecodes(): void {
  for (const pending of Array.from(pendingAudioDecodes.values())) {
    pending.cleanup()
    pending.resolve(null)
  }
  pendingAudioDecodes.clear()
}

/**
 * Decodes non-WAV audio files (MP3/M4A/FLAC/OGG/WebM/AAC) via Electron's built-in Chromium
 * Web Audio API in the renderer when `ffmpeg` is unavailable (e.g. fresh Windows installs).
 * Safe against hidden/destroyed windows, timeouts, and AbortSignal cancellation.
 */
function createRendererAudioDecodeFallback(): AudioDecodeFallback {
  return async (filePath: string, signal?: AbortSignal): Promise<Buffer | null> => {
    if (signal?.aborted) {
      return null
    }
    const win = mainWindow
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) {
      return null
    }

    let fileBuf: Buffer
    try {
      const stat = statSync(filePath)
      if (stat.size <= 0 || stat.size > RENDERER_AUDIO_DECODE_MAX_BYTES) {
        return null
      }
      fileBuf = readFileSync(filePath)
    } catch {
      return null
    }

    if (signal?.aborted || win.isDestroyed() || win.webContents.isDestroyed()) {
      return null
    }

    const requestId = randomUUID()
    const wc = win.webContents

    return new Promise<Buffer | null>((resolve) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | null = null

      const finish = (wavBuffer: Buffer | null): void => {
        if (settled) return
        settled = true
        cleanup()
        resolve(wavBuffer)
      }

      const onAbort = (): void => {
        finish(null)
      }

      const onWindowUnavailable = (): void => {
        finish(null)
      }

      const cleanup = (): void => {
        pendingAudioDecodes.delete(requestId)
        if (timer !== null) {
          clearTimeout(timer)
          timer = null
        }
        signal?.removeEventListener('abort', onAbort)
        if (!win.isDestroyed()) {
          win.removeListener('closed', onWindowUnavailable)
        }
        if (!wc.isDestroyed()) {
          wc.removeListener('destroyed', onWindowUnavailable)
          wc.removeListener('render-process-gone', onWindowUnavailable)
        }
      }

      pendingAudioDecodes.set(requestId, {
        resolve: (buf) => {
          if (settled) return
          settled = true
          resolve(buf)
        },
        cleanup
      })

      timer = setTimeout(() => {
        finish(null)
      }, RENDERER_AUDIO_DECODE_TIMEOUT_MS)

      signal?.addEventListener('abort', onAbort, { once: true })
      win.once('closed', onWindowUnavailable)
      wc.once('destroyed', onWindowUnavailable)
      wc.once('render-process-gone', onWindowUnavailable)

      const request: AudioDecodeRequest = {
        requestId,
        audioData: new Uint8Array(fileBuf.buffer, fileBuf.byteOffset, fileBuf.byteLength),
        fileName: basename(filePath),
        mimeType: getAudioMimeType(filePath),
        targetSampleRate: 16000
      }

      try {
        wc.send(IPC_CHANNELS.EVENT_DECODE_AUDIO_REQUEST, request)
      } catch (err) {
        console.error(
          '[meeting-relay:pipeline]',
          'Failed to dispatch renderer Web Audio decode request:',
          err instanceof Error ? err.message : String(err)
        )
        finish(null)
      }
    })
  }
}

function sendToRenderer(channel: string, payload: unknown): void {
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send(channel, payload)
  }
}

function showAndFocusMainWindow(navigate?: NavigateEventPayload): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    if (configStore) {
      mainWindow = createMainWindow(configStore.get())
    }
  }
  if (!mainWindow) return

  if (mainWindow.isMinimized()) {
    mainWindow.restore()
  }
  if (!mainWindow.isVisible()) {
    mainWindow.show()
  }
  mainWindow.focus()

  if (navigate) {
    sendToRenderer(IPC_CHANNELS.EVENT_NAVIGATE, navigate)
  }
}

function showOsNotification(options: {
  title: string
  body: string
  onClick?: () => void
}): void {
  if (disableNotifications) return
  try {
    if (!Notification.isSupported()) return
    const iconPath = resolveTrayResourcePath('icon.png')
    const notification = new Notification({
      title: options.title,
      body: options.body,
      icon: existsSync(iconPath) ? iconPath : undefined,
      silent: false
    })
    activeNotification = notification
    if (options.onClick) {
      notification.on('click', () => {
        options.onClick?.()
      })
    }
    notification.on('close', () => {
      if (activeNotification === notification) {
        activeNotification = null
      }
    })
    notification.show()
  } catch {
    // Never crash on desktop notification daemon issues.
  }
}

/**
 * On Linux, detects whether the running binary/package was replaced on disk while the old
 * process stayed alive in the system tray (e.g. after `apt install` / `dpkg -i`).
 * Strictly Linux-only so Windows is completely unaffected.
 */
function isRunningBinaryUpgraded(): boolean {
  if (process.platform !== 'linux') {
    return false
  }
  try {
    const exeTarget = readlinkSync('/proc/self/exe')
    if (exeTarget.endsWith(' (deleted)')) {
      return true
    }
  } catch {
    // Ignore /proc/self/exe read failures
  }
  try {
    const pkgPath = join(app.getAppPath(), 'package.json')
    if (existsSync(pkgPath)) {
      const raw = readFileSync(pkgPath, 'utf8')
      const parsed = JSON.parse(raw) as { version?: unknown }
      const diskVersion = typeof parsed.version === 'string' ? parsed.version.trim() : ''
      const runningVersion = app.getVersion().trim()
      if (diskVersion && runningVersion && diskVersion !== runningVersion) {
        return true
      }
    }
  } catch {
    // Ignore package.json read/parse failures
  }
  return false
}

/**
 * Handles a stale Linux tray process after an on-disk upgrade:
 * - If idle (no recording and no active pipeline job), cleanly relaunches the new binary.
 * - If busy, focuses the window and notifies the user to quit from tray after current work finishes.
 * Returns `true` if handled (either relaunching or already focused with notice).
 */
function handleUpgradedBinaryIfNeeded(trigger: 'second-instance' | 'tray-open'): boolean {
  if (isRelaunchingForUpgrade) {
    return true
  }
  if (!isRunningBinaryUpgraded()) {
    return false
  }

  const isBusy =
    Boolean(recorderManager?.isRecording()) ||
    recordingStartInFlight ||
    stopFinalizePromise !== null ||
    Boolean(pipelineManager?.hasAnyActiveJob())

  if (isBusy) {
    console.info(
      '[meeting-relay:upgrade]',
      `Detected upgraded binary on ${trigger}, but recording/pipeline is active; deferring restart.`
    )
    showAndFocusMainWindow()
    showOsNotification({
      title: 'Meeting Relay',
      body: '新版本已安装，当前任务结束后请彻底退出托盘并重启以生效 / New version installed; quit from tray and relaunch after current task finishes.',
      onClick: () => showAndFocusMainWindow()
    })
    return true
  }

  const appImagePath = process.env.APPIMAGE?.trim()
  const cleanExecPath =
    appImagePath && existsSync(appImagePath)
      ? appImagePath
      : process.execPath.replace(/ \(deleted\)$/, '')
  if (!cleanExecPath || !existsSync(cleanExecPath)) {
    console.warn(
      '[meeting-relay:upgrade]',
      `Detected upgraded binary on ${trigger}, but target executable does not exist: ${cleanExecPath}`
    )
    return false
  }

  isRelaunchingForUpgrade = true
  isQuitting = true
  console.info(
    '[meeting-relay:upgrade]',
    `Detected upgraded binary on ${trigger} while idle (running v${app.getVersion()}); relaunching ${cleanExecPath}.`
  )

  const relaunchArgs = process.argv.slice(1).filter((arg) => arg !== '--hidden')
  void shutdownGracefully().finally(() => {
    shutdownCompleted = true
    try {
      app.releaseSingleInstanceLock()
    } catch {
      // Ignore single-instance lock release failure
    }
    app.relaunch({
      execPath: cleanExecPath,
      args: relaunchArgs
    })
    app.exit(0)
  })
  return true
}

function formatDefaultMeetingTitle(
  appName: string,
  startedAt: Date,
  locale: AppConfig['locale']
): string {
  const topic = locale === 'en-US' ? `${appName} Meeting` : `${appName}会议`
  return formatMeetingTitleWithDateTime(startedAt, topic)
}

function resolveWindowBackgroundColor(theme: AppConfig['theme']): string {
  const isDark =
    theme === 'dark' || (theme === 'system' && nativeTheme.shouldUseDarkColors)
  return isDark ? '#0B0E15' : '#F5F7FB'
}

function createMainWindow(config: AppConfig): BrowserWindow {
  const iconPath = resolveTrayResourcePath('icon.png')
  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 960,
    minHeight: 640,
    title: 'Meeting Relay',
    icon: existsSync(iconPath) ? iconPath : undefined,
    backgroundColor: resolveWindowBackgroundColor(config.theme),
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })

  win.once('ready-to-show', () => {
    if (!startHidden) {
      win.show()
    }
  })

  win.on('close', (event) => {
    const currentCfg = configStore?.get()
    if (!isQuitting && trayManager?.isActive() && currentCfg?.minimizeToTray) {
      event.preventDefault()
      win.hide()
    }
  })

  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null
    }
  })

  if (process.platform === 'linux') {
    win.on('focus', () => {
      if (hasShownUpgradeFocusNotice || isRelaunchingForUpgrade) {
        return
      }
      if (!isRunningBinaryUpgraded()) {
        return
      }
      hasShownUpgradeFocusNotice = true
      const isEn = configStore?.get().locale === 'en-US'
      console.info(
        '[meeting-relay:upgrade]',
        `Detected upgraded binary on window focus (running v${app.getVersion()}); showing restart reminder.`
      )
      showOsNotification({
        title: 'Meeting Relay',
        body: isEn
          ? 'A newer version of Meeting Relay was installed on disk. Please restart from the tray when idle to apply the update.'
          : '检测到磁盘已安装新版本 Meeting Relay，请在空闲时从托盘退出并重启以生效。',
        onClick: () => {
          if (!handleUpgradedBinaryIfNeeded('tray-open')) {
            showAndFocusMainWindow()
          }
        }
      })
    })
  }

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://') || url.startsWith('http://')) {
      void shell.openExternal(url)
    }
    return { action: 'deny' }
  })

  if (process.env.ELECTRON_RENDERER_URL) {
    void win.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'))
  }

  return win
}

async function startMeetingRecording(
  options?: StartRecordingOptions,
  autoStopEligible = false
): Promise<RecordingState> {
  if (!configStore || !meetingRepo || !recorderManager) {
    throw new Error('Meeting Relay services are not initialized yet.')
  }
  if (recorderManager.isRecording() || recordingStartInFlight) {
    return recorderManager.getState()
  }

  recordingStartInFlight = true
  let createdMeetingId: string | null = null

  try {
    const cfg = configStore.get()
    const appId = options?.appId?.trim() || 'manual'
    const appName =
      options?.appName?.trim() ||
      (cfg.locale === 'en-US' ? 'Manual Recording' : '手动录制')

    const now = new Date()
    const startedAt = now.toISOString()
    const title =
      options?.title?.trim() || formatDefaultMeetingTitle(appName, now, cfg.locale)

    const meeting = meetingRepo.createMeeting({
      title,
      appId,
      appName,
      status: 'recording',
      startedAt,
      slugHint: title
    })
    createdMeetingId = meeting.id

    const detectedTarget =
      appId !== 'manual' ? detectorEngine?.getTargetForApp(appId) : undefined
    const targetPid = options?.targetPid ?? detectedTarget?.pid
    const targetSinkInputId = detectedTarget?.sinkInputId

    const state = await recorderManager.startRecording({
      meetingId: meeting.id,
      meetingDir: meeting.dirPath,
      micOutPath: join(meeting.dirPath, buildAudioFileName(meeting.title, 'mic', '.wav')),
      sysOutPath: join(meeting.dirPath, buildAudioFileName(meeting.title, 'system', '.wav')),
      appId,
      appName,
      targetPid,
      targetSinkInputId,
      scope: options?.scope ?? cfg.audio.scope,
      autoStopEligible
    })

    detectorEngine?.setRecordingState(true, {
      appId: autoStopEligible ? appId : null,
      appName,
      autoStopEligible
    })

    trayManager?.updateFromRecordingState(state)
    sendToRenderer(IPC_CHANNELS.EVENT_MEETING_UPDATED, meeting)
    sendToRenderer(IPC_CHANNELS.EVENT_RECORDING_STATE, state)

    return state
  } catch (err) {
    if (createdMeetingId) {
      try {
        meetingRepo.delete(createdMeetingId)
      } catch {
        // Ignore rollback cleanup failure.
      }
    }
    throw err
  } finally {
    recordingStartInFlight = false
  }
}

function finalizeRecordingSummary(summary: RecorderStopSummary): MeetingRecord | null {
  if (!configStore || !secretStore || !meetingRepo || !pipelineManager) {
    return null
  }

  detectorEngine?.setRecordingState(false)

  // Guarantee idempotent single finalization per recording session
  if (finalizedRecordingIds.has(summary.meetingId)) {
    return meetingRepo.getRecord(summary.meetingId)
  }
  finalizedRecordingIds.add(summary.meetingId)

  const existing = meetingRepo.getRecord(summary.meetingId)
  if (!existing) {
    return null
  }

  const refreshed = meetingRepo.refreshAudioMetadata(summary.meetingId)
  const finalDurationSec = Math.max(
    refreshed.durationSec,
    Number((summary.durationMs / 1000).toFixed(3))
  )

  const finalized = meetingRepo.updateState(summary.meetingId, {
    status: 'recorded',
    endedAt: summary.endedAt,
    durationSec: finalDurationSec,
    hasMicAudio: refreshed.hasMicAudio || summary.micBytes > 0,
    hasSystemAudio: refreshed.hasSystemAudio || summary.sysBytes > 0,
    errorMessage: null
  })

  sendToRenderer(IPC_CHANNELS.EVENT_MEETING_UPDATED, finalized)
  if (recorderManager) {
    trayManager?.updateFromRecordingState(recorderManager.getState())
  }

  // Trigger auto-transcription if configured (skip during application shutdown)
  if (summary.reason !== 'shutdown') {
    const cfg = configStore.get()
    const hasAudio = finalized.hasMicAudio || finalized.hasSystemAudio
    if (
      hasAudio &&
      cfg.asr.autoTranscribe &&
      finalized.durationSec >= cfg.audio.minAutoTranscribeSec &&
      isAsrConfiguredForAutoTranscribe(cfg, secretStore)
    ) {
      void pipelineManager.transcribe({ meetingId: finalized.id }).catch((err) => {
        console.error(
          '[meeting-relay:pipeline]',
          `Auto-transcribe failed after recording (${finalized.id}):`,
          err instanceof Error ? err.message : String(err)
        )
      })
    }
  }

  return finalized
}

async function stopMeetingRecording(
  reason: RecordingStopReason = 'manual'
): Promise<MeetingRecord | null> {
  if (!recorderManager) {
    return null
  }
  if (stopFinalizePromise) {
    return stopFinalizePromise
  }

  stopFinalizePromise = (async () => {
    const summary = await recorderManager.stopRecording(reason)
    if (!summary) {
      return null
    }
    return finalizeRecordingSummary(summary)
  })()

  try {
    return await stopFinalizePromise
  } finally {
    stopFinalizePromise = null
  }
}

async function abortRecordingForDeletion(): Promise<void> {
  if (!recorderManager) {
    return
  }
  const activeId = recorderManager.getActiveMeetingId()
  if (activeId) {
    // Mark finalized BEFORE stopping so concurrent auto-stop / unexpected-stop callbacks
    // never finalize or trigger background autoTranscribe on a meeting being deleted.
    finalizedRecordingIds.add(activeId)
  }
  await recorderManager.stopRecording('manual')
  detectorEngine?.setRecordingState(false)
  trayManager?.updateFromRecordingState(recorderManager.getState())
}

function recoverStaleMeetingsOnStartup(repo: MeetingRepo): void {
  try {
    const meetings = repo.list({ limit: 500, offset: 0 })
    for (const meeting of meetings) {
      if (meeting.status === 'recording') {
        const refreshed = repo.refreshAudioMetadata(meeting.id)
        repo.updateState(meeting.id, {
          status: 'recorded',
          endedAt: refreshed.endedAt ?? refreshed.updatedAt,
          errorMessage: null
        })
      } else if (meeting.status === 'transcribing' || meeting.status === 'summarizing') {
        const nextStatus = meeting.hasSummary
          ? 'completed'
          : meeting.hasTranscript
            ? 'transcribed'
            : 'recorded'
        repo.updateState(meeting.id, {
          status: nextStatus,
          errorMessage: null
        })
      }
    }
  } catch {
    // Non-fatal startup recovery.
  }
}

function handleMeetingCandidateAutoStart(candidate: DetectedMeetingCandidate): void {
  if (!configStore || !recorderManager) return
  if (recorderManager.isRecording()) return

  const cfg = configStore.get()
  void startMeetingRecording(
    {
      appId: candidate.appId,
      appName: candidate.appName,
      targetPid: candidate.pid > 0 ? candidate.pid : undefined,
      scope: cfg.audio.scope
    },
    true
  )
    .then(() => {
      if (cfg.showAskNotification) {
        showOsNotification({
          title: 'Meeting Relay',
          body:
            cfg.locale === 'en-US'
              ? `Auto-recording started for ${candidate.appName}.`
              : `已自动开始双轨录制：${candidate.appName}`,
          onClick: () => showAndFocusMainWindow({ view: 'meetings' })
        })
      }
    })
    .catch(() => {
      detectorEngine?.setRecordingState(false)
    })
}

function handleMeetingCandidatePrompt(candidate: DetectedMeetingCandidate): void {
  sendToRenderer(IPC_CHANNELS.EVENT_MEETING_PROMPT, candidate)

  const cfg = configStore?.get()
  if (cfg?.showAskNotification) {
    showOsNotification({
      title: t(cfg.locale, 'banner.detectedTitle'),
      body: t(cfg.locale, 'banner.detectedSubtitle', { appName: candidate.appName }),
      onClick: () => {
        showAndFocusMainWindow({ view: 'meetings' })
      }
    })
  }
}

function applyConfigUpdateAcrossServices(nextConfig: AppConfig): void {
  detectorEngine?.updateConfig(nextConfig)
  recorderManager?.updateConfig(nextConfig)
  trayManager?.updateModeAndLocale(nextConfig.recordingMode, nextConfig.locale)
}

function initializeApp(): void {
  app.setAppUserModelId('com.meetingrelay.app')

  // 1. Storage & Pipeline Core — pin a single runtimeDataRoot for this session
  //    so updating `config.storageRoot` takes effect cleanly on next restart without split-brain.
  configStore = new ConfigStore()
  const initialConfig = configStore.get()
  const runtimeDataRoot = configStore.getDataRoot()

  secretStore = new SecretStore({ dataRoot: runtimeDataRoot })
  db = new MeetingDatabase(getDatabasePath(runtimeDataRoot))
  meetingRepo = new MeetingRepo(db, runtimeDataRoot)
  corpusService = new CorpusService(db)
  templateService = new TemplateService(db)
  ipcMain.removeListener(IPC_CHANNELS.AUDIO_DECODE_RESPONSE, handleRendererAudioDecodeResponse)
  ipcMain.on(IPC_CHANNELS.AUDIO_DECODE_RESPONSE, handleRendererAudioDecodeResponse)

  pipelineManager = new PipelineManager({
    configStore,
    secretStore,
    meetingRepo,
    corpusService,
    templateService,
    db,
    decodeFallback: createRendererAudioDecodeFallback()
  })
  feishuService = new FeishuService({
    configStore,
    secretStore,
    meetingRepo
  })

  // Recover any interrupted recordings/jobs from a previous unexpected exit
  recoverStaleMeetingsOnStartup(meetingRepo)

  // Startup audio retention policy cleanup
  if (initialConfig.audio.retentionMode === 'auto-delete' && initialConfig.audio.retentionDays > 0) {
    try {
      meetingRepo.runAudioRetention(initialConfig.audio.retentionDays)
    } catch {
      // Non-fatal startup maintenance.
    }
  }

  // Forward pipeline push events to renderer
  pipelineManager.onProgress((event) => {
    sendToRenderer(IPC_CHANNELS.EVENT_PIPELINE_PROGRESS, event)
  })
  pipelineManager.onSummaryStream((chunk) => {
    sendToRenderer(IPC_CHANNELS.EVENT_SUMMARY_STREAM, chunk)
  })
  pipelineManager.onMeetingUpdated((meeting) => {
    sendToRenderer(IPC_CHANNELS.EVENT_MEETING_UPDATED, meeting)
  })

  // 2. Register `meeting-audio://` protocol handler with full Range 206 seeking (pinned to runtimeDataRoot)
  const runtimeMeetingsRoot = getMeetingsRoot(runtimeDataRoot)
  registerMeetingAudioProtocol(() => runtimeMeetingsRoot)

  // 3. Cross-platform Detection & Audio Capture
  const winBridge = new WinHelperBridge()
  const linuxDetector = new LinuxAudioDetector()
  platformProvider =
    process.platform === 'win32'
      ? winBridge
      : process.platform === 'linux'
        ? linuxDetector
        : null

  recorderManager = new RecorderManager({
    config: initialConfig,
    winBridge,
    linuxDetector,
    callbacks: {
      onStateChange: (state) => {
        trayManager?.updateFromRecordingState(state)
        sendToRenderer(IPC_CHANNELS.EVENT_RECORDING_STATE, state)
      },
      onAutoStopped: (summary) => {
        if (finalizedRecordingIds.has(summary.meetingId)) {
          return
        }
        const finalized = finalizeRecordingSummary(summary)
        const cfg = configStore?.get()
        if (cfg) {
          showOsNotification({
            title: 'Meeting Relay',
            body:
              cfg.locale === 'en-US'
                ? `Recording stopped automatically after ${cfg.detection.silenceAutoStopMinutes} min of continuous silence.`
                : `连续静音 ${cfg.detection.silenceAutoStopMinutes} 分钟，已自动停止并保存录音。`,
            onClick: () =>
              showAndFocusMainWindow({
                view: 'meetings',
                meetingId: finalized?.id
              })
          })
        }
      },
      onUnexpectedError: (err, summary) => {
        if (finalizedRecordingIds.has(summary.meetingId)) {
          return
        }
        finalizeRecordingSummary(summary)
        const cfg = configStore?.get()
        if (cfg) {
          showOsNotification({
            title: 'Meeting Relay',
            body:
              cfg.locale === 'en-US'
                ? `Recording interrupted (${err.message}). Partial audio was saved.`
                : `录制意外中断（${err.message}），已尽可能保留本地录音文件。`,
            onClick: () => showAndFocusMainWindow({ view: 'meetings', meetingId: summary.meetingId })
          })
        }
      }
    }
  })

  if (platformProvider) {
    detectorEngine = new MeetingDetectorEngine({
      provider: platformProvider,
      config: initialConfig,
      callbacks: {
        onStatusChange: (status) => {
          sendToRenderer(IPC_CHANNELS.EVENT_DETECTOR_STATUS, status)
        },
        onPrompt: (candidate) => {
          handleMeetingCandidatePrompt(candidate)
        },
        onAutoStart: (candidate) => {
          handleMeetingCandidateAutoStart(candidate)
        },
        onPromptAccepted: (candidate) => {
          handleMeetingCandidateAutoStart(candidate)
        },
        onAutoStop: () => {
          void stopMeetingRecording('meeting_ended').catch(() => {
            // Best-effort auto-stop.
          })
        },
        onIgnoreApp: (appId) => {
          if (!configStore) return
          const current = configStore.get()
          const next = configStore.update({
            detection: {
              appRules: {
                ...current.detection.appRules,
                [appId]: {
                  appId,
                  enabled: true,
                  action: 'ignore'
                }
              }
            }
          })
          applyConfigUpdateAcrossServices(next)
        }
      }
    })
  }

  // 4. Register all IPC handlers BEFORE creating BrowserWindow
  registerIpcHandlers({
    runtimeDataRoot,
    configStore,
    secretStore,
    meetingRepo,
    corpusService,
    templateService,
    pipelineManager,
    feishuService,
    platformProvider,
    detectorEngine,
    recorderManager,
    getMainWindow: () => mainWindow,
    onConfigChanged: (nextConfig) => {
      applyConfigUpdateAcrossServices(nextConfig)
    },
    startRecording: (options) => startMeetingRecording(options, false),
    stopRecording: () => stopMeetingRecording('manual'),
    abortRecordingForDeletion,
    broadcastMeetingUpdated: (meeting) => {
      sendToRenderer(IPC_CHANNELS.EVENT_MEETING_UPDATED, meeting)
    },
    broadcastMeetingDeleted: (meetingId) => {
      sendToRenderer(IPC_CHANNELS.EVENT_MEETING_DELETED, { meetingId })
    }
  })

  // 5. System Tray
  if (!disableTray) {
    trayManager = new TrayManager(
      {
        isRecording: false,
        appName: null,
        durationMs: 0,
        recordingMode: initialConfig.recordingMode,
        locale: initialConfig.locale
      },
      {
        onOpenWindow: () => {
          if (handleUpgradedBinaryIfNeeded('tray-open')) {
            return
          }
          showAndFocusMainWindow()
        },
        onStartRecording: () => {
          void startMeetingRecording(undefined, false).catch(() => {
            showAndFocusMainWindow({ view: 'meetings' })
          })
        },
        onStopRecording: () => {
          void stopMeetingRecording('manual').catch(() => {
            // Ignore tray stop errors.
          })
        },
        onChangeMode: (mode: RecordingMode) => {
          if (!configStore) return
          const next = configStore.update({ recordingMode: mode })
          applyConfigUpdateAcrossServices(next)
        },
        onQuit: () => {
          isQuitting = true
          app.quit()
        }
      }
    )
    trayManager.init()
  }

  // 6. Main Window
  mainWindow = createMainWindow(initialConfig)

  // 7. Start meeting auto-detector polling/watch loop
  if (!disableDetector) {
    detectorEngine?.start()
  }

  // Ensure launchAtLogin state matches config if packaged
  if (initialConfig.launchAtLogin) {
    applyLaunchAtLogin(true)
  }
}

async function shutdownGracefully(): Promise<void> {
  if (shutdownPromise) {
    return shutdownPromise
  }

  shutdownPromise = (async () => {
    // 1. Stop active recording FIRST so WAV RIFF/data headers flush cleanly via fsync
    try {
      await stopMeetingRecording('shutdown')
    } catch {
      // Best-effort recording finalization.
    }

    // 2. Cancel running ASR / AI pipeline jobs and pending renderer audio decodes
    try {
      clearPendingAudioDecodes()
      ipcMain.removeListener(IPC_CHANNELS.AUDIO_DECODE_RESPONSE, handleRendererAudioDecodeResponse)
      pipelineManager?.cancelAll()
    } catch {
      // Ignore.
    }

    // 3. Stop detector helper/polling loop
    try {
      await detectorEngine?.stop()
    } catch {
      // Ignore.
    }

    // 4. Tear down Tray
    try {
      trayManager?.destroy()
      trayManager = null
    } catch {
      // Ignore.
    }

    // 5. Close SQLite WAL cleanly
    try {
      db?.close()
      db = null
    } catch {
      // Ignore.
    }
  })()

  return shutdownPromise
}

// Single-instance lock
const hasInstanceLock = disableSingleInstance ? true : app.requestSingleInstanceLock()

if (!hasInstanceLock) {
  app.quit()
} else {
  if (!disableSingleInstance) {
    app.on('second-instance', () => {
      if (handleUpgradedBinaryIfNeeded('second-instance')) {
        return
      }
      showAndFocusMainWindow()
    })
  }

  app.whenReady().then(() => {
    initializeApp()

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        if (configStore) {
          mainWindow = createMainWindow(configStore.get())
        }
      } else {
        showAndFocusMainWindow()
      }
    })
  })

  app.on('window-all-closed', () => {
    const cfg = configStore?.get()
    if (!isQuitting && trayManager?.isActive() && cfg?.minimizeToTray) {
      return
    }
    if (process.platform !== 'darwin') {
      app.quit()
    }
  })

  app.on('before-quit', (event) => {
    isQuitting = true
    if (shutdownCompleted) {
      return
    }
    event.preventDefault()
    void shutdownGracefully().finally(() => {
      shutdownCompleted = true
      app.quit()
    })
  })
}
