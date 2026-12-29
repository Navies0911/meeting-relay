/**
 * Strongly typed IPC channel registry and Renderer bridge contract (`window.meetingRelay`).
 */

import type {
  AiModelListOptions,
  AiTestOptions,
  AppConfig,
  AppInfo,
  AsrModelListOptions,
  AsrTestOptions,
  AudioDecodeRequest,
  AudioDecodeResult,
  AudioDeviceList,
  AudioTrackType,
  ConnectionTestResult,
  CorpusBulkImportRequest,
  CorpusEntry,
  CorpusEntryInput,
  CorpusImportResult,
  CorpusInjectionPreview,
  DeepPartial,
  DetectedMeetingCandidate,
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
  NavigateEventPayload,
  PipelineProgressEvent,
  PromptResponseAction,
  RecordingState,
  RetentionCleanupResult,
  SearchResult,
  SecretKeyName,
  SecretStatus,
  StartRecordingOptions,
  StorageStats,
  SummarizeOptions,
  SummaryStreamChunk,
  SummaryTemplate,
  SummaryTemplateInput,
  TranscribeOptions
} from './types'

export const IPC_CHANNELS = {
  // Configuration & Secrets
  CONFIG_GET: 'config:get',
  CONFIG_UPDATE: 'config:update',
  CONFIG_RESET: 'config:reset',
  SECRETS_GET_STATUS: 'secrets:getStatus',
  SECRETS_SET: 'secrets:set',
  SECRETS_DELETE: 'secrets:delete',
  SECRETS_COPY: 'secrets:copy',

  // App, Storage & OS Utilities
  APP_GET_INFO: 'app:getInfo',
  APP_OPEN_EXTERNAL: 'app:openExternal',
  APP_OPEN_PATH: 'app:openPath',
  APP_SELECT_DIRECTORY: 'app:selectDirectory',
  APP_GET_STORAGE_STATS: 'app:getStorageStats',
  APP_RUN_AUDIO_RETENTION: 'app:runAudioRetention',

  // Audio Devices, Meeting Detection & Recording
  DEVICES_LIST: 'devices:list',
  DETECTOR_GET_STATUS: 'detector:getStatus',
  DETECTOR_RESPOND_PROMPT: 'detector:respondPrompt',
  RECORDING_GET_STATE: 'recording:getState',
  RECORDING_START: 'recording:start',
  RECORDING_STOP: 'recording:stop',

  // Meetings & Audio Playback
  MEETINGS_LIST: 'meetings:list',
  MEETINGS_GET: 'meetings:get',
  MEETINGS_SEARCH: 'meetings:search',
  MEETINGS_UPDATE: 'meetings:update',
  MEETINGS_DELETE: 'meetings:delete',
  MEETINGS_DELETE_AUDIO: 'meetings:deleteAudio',
  MEETINGS_IMPORT_AUDIO: 'meetings:importAudio',
  MEETINGS_EXPORT_MARKDOWN: 'meetings:exportMarkdown',
  MEETINGS_GET_AUDIO_URL: 'meetings:getAudioUrl',
  MEETINGS_GET_AUDIO_PEAKS: 'meetings:getAudioPeaks',

  // ASR & AI Summarization Pipelines
  PIPELINE_TRANSCRIBE: 'pipeline:transcribe',
  PIPELINE_SUMMARIZE: 'pipeline:summarize',
  PIPELINE_CANCEL: 'pipeline:cancel',
  PIPELINE_TEST_ASR: 'pipeline:testAsr',
  PIPELINE_TEST_AI: 'pipeline:testAi',
  PIPELINE_LIST_ASR_MODELS: 'pipeline:listAsrModels',
  PIPELINE_LIST_AI_MODELS: 'pipeline:listAiModels',
  AUDIO_DECODE_RESPONSE: 'audio:decodeResponse',

  // Domain Corpus / Vocabulary
  CORPUS_LIST: 'corpus:list',
  CORPUS_CREATE: 'corpus:create',
  CORPUS_UPDATE: 'corpus:update',
  CORPUS_DELETE: 'corpus:delete',
  CORPUS_BULK_IMPORT: 'corpus:bulkImport',
  CORPUS_EXPORT: 'corpus:export',
  CORPUS_PREVIEW_INJECTION: 'corpus:previewInjection',

  // Summary Prompt Templates
  TEMPLATES_LIST: 'templates:list',
  TEMPLATES_SAVE: 'templates:save',
  TEMPLATES_DELETE: 'templates:delete',
  TEMPLATES_RESET_BUILT_INS: 'templates:resetBuiltIns',

  // Third-Party Integrations (Reserved Feishu Interface)
  INTEGRATIONS_FEISHU_STATUS: 'integrations:feishuStatus',
  INTEGRATIONS_FEISHU_SHARE: 'integrations:feishuShare',
  INTEGRATIONS_FEISHU_TEST: 'integrations:feishuTest',

  // Main -> Renderer Push Events
  EVENT_DETECTOR_STATUS: 'event:detector-status',
  EVENT_RECORDING_STATE: 'event:recording-state',
  EVENT_MEETING_PROMPT: 'event:meeting-prompt',
  EVENT_MEETING_UPDATED: 'event:meeting-updated',
  EVENT_MEETING_DELETED: 'event:meeting-deleted',
  EVENT_PIPELINE_PROGRESS: 'event:pipeline-progress',
  EVENT_SUMMARY_STREAM: 'event:summary-stream',
  EVENT_NAVIGATE: 'event:navigate',
  EVENT_DECODE_AUDIO_REQUEST: 'event:decode-audio-request'
} as const

