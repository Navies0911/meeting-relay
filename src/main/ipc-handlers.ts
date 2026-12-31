/**
 * Central Electron IPC handler registration for Meeting Relay.
 *
 * Wires all 38 invoke channels defined in `src/shared/ipc.ts` to the local storage,
 * corpus, template, ASR/AI pipeline, cross-platform meeting detector, audio recorder,
 * custom `meeting-audio://` protocol, native dialogs, and OS integration utilities.
 */

import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { IPC_CHANNELS } from '@shared/ipc'
import { normalizeAndSortTags } from '@shared/tags'
import { buildStorageFileTitle, stripTitlePrefixes } from '@shared/title'
import type {
  AiModelListOptions,
  AiTestOptions,
  AppConfig,
  AppInfo,
  AsrModelListOptions,
  AsrTestOptions,
  AudioDeviceList,
  AudioTrackType,
  CorpusBulkImportRequest,
  CorpusEntryInput,
  CorpusInjectionPreview,
  DeepPartial,
  DetectorStatus,
  ExportMarkdownOptions,
  ExportResult,
  FeishuIntegrationStatus,
  FeishuShareOptions,
  FeishuShareResult,
  FeishuTestOptions,
  ImportAudioOptions,
  MeetingDetail,
  MeetingRecord,
  MeetingUpdatePatch,
  ModelListResult,
  PromptResponseAction,
  RecordingState,
  RetentionCleanupResult,
  SearchResult,
  SecretKeyName,
  SecretStatus,
  StartRecordingOptions,
  StorageStats,
  SummarizeOptions,
  SummaryTemplateInput,
  TranscribeOptions
} from '@shared/types'
import {
  type ConfigStore,
  type CorpusService,
  getMeetingsRoot,
  type MeetingRepo,
  type SecretStore,
  type TemplateService
} from './storage'
import type { FeishuService } from './integrations'
import { isLocalEndpointUrl, type PipelineManager } from './pipeline'
import type { MeetingDetectorEngine, PlatformDetectorProvider } from './platform'
import type { RecorderManager } from './audio'
import { buildMeetingAudioUrl } from './protocol'

export interface IpcHandlerDeps {
  runtimeDataRoot: string
  configStore: ConfigStore
  secretStore: SecretStore
  meetingRepo: MeetingRepo
  corpusService: CorpusService
  templateService: TemplateService
  pipelineManager: PipelineManager
  feishuService: FeishuService
  platformProvider: PlatformDetectorProvider | null
  detectorEngine: MeetingDetectorEngine | null
  recorderManager: RecorderManager
  getMainWindow: () => BrowserWindow | null
  onConfigChanged: (config: AppConfig) => void
  startRecording: (options?: StartRecordingOptions) => Promise<RecordingState>
  stopRecording: () => Promise<MeetingRecord | null>
  abortRecordingForDeletion: () => Promise<void>
  broadcastMeetingUpdated: (meeting: MeetingRecord) => void
  broadcastMeetingDeleted: (meetingId: string) => void
}

const AUDIO_FILE_EXTENSIONS = ['wav', 'mp3', 'm4a', 'mp4', 'ogg', 'webm', 'flac', 'aac']

function getLinuxAutostartDesktopPath(): string {
  const configHome = process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), '.config')
  return join(configHome, 'autostart', 'meeting-relay.desktop')
}

/**
 * Applies `launchAtLogin` setting cleanly on both Windows and Linux (XDG autostart).
 * Never throws in dev/headless environments.
 */
