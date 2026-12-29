import { contextBridge, ipcRenderer } from 'electron'
import { IPC_CHANNELS, type ElectronAPI, type Unsubscribe } from '@shared/ipc'
import type {
  AiModelListOptions,
  AiTestOptions,
  AppConfig,
  AsrModelListOptions,
  AsrTestOptions,
  AudioDecodeRequest,
  AudioDecodeResult,
  AudioTrackType,
  CorpusBulkImportRequest,
  CorpusEntryInput,
  DeepPartial,
  DetectedMeetingCandidate,
  DetectorStatus,
  ExportMarkdownOptions,
  FeishuShareOptions,
  FeishuTestOptions,
  ImportAudioOptions,
  MeetingRecord,
  MeetingUpdatePatch,
  NavigateEventPayload,
  PipelineProgressEvent,
  PromptResponseAction,
  RecordingState,
  SecretKeyName,
  StartRecordingOptions,
  SummarizeOptions,
  SummaryStreamChunk,
  SummaryTemplateInput,
  TranscribeOptions
} from '@shared/types'

function subscribe<T>(channel: string, listener: (payload: T) => void): Unsubscribe {
  const wrapped = (_event: Electron.IpcRendererEvent, payload: T): void => {
    listener(payload)
  }
  ipcRenderer.on(channel, wrapped)
  return () => {
    ipcRenderer.removeListener(channel, wrapped)
  }
}