export type IpcChannelName = (typeof IPC_CHANNELS)[keyof typeof IPC_CHANNELS]

export type Unsubscribe = () => void

export interface SecretsApi {
  getStatus(): Promise<SecretStatus>
  set(key: SecretKeyName, value: string): Promise<SecretStatus>
  delete(key: SecretKeyName): Promise<SecretStatus>
  copy(from: SecretKeyName, to: SecretKeyName): Promise<SecretStatus>
}

export interface ElectronAPI {
  config: {
    get(): Promise<AppConfig>
    update(patch: DeepPartial<AppConfig>): Promise<AppConfig>
    reset(): Promise<AppConfig>
  }
  secrets: SecretsApi
  app: {
    getInfo(): Promise<AppInfo>
    openExternal(url: string): Promise<void>
    openPath(targetPath: string): Promise<void>
    selectDirectory(defaultPath?: string): Promise<string | null>
    getStorageStats(): Promise<StorageStats>
    runAudioRetention(): Promise<RetentionCleanupResult>
  }
  devices: {
    list(): Promise<AudioDeviceList>
  }
  detector: {
    getStatus(): Promise<DetectorStatus>
    respondPrompt(candidateId: string, action: PromptResponseAction): Promise<void>
  }
  recording: {
    getState(): Promise<RecordingState>
    start(options?: StartRecordingOptions): Promise<RecordingState>
    stop(): Promise<MeetingRecord | null>
  }
  meetings: {
    list(options?: { limit?: number; offset?: number }): Promise<MeetingRecord[]>
    get(meetingId: string): Promise<MeetingDetail | null>
    search(query: string, limit?: number): Promise<SearchResult[]>
    update(meetingId: string, patch: MeetingUpdatePatch): Promise<MeetingDetail>
    delete(meetingId: string): Promise<void>
    deleteAudio(meetingId: string): Promise<MeetingDetail>
    importAudio(options?: ImportAudioOptions): Promise<MeetingRecord | null>
    exportMarkdown(options: ExportMarkdownOptions): Promise<ExportResult>
    getAudioUrl(meetingId: string, track: AudioTrackType): Promise<string | null>
    getAudioPeaks(meetingId: string, track: AudioTrackType, buckets?: number): Promise<number[]>
  }
  pipeline: {
    transcribe(options: TranscribeOptions): Promise<MeetingDetail>
    summarize(options: SummarizeOptions): Promise<MeetingDetail>
    cancel(meetingId: string): Promise<void>
    testAsr(options?: AsrTestOptions): Promise<ConnectionTestResult>
    testAi(options?: AiTestOptions): Promise<ConnectionTestResult>
    listAsrModels(options?: AsrModelListOptions): Promise<ModelListResult>
    listAiModels(options?: AiModelListOptions): Promise<ModelListResult>
    respondAudioDecode(result: AudioDecodeResult): void
  }
  corpus: {
    list(): Promise<CorpusEntry[]>
    create(input: CorpusEntryInput): Promise<CorpusEntry>
    update(id: string, patch: Partial<CorpusEntryInput>): Promise<CorpusEntry>
    delete(id: string): Promise<void>
    bulkImport(request: CorpusBulkImportRequest): Promise<CorpusImportResult>
    export(format: 'json' | 'csv'): Promise<ExportResult>
    previewInjection(): Promise<CorpusInjectionPreview>
  }
  templates: {
    list(): Promise<SummaryTemplate[]>
    save(input: SummaryTemplateInput): Promise<SummaryTemplate>
    delete(id: string): Promise<void>
    resetBuiltIns(): Promise<SummaryTemplate[]>
  }
  integrations: {
    feishu: {
      getStatus(): Promise<FeishuIntegrationStatus>
      share(options: FeishuShareOptions): Promise<FeishuShareResult>
      testConnection(options?: FeishuTestOptions): Promise<ConnectionTestResult>
    }
  }
  events: {
    onDetectorStatus(listener: (status: DetectorStatus) => void): Unsubscribe
    onRecordingState(listener: (state: RecordingState) => void): Unsubscribe
    onMeetingPrompt(listener: (candidate: DetectedMeetingCandidate) => void): Unsubscribe
    onMeetingUpdated(listener: (meeting: MeetingRecord) => void): Unsubscribe
    onMeetingDeleted(listener: (payload: { meetingId: string }) => void): Unsubscribe
    onPipelineProgress(listener: (event: PipelineProgressEvent) => void): Unsubscribe
    onSummaryStream(listener: (chunk: SummaryStreamChunk) => void): Unsubscribe
    onNavigate(listener: (payload: NavigateEventPayload) => void): Unsubscribe
    onDecodeAudioRequest(listener: (request: AudioDecodeRequest) => void): Unsubscribe
  }
}

export type MeetingRelayApi = ElectronAPI

declare global {
  interface Window {
    meetingRelay: ElectronAPI
  }
}