export function applyLaunchAtLogin(enabled: boolean): void {
  if (process.env.MEETING_RELAY_DISABLE_AUTOSTART === '1') {
    return
  }

  try {
    if (process.platform === 'win32' || process.platform === 'darwin') {
      if (!app.isPackaged) {
        return
      }
      app.setLoginItemSettings({
        openAtLogin: enabled,
        path: process.execPath,
        args: ['--hidden']
      })
      return
    }

    if (process.platform === 'linux') {
      const desktopPath = getLinuxAutostartDesktopPath()
      if (!enabled) {
        if (existsSync(desktopPath)) {
          unlinkSync(desktopPath)
        }
        return
      }

      const autostartDir = join(
        process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), '.config'),
        'autostart'
      )
      mkdirSync(autostartDir, { recursive: true })

      // Prefer stable AppImage path over ephemeral FUSE mountpoint when packaged as AppImage
      const execBinary = process.env.APPIMAGE?.trim() || process.execPath
      const desktopEntry = [
        '[Desktop Entry]',
        'Type=Application',
        'Version=1.0',
        'Name=Meeting Relay',
        'Comment=Local-first business meeting recorder, transcriber and AI summarizer',
        `Exec="${execBinary}" --hidden`,
        'Terminal=false',
        'X-GNOME-Autostart-enabled=true',
        ''
      ].join('\n')

      writeFileSync(desktopPath, desktopEntry, 'utf8')
    }
  } catch {
    // Best-effort OS integration; never fail config persistence.
  }
}

function normalizePromptAction(rawAction: string): PromptResponseAction {
  switch (rawAction) {
    case 'accept':
    case 'record':
      return 'accept'
    case 'ignore-app':
    case 'ignore_app':
      return 'ignore-app'
    case 'dismiss':
    case 'ignore_once':
    default:
      return 'dismiss'
  }
}

export function isAsrConfiguredForAutoTranscribe(
  config: AppConfig,
  secretStore: SecretStore
): boolean {
  const baseUrl = config.asr.baseUrl.trim()
  if (!baseUrl) {
    return false
  }
  if (config.asr.provider === 'local-whisper' || isLocalEndpointUrl(baseUrl)) {
    return true
  }
  return secretStore.has('asrApiKey')
}

let cachedUnpackagedVersion: string | null = null

function resolveAppVersion(): string {
  if (app.isPackaged) {
    return app.getVersion()
  }
  if (cachedUnpackagedVersion !== null) {
    return cachedUnpackagedVersion
  }

  const pkgCandidates = [
    join(__dirname, '..', '..', 'package.json'),
    join(__dirname, '..', '..', '..', 'package.json'),
    join(app.getAppPath(), 'package.json'),
    join(process.cwd(), 'package.json')
  ]

  for (const pkgPath of pkgCandidates) {
    if (!existsSync(pkgPath)) continue
    try {
      const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
        name?: string
        version?: string
      }
      if (parsed.name === 'meeting-relay' && typeof parsed.version === 'string' && parsed.version.trim()) {
        cachedUnpackagedVersion = parsed.version.trim()
        return cachedUnpackagedVersion
      }
    } catch {
      // Try next candidate.
    }
  }

  cachedUnpackagedVersion = app.getVersion()
  return cachedUnpackagedVersion
}