const api: ElectronAPI = {
  config: {
    get: () => ipcRenderer.invoke(IPC_CHANNELS.CONFIG_GET),
    update: (patch: DeepPartial<AppConfig>) => ipcRenderer.invoke(IPC_CHANNELS.CONFIG_UPDATE, patch),
    reset: () => ipcRenderer.invoke(IPC_CHANNELS.CONFIG_RESET)
  },
  secrets: {
    getStatus: () => ipcRenderer.invoke(IPC_CHANNELS.SECRETS_GET_STATUS),
    set: (key: SecretKeyName, value: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.SECRETS_SET, key, value),
    delete: (key: SecretKeyName) => ipcRenderer.invoke(IPC_CHANNELS.SECRETS_DELETE, key),
    copy: (from: SecretKeyName, to: SecretKeyName) =>
      ipcRenderer.invoke(IPC_CHANNELS.SECRETS_COPY, from, to)
  },
  app: {
    getInfo: () => ipcRenderer.invoke(IPC_CHANNELS.APP_GET_INFO),
    openExternal: (url: string) => ipcRenderer.invoke(IPC_CHANNELS.APP_OPEN_EXTERNAL, url),
    openPath: (targetPath: string) => ipcRenderer.invoke(IPC_CHANNELS.APP_OPEN_PATH, targetPath),
    selectDirectory: (defaultPath?: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.APP_SELECT_DIRECTORY, defaultPath),
    getStorageStats: () => ipcRenderer.invoke(IPC_CHANNELS.APP_GET_STORAGE_STATS),
    runAudioRetention: () => ipcRenderer.invoke(IPC_CHANNELS.APP_RUN_AUDIO_RETENTION)
  },
  devices: {
    list: () => ipcRenderer.invoke(IPC_CHANNELS.DEVICES_LIST)
  },
  detector: {
    getStatus: () => ipcRenderer.invoke(IPC_CHANNELS.DETECTOR_GET_STATUS),
    respondPrompt: (candidateId: string, action: PromptResponseAction) =>
      ipcRenderer.invoke(IPC_CHANNELS.DETECTOR_RESPOND_PROMPT, candidateId, action)
  },
  recording: {
    getState: () => ipcRenderer.invoke(IPC_CHANNELS.RECORDING_GET_STATE),
    start: (options?: StartRecordingOptions) =>
      ipcRenderer.invoke(IPC_CHANNELS.RECORDING_START, options),
    stop: () => ipcRenderer.invoke(IPC_CHANNELS.RECORDING_STOP)
  },
  meetings: {
    list: (options?: { limit?: number; offset?: number }) =>
      ipcRenderer.invoke(IPC_CHANNELS.MEETINGS_LIST, options),
    get: (meetingId: string) => ipcRenderer.invoke(IPC_CHANNELS.MEETINGS_GET, meetingId),
    search: (query: string, limit?: number) =>
      ipcRenderer.invoke(IPC_CHANNELS.MEETINGS_SEARCH, query, limit),
    update: (meetingId: string, patch: MeetingUpdatePatch) =>
      ipcRenderer.invoke(IPC_CHANNELS.MEETINGS_UPDATE, meetingId, patch),
    delete: (meetingId: string) => ipcRenderer.invoke(IPC_CHANNELS.MEETINGS_DELETE, meetingId),
    deleteAudio: (meetingId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.MEETINGS_DELETE_AUDIO, meetingId),
    importAudio: (options?: ImportAudioOptions) =>
      ipcRenderer.invoke(IPC_CHANNELS.MEETINGS_IMPORT_AUDIO, options),
    exportMarkdown: (options: ExportMarkdownOptions) =>
      ipcRenderer.invoke(IPC_CHANNELS.MEETINGS_EXPORT_MARKDOWN, options),
    getAudioUrl: (meetingId: string, track: AudioTrackType) =>
      ipcRenderer.invoke(IPC_CHANNELS.MEETINGS_GET_AUDIO_URL, meetingId, track),
    getAudioPeaks: (meetingId: string, track: AudioTrackType, buckets?: number) =>
      ipcRenderer.invoke(IPC_CHANNELS.MEETINGS_GET_AUDIO_PEAKS, meetingId, track, buckets)
  },
  pipeline: {
    transcribe: (options: TranscribeOptions) =>
      ipcRenderer.invoke(IPC_CHANNELS.PIPELINE_TRANSCRIBE, options),
    summarize: (options: SummarizeOptions) =>
      ipcRenderer.invoke(IPC_CHANNELS.PIPELINE_SUMMARIZE, options),
    cancel: (meetingId: string) => ipcRenderer.invoke(IPC_CHANNELS.PIPELINE_CANCEL, meetingId),
    testAsr: (options?: AsrTestOptions) =>
      ipcRenderer.invoke(IPC_CHANNELS.PIPELINE_TEST_ASR, options),
    testAi: (options?: AiTestOptions) => ipcRenderer.invoke(IPC_CHANNELS.PIPELINE_TEST_AI, options),
    listAsrModels: (options?: AsrModelListOptions) =>
      ipcRenderer.invoke(IPC_CHANNELS.PIPELINE_LIST_ASR_MODELS, options),
    listAiModels: (options?: AiModelListOptions) =>
      ipcRenderer.invoke(IPC_CHANNELS.PIPELINE_LIST_AI_MODELS, options),
    respondAudioDecode: (result: AudioDecodeResult) => {
      ipcRenderer.send(IPC_CHANNELS.AUDIO_DECODE_RESPONSE, result)
    }
  },
  corpus: {
    list: () => ipcRenderer.invoke(IPC_CHANNELS.CORPUS_LIST),
    create: (input: CorpusEntryInput) => ipcRenderer.invoke(IPC_CHANNELS.CORPUS_CREATE, input),
    update: (id: string, patch: Partial<CorpusEntryInput>) =>
      ipcRenderer.invoke(IPC_CHANNELS.CORPUS_UPDATE, id, patch),
    delete: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.CORPUS_DELETE, id),
    bulkImport: (request: CorpusBulkImportRequest) =>
      ipcRenderer.invoke(IPC_CHANNELS.CORPUS_BULK_IMPORT, request),
    export: (format: 'json' | 'csv') => ipcRenderer.invoke(IPC_CHANNELS.CORPUS_EXPORT, format),
    previewInjection: () => ipcRenderer.invoke(IPC_CHANNELS.CORPUS_PREVIEW_INJECTION)
  },
  templates: {
    list: () => ipcRenderer.invoke(IPC_CHANNELS.TEMPLATES_LIST),
    save: (input: SummaryTemplateInput) => ipcRenderer.invoke(IPC_CHANNELS.TEMPLATES_SAVE, input),
    delete: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.TEMPLATES_DELETE, id),
    resetBuiltIns: () => ipcRenderer.invoke(IPC_CHANNELS.TEMPLATES_RESET_BUILT_INS)
  },
  integrations: {
    feishu: {
      getStatus: () => ipcRenderer.invoke(IPC_CHANNELS.INTEGRATIONS_FEISHU_STATUS),
      share: (options: FeishuShareOptions) =>
        ipcRenderer.invoke(IPC_CHANNELS.INTEGRATIONS_FEISHU_SHARE, options),
      testConnection: (options?: FeishuTestOptions) =>
        ipcRenderer.invoke(IPC_CHANNELS.INTEGRATIONS_FEISHU_TEST, options)
    }
  },
  events: {
    onDetectorStatus: (listener: (status: DetectorStatus) => void) =>
      subscribe(IPC_CHANNELS.EVENT_DETECTOR_STATUS, listener),
    onRecordingState: (listener: (state: RecordingState) => void) =>
      subscribe(IPC_CHANNELS.EVENT_RECORDING_STATE, listener),
    onMeetingPrompt: (listener: (candidate: DetectedMeetingCandidate) => void) =>
      subscribe(IPC_CHANNELS.EVENT_MEETING_PROMPT, listener),
    onMeetingUpdated: (listener: (meeting: MeetingRecord) => void) =>
      subscribe(IPC_CHANNELS.EVENT_MEETING_UPDATED, listener),
    onMeetingDeleted: (listener: (payload: { meetingId: string }) => void) =>
      subscribe(IPC_CHANNELS.EVENT_MEETING_DELETED, listener),
    onPipelineProgress: (listener: (event: PipelineProgressEvent) => void) =>
      subscribe(IPC_CHANNELS.EVENT_PIPELINE_PROGRESS, listener),
    onSummaryStream: (listener: (chunk: SummaryStreamChunk) => void) =>
      subscribe(IPC_CHANNELS.EVENT_SUMMARY_STREAM, listener),
    onNavigate: (listener: (payload: NavigateEventPayload) => void) =>
      subscribe(IPC_CHANNELS.EVENT_NAVIGATE, listener),
    onDecodeAudioRequest: (listener: (request: AudioDecodeRequest) => void) =>
      subscribe(IPC_CHANNELS.EVENT_DECODE_AUDIO_REQUEST, listener)
  }
}

contextBridge.exposeInMainWorld('meetingRelay', api)