export function registerIpcHandlers(deps: IpcHandlerDeps): void {
  const {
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
    getMainWindow,
    onConfigChanged,
    startRecording,
    stopRecording,
    abortRecordingForDeletion,
    broadcastMeetingUpdated,
    broadcastMeetingDeleted
  } = deps

  // Remove any previous handlers on hot-reload / re-registration safety
  for (const channel of Object.values(IPC_CHANNELS)) {
    if (!channel.startsWith('event:')) {
      ipcMain.removeHandler(channel)
    }
  }

  // --- Configuration & Secrets ---

  ipcMain.handle(IPC_CHANNELS.CONFIG_GET, (): AppConfig => {
    return configStore.get()
  })

  ipcMain.handle(
    IPC_CHANNELS.CONFIG_UPDATE,
    (_event, patch: DeepPartial<AppConfig>): AppConfig => {
      const prev = configStore.get()
      const next = configStore.update(patch)
      if (prev.launchAtLogin !== next.launchAtLogin) {
        applyLaunchAtLogin(next.launchAtLogin)
      }
      const asrPatch = patch?.asr
      const asrCapabilityChanged =
        (asrPatch !== undefined &&
          ('baseUrl' in asrPatch ||
            'model' in asrPatch ||
            'protocol' in asrPatch ||
            'asyncMode' in asrPatch ||
            'provider' in asrPatch ||
            'customHeaders' in asrPatch)) ||
        prev.asr.baseUrl !== next.asr.baseUrl ||
        prev.asr.model !== next.asr.model ||
        prev.asr.protocol !== next.asr.protocol ||
        prev.asr.asyncMode !== next.asr.asyncMode ||
        prev.asr.provider !== next.asr.provider
      if (asrCapabilityChanged) {
        pipelineManager.clearAsrCapabilityCache()
      }
      onConfigChanged(next)
      return next
    }
  )

  ipcMain.handle(IPC_CHANNELS.CONFIG_RESET, (): AppConfig => {
    const prev = configStore.get()
    const next = configStore.reset()
    if (prev.launchAtLogin !== next.launchAtLogin) {
      applyLaunchAtLogin(next.launchAtLogin)
    }
    pipelineManager.clearAsrCapabilityCache()
    onConfigChanged(next)
    return next
  })

  ipcMain.handle(IPC_CHANNELS.SECRETS_GET_STATUS, (): SecretStatus => {
    return secretStore.getStatus()
  })

  ipcMain.handle(
    IPC_CHANNELS.SECRETS_SET,
    (_event, key: SecretKeyName, value: string): SecretStatus => {
      const status = secretStore.set(key, value)
      if (key === 'asrApiKey') {
        pipelineManager.clearAsrCapabilityCache()
      }
      return status
    }
  )

  ipcMain.handle(IPC_CHANNELS.SECRETS_DELETE, (_event, key: SecretKeyName): SecretStatus => {
    const status = secretStore.delete(key)
    if (key === 'asrApiKey') {
      pipelineManager.clearAsrCapabilityCache()
    }
    return status
  })

  ipcMain.handle(
    IPC_CHANNELS.SECRETS_COPY,
    (_event, from: SecretKeyName, to: SecretKeyName): SecretStatus => {
      const status = secretStore.copy(from, to)
      if (to === 'asrApiKey') {
        pipelineManager.clearAsrCapabilityCache()
      }
      return status
    }
  )

  // --- App, Storage & OS Utilities ---

  ipcMain.handle(IPC_CHANNELS.APP_GET_INFO, (): AppInfo => {
    return {
      name: 'Meeting Relay',
      version: resolveAppVersion(),
      electronVersion: process.versions.electron,
      nodeVersion: process.versions.node,
      platform: process.platform,
      arch: process.arch,
      dataRoot: runtimeDataRoot
    }
  })

  ipcMain.handle(IPC_CHANNELS.APP_OPEN_EXTERNAL, async (_event, url: string): Promise<void> => {
    if (typeof url === 'string' && (url.startsWith('https://') || url.startsWith('http://'))) {
      await shell.openExternal(url)
    }
  })

  ipcMain.handle(IPC_CHANNELS.APP_OPEN_PATH, async (_event, targetPath: string): Promise<void> => {
    if (typeof targetPath === 'string' && targetPath.trim().length > 0) {
      const errMsg = await shell.openPath(targetPath.trim())
      if (errMsg) {
        throw new Error(errMsg)
      }
    }
  })

  ipcMain.handle(
    IPC_CHANNELS.APP_SELECT_DIRECTORY,
    async (_event, defaultPath?: string): Promise<string | null> => {
      const win = getMainWindow()
      const dialogOpts: Electron.OpenDialogOptions = {
        defaultPath: defaultPath?.trim() || configStore.getDataRoot(),
        properties: ['openDirectory', 'createDirectory']
      }
      const result = win
        ? await dialog.showOpenDialog(win, dialogOpts)
        : await dialog.showOpenDialog(dialogOpts)

      if (result.canceled || result.filePaths.length === 0) {
        return null
      }
      return result.filePaths[0]
    }
  )

  ipcMain.handle(IPC_CHANNELS.APP_GET_STORAGE_STATS, (): StorageStats => {
    return meetingRepo.getStorageStats()
  })

  ipcMain.handle(IPC_CHANNELS.APP_RUN_AUDIO_RETENTION, (): RetentionCleanupResult => {
    const cfg = configStore.get()
    return meetingRepo.runAudioRetention(cfg.audio.retentionDays)
  })

  // --- Audio Devices, Meeting Detection & Recording ---

  ipcMain.handle(IPC_CHANNELS.DEVICES_LIST, async (): Promise<AudioDeviceList> => {
    if (!platformProvider) {
      return {
        platform:
          process.platform === 'win32'
            ? 'win32'
            : process.platform === 'darwin'
              ? 'darwin'
              : 'linux',
        supportsProcessLoopback: false,
        audioBackend: 'unknown',
        microphones: [],
        outputs: [],
        error: `Audio device enumeration is not supported on ${process.platform}`
      }
    }
    return platformProvider.listDevices()
  })

  ipcMain.handle(IPC_CHANNELS.DETECTOR_GET_STATUS, (): DetectorStatus => {
    if (!detectorEngine) {
      return {
        state: 'disabled',
        platform: process.platform,
        helperAvailable: platformProvider?.isAvailable() ?? false,
        activeCandidate: null
      }
    }
    return detectorEngine.getStatus()
  })

  ipcMain.handle(
    IPC_CHANNELS.DETECTOR_RESPOND_PROMPT,
    (_event, candidateId: string, action: string): void => {
      if (!detectorEngine || typeof candidateId !== 'string') {
        return
      }
      detectorEngine.respondPrompt(candidateId, normalizePromptAction(action))
    }
  )

  ipcMain.handle(IPC_CHANNELS.RECORDING_GET_STATE, (): RecordingState => {
    return recorderManager.getState()
  })

  ipcMain.handle(
    IPC_CHANNELS.RECORDING_START,
    async (_event, options?: StartRecordingOptions): Promise<RecordingState> => {
      return startRecording(options)
    }
  )

  ipcMain.handle(IPC_CHANNELS.RECORDING_STOP, async (): Promise<MeetingRecord | null> => {
    return stopRecording()
  })

  // --- Meetings & Audio Playback ---

  ipcMain.handle(
    IPC_CHANNELS.MEETINGS_LIST,
    (_event, options?: { limit?: number; offset?: number }): MeetingRecord[] => {
      return meetingRepo.list(options)
    }
  )

  ipcMain.handle(IPC_CHANNELS.MEETINGS_GET, (_event, meetingId: string): MeetingDetail | null => {
    return meetingRepo.get(meetingId)
  })

  ipcMain.handle(
    IPC_CHANNELS.MEETINGS_SEARCH,
    (_event, query: string, limit?: number): SearchResult[] => {
      return meetingRepo.search(query, limit)
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.MEETINGS_UPDATE,
    (_event, meetingId: string, patch: MeetingUpdatePatch): MeetingDetail => {
      const normalizedPatch: MeetingUpdatePatch =
        patch.tags !== undefined
          ? { ...patch, tags: normalizeAndSortTags(patch.tags) }
          : patch
      const updated = meetingRepo.update(meetingId, normalizedPatch)
      broadcastMeetingUpdated(updated)
      return updated
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.MEETINGS_DELETE,
    async (_event, meetingId: string): Promise<void> => {
      pipelineManager.cancel(meetingId)
      if (recorderManager.getActiveMeetingId() === meetingId) {
        await abortRecordingForDeletion()
      }
      meetingRepo.delete(meetingId)
      broadcastMeetingDeleted(meetingId)
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.MEETINGS_DELETE_AUDIO,
    (_event, meetingId: string): MeetingDetail => {
      const updated = meetingRepo.deleteAudio(meetingId)
      broadcastMeetingUpdated(updated)
      return updated
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.MEETINGS_IMPORT_AUDIO,
    async (_event, options?: ImportAudioOptions): Promise<MeetingRecord | null> => {
      let filePath = options?.filePath?.trim()
      if (!filePath) {
        const win = getMainWindow()
        const cfg = configStore.get()
        const dialogOpts: Electron.OpenDialogOptions = {
          title: cfg.locale === 'en-US' ? 'Import Audio File' : '选择要导入的会议音频文件',
          properties: ['openFile'],
          filters: [
            {
              name: cfg.locale === 'en-US' ? 'Audio Files' : '音频文件',
              extensions: AUDIO_FILE_EXTENSIONS
            }
          ]
        }
        const result = win
          ? await dialog.showOpenDialog(win, dialogOpts)
          : await dialog.showOpenDialog(dialogOpts)

        if (result.canceled || result.filePaths.length === 0) {
          return null
        }
        filePath = result.filePaths[0]
      }

      const record = meetingRepo.importAudio({
        filePath,
        title: options?.title ? stripTitlePrefixes(options.title) || undefined : undefined,
        appName: options?.appName
      })
      broadcastMeetingUpdated(record)

      const cfg = configStore.get()
      const shouldAutoTranscribe =
        options?.autoTranscribe !== undefined ? options.autoTranscribe : cfg.asr.autoTranscribe
      if (shouldAutoTranscribe && isAsrConfiguredForAutoTranscribe(cfg, secretStore)) {
        void pipelineManager.transcribe({ meetingId: record.id }).catch((err) => {
          console.error(
            '[meeting-relay:pipeline]',
            `Auto-transcribe failed after audio import (${record.id}):`,
            err instanceof Error ? err.message : String(err)
          )
        })
      }

      return record
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.MEETINGS_EXPORT_MARKDOWN,
    async (_event, options: ExportMarkdownOptions): Promise<ExportResult> => {
      const detail = meetingRepo.get(options.meetingId)
      if (!detail) {
        return { ok: false, error: `Meeting not found: ${options.meetingId}` }
      }

      const cfg = configStore.get()
      const safeFileName = `${buildStorageFileTitle(detail.startedAt, detail.title, detail.tags)}.md`
      const win = getMainWindow()
      const saveOpts: Electron.SaveDialogOptions = {
        title: cfg.locale === 'en-US' ? 'Export Meeting Markdown' : '导出会议 Markdown 纪要',
        defaultPath: join(app.getPath('documents'), safeFileName),
        filters: [{ name: 'Markdown', extensions: ['md'] }]
      }

      const saveRes = win
        ? await dialog.showSaveDialog(win, saveOpts)
        : await dialog.showSaveDialog(saveOpts)

      if (saveRes.canceled || !saveRes.filePath) {
        return { ok: false, canceled: true }
      }

      const includeTimestamps =
        options.includeTimestamps ?? cfg.includeTimestampsInExport ?? false

      return meetingRepo.exportMarkdown({
        ...options,
        includeTranscript: false,
        includeTimestamps,
        outputPath: saveRes.filePath
      })
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.MEETINGS_GET_AUDIO_URL,
    (_event, meetingId: string, track: AudioTrackType): string | null => {
      const filePath = meetingRepo.getAudioFilePath(meetingId, track)
      if (!filePath) {
        return null
      }
      const meetingsRoot = getMeetingsRoot(runtimeDataRoot)
      return buildMeetingAudioUrl(meetingsRoot, filePath)
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.MEETINGS_GET_AUDIO_PEAKS,
    (_event, meetingId: string, track: AudioTrackType, buckets?: number): number[] => {
      return meetingRepo.getAudioPeaks(meetingId, track, buckets)
    }
  )

  // --- ASR & AI Summarization Pipelines ---

  ipcMain.handle(
    IPC_CHANNELS.PIPELINE_TRANSCRIBE,
    async (_event, options: TranscribeOptions): Promise<MeetingDetail> => {
      return pipelineManager.transcribe(options)
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.PIPELINE_SUMMARIZE,
    async (_event, options: SummarizeOptions): Promise<MeetingDetail> => {
      return pipelineManager.summarize(options)
    }
  )

  ipcMain.handle(IPC_CHANNELS.PIPELINE_CANCEL, (_event, meetingId: string): void => {
    pipelineManager.cancel(meetingId)
  })

  ipcMain.handle(
    IPC_CHANNELS.PIPELINE_TEST_ASR,
    async (_event, options?: AsrTestOptions) => {
      return pipelineManager.testAsr(options)
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.PIPELINE_TEST_AI,
    async (_event, options?: AiTestOptions) => {
      return pipelineManager.testAi(options)
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.PIPELINE_LIST_ASR_MODELS,
    async (_event, options?: AsrModelListOptions): Promise<ModelListResult> => {
      return pipelineManager.listAsrModels(options)
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.PIPELINE_LIST_AI_MODELS,
    async (_event, options?: AiModelListOptions): Promise<ModelListResult> => {
      return pipelineManager.listAiModels(options)
    }
  )

  // --- Domain Corpus / Vocabulary ---

  ipcMain.handle(IPC_CHANNELS.CORPUS_LIST, () => {
    return corpusService.list()
  })

  ipcMain.handle(IPC_CHANNELS.CORPUS_CREATE, (_event, input: CorpusEntryInput) => {
    return corpusService.create(input)
  })

  ipcMain.handle(
    IPC_CHANNELS.CORPUS_UPDATE,
    (_event, id: string, patch: Partial<CorpusEntryInput>) => {
      return corpusService.update(id, patch)
    }
  )

  ipcMain.handle(IPC_CHANNELS.CORPUS_DELETE, (_event, id: string): void => {
    corpusService.delete(id)
  })

  ipcMain.handle(
    IPC_CHANNELS.CORPUS_BULK_IMPORT,
    (_event, request: CorpusBulkImportRequest) => {
      return corpusService.bulkImport(request)
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.CORPUS_EXPORT,
    async (_event, format: 'json' | 'csv'): Promise<ExportResult> => {
      const cfg = configStore.get()
      const ext = format === 'csv' ? 'csv' : 'json'
      const win = getMainWindow()
      const saveOpts: Electron.SaveDialogOptions = {
        title: cfg.locale === 'en-US' ? 'Export Domain Corpus' : '导出领域语料库',
        defaultPath: join(app.getPath('documents'), `meeting-relay-corpus.${ext}`),
        filters: [
          {
            name: ext === 'csv' ? 'CSV' : 'JSON',
            extensions: [ext]
          }
        ]
      }

      const saveRes = win
        ? await dialog.showSaveDialog(win, saveOpts)
        : await dialog.showSaveDialog(saveOpts)

      if (saveRes.canceled || !saveRes.filePath) {
        return { ok: false, canceled: true }
      }

      return corpusService.exportToFile(ext, saveRes.filePath)
    }
  )

  ipcMain.handle(IPC_CHANNELS.CORPUS_PREVIEW_INJECTION, (): CorpusInjectionPreview => {
    const preview = corpusService.previewInjection()
    return {
      asrPrompt: preview.asrPrompt,
      aiGlossary: preview.aiGlossary,
      enabledCount: preview.enabledCount
    }
  })

  // --- Summary Prompt Templates ---

  ipcMain.handle(IPC_CHANNELS.TEMPLATES_LIST, () => {
    return templateService.list()
  })

  ipcMain.handle(IPC_CHANNELS.TEMPLATES_SAVE, (_event, input: SummaryTemplateInput) => {
    return templateService.save(input)
  })

  ipcMain.handle(IPC_CHANNELS.TEMPLATES_DELETE, (_event, id: string): void => {
    templateService.delete(id)
  })

  ipcMain.handle(IPC_CHANNELS.TEMPLATES_RESET_BUILT_INS, () => {
    return templateService.resetBuiltIns()
  })

  // --- Third-Party Integrations (Reserved Feishu Interface) ---

  ipcMain.handle(IPC_CHANNELS.INTEGRATIONS_FEISHU_STATUS, (): FeishuIntegrationStatus => {
    return feishuService.getStatus()
  })

  ipcMain.handle(
    IPC_CHANNELS.INTEGRATIONS_FEISHU_SHARE,
    async (_event, options: FeishuShareOptions): Promise<FeishuShareResult> => {
      return feishuService.shareMeeting(options)
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.INTEGRATIONS_FEISHU_TEST,
    async (_event, options?: FeishuTestOptions) => {
      return feishuService.testConnection(options)
    }
  )
}
