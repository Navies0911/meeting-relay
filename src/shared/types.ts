/**
 * Locked shared TypeScript domain types for Meeting Relay.
 * Used across Electron Main, Preload, Renderer, and Vitest suites.
 */

export type ThemeMode = 'light' | 'dark' | 'system'
export type LocaleCode = 'zh-CN' | 'en-US'
export type RecordingMode = 'auto' | 'ask' | 'manual'
export type AppRuleAction = 'inherit' | 'auto' | 'ask' | 'ignore'
export type AudioScope = 'auto' | 'app' | 'system'
export type AudioTrackType = 'mic' | 'system'
export type AudioRetentionMode = 'keep' | 'auto-delete'

export type MeetingAppCategory = 'dedicated' | 'im' | 'wechat' | 'browser' | 'custom'

export type AsrProtocolType = 'auto' | 'openai' | 'gemini'

export type AsrAsyncMode = 'auto' | 'always' | 'off'

export type AsrProviderId =
  | 'google-gemini'
  | 'openai-whisper'
  | 'openai-gpt4o-transcribe'
  | 'groq-whisper'
  | 'siliconflow-sensevoice'
  | 'local-whisper'
  | 'custom'

export type AiProviderType = 'openai' | 'anthropic' | 'gemini'

export type AiPresetId =
  | 'gemini'
  | 'deepseek'
  | 'qwen'
  | 'zhipu'
  | 'moonshot'
  | 'openai'
  | 'anthropic'
  | 'openrouter'
  | 'ollama'
  | 'custom'

export type MeetingStatus =
  | 'recording'
  | 'recorded'
  | 'transcribing'
  | 'transcribed'
  | 'summarizing'
  | 'completed'
  | 'error'

export type SecretKeyName = 'asrApiKey' | 'aiApiKey' | 'feishuAppSecret'

export interface SecretStatus {
  hasAsrApiKey: boolean
  hasAiApiKey: boolean
  hasFeishuAppSecret: boolean
  storageBackend: 'safeStorage' | 'encryptedFile'
}

export interface AppRule {
  appId: string
  enabled: boolean
  action: AppRuleAction
}

export interface DetectionConfig {
  enabled: boolean
  pollIntervalMs: number
  /** Seconds of continuous audio/meeting activity before triggering dedicated meeting apps (e.g. Zoom, Tencent Meeting). */
  dedicatedStartGateSec: number
  /** Seconds of continuous activity before triggering IM apps (e.g. Feishu, WeCom, DingTalk). */
  imStartGateSec: number
  /** Seconds of duplex (mic + render) or call-window activity before triggering WeChat. */
  wechatStartGateSec: number
  /** Seconds of activity before triggering browser meeting tabs. */
  browserStartGateSec: number
  /** Seconds to wait after meeting audio stops before auto-stopping recording. */
  stopDebounceSec: number
  /** Automatically stop recording after N minutes of continuous silence (0 disables). */
  silenceAutoStopMinutes: number
  /** Allow detecting meetings joined with mic muted (render audio + call window/title). */
  detectMutedJoin: boolean
  /** Minutes to suppress re-prompting for the same app after user dismisses an Ask prompt. */
  cooldownMinutes: number
  /** Minimum free disk space in MB required before starting a recording. */
  minFreeDiskMb: number
  /** Per-app rule overrides keyed by MeetingAppPreset.id (feishu, wechat, tencent-meeting, wecom, dingtalk, zoom, teams, browser). */
  appRules: Record<string, AppRule>
  /** Additional user-configured process executable names (e.g. "slack.exe", "skype"). */
  customProcessNames: string[]
}

export interface AudioConfig {
  /** Microphone device ID or "default". */
  micDeviceId: string
  /** Output/render device ID or "default". */
  outputDeviceId: string
  /** Target capture scope: auto (prefer per-app loopback), app, or whole system output. */
  scope: AudioScope
  /** Whether to keep original WAV files forever or auto-clean after retentionDays. */
  retentionMode: AudioRetentionMode
  /** Days to retain original WAV files when retentionMode === 'auto-delete'. */
  retentionDays: number
  /** Minimum duration in seconds for a meeting to trigger auto-transcription. */
  minAutoTranscribeSec: number
}

export interface AsrConfig {
  provider: AsrProviderId
  /** API protocol: auto-detect, OpenAI-compatible `/audio/transcriptions`, or native Google Gemini API. */
  protocol: AsrProtocolType
  baseUrl: string
  model: string
  language: string
  /** Target semantic VAD chunk duration in seconds (recommended <= 85; range 15-300). */
  chunkSeconds: number
  /** Long-audio async transcription mode: auto-probe `/v1/meetings/transcribe`, always async, or sync-only. */
  asyncMode: AsrAsyncMode
  /** Max concurrent sync ASR chunk uploads (0 = auto AIMD adaptive concurrency, or 1..6 explicit override). */
  concurrency: number
  customHeaders: Record<string, string>
  autoTranscribe: boolean
  /** Inject enabled domain corpus terms into ASR prompt / custom vocabulary (with PromptEcho guard). */
  enableCorpusPrompt: boolean
  /** Apply deterministic alias -> canonical term replacement after ASR. */
  enablePostCorrection: boolean
  /** Suppress acoustic bleed / cross-track echo duplicates between mic and system tracks. */
  enableCrossTrackDedup: boolean
  /** Request word/segment timestamps (verbose_json or Gemini verbatim word timestamps). */
  requestVerboseJson: boolean
  /** Request speaker diarization when supported by the ASR model (e.g. gemini-transcribe-1). */
  enableDiarization: boolean
}

export interface AiSummaryConfig {
  presetId: AiPresetId
  provider: AiProviderType
  baseUrl: string
  model: string
  maxTokens: number
  language: string
  defaultTemplateId: string
  autoSummarize: boolean
  /** Automatically update meeting title (YYYY-MM-DD HH:mm + topic) and audio filenames after AI summary finishes. */
  autoRenameTitle: boolean
  customHeaders: Record<string, string>
  /** Inject enabled domain corpus glossary into AI summarization system prompt. */
  enableCorpusGlossary: boolean
}

export type FeishuShareTarget = 'cloud-doc' | 'webhook-card'

export interface FeishuIntegrationConfig {
  enabled: boolean
  /** Reserved Feishu Open Platform App ID (cli_xxx) for personal Cloud Docs OAuth / docx API. */
  appId: string
  /** Optional target Feishu Drive folder token for personal Cloud Docs import. */
  defaultFolderToken: string
  /** Optional Feishu Custom Bot Webhook URL for one-click interactive card sharing. */
  webhookUrl: string
  /** Preferred default share target. */
  defaultTarget: FeishuShareTarget
}

export interface IntegrationsConfig {
  feishu: FeishuIntegrationConfig
}

export interface FeishuShareOptions {
  meetingId: string
  target?: FeishuShareTarget
  includeSummary?: boolean
  includeNotes?: boolean
  includeTranscript?: boolean
  includeTimestamps?: boolean
  folderToken?: string
}

export interface FeishuShareResult {
  ok: boolean
  /** Indicates the target Feishu Open API capability is currently reserved for future activation. */
  reserved?: boolean
  target: FeishuShareTarget
  docUrl?: string
  message: string
}

export interface FeishuTestOptions {
  target?: FeishuShareTarget
  appId?: string
  appSecret?: string
  webhookUrl?: string
}

export interface FeishuIntegrationStatus {
  enabled: boolean
  hasAppId: boolean
  hasAppSecret: boolean
  hasWebhookUrl: boolean
  cloudDocApiReserved: boolean
  defaultTarget: FeishuShareTarget
}

export interface AppConfig {
  version: number
  recordingMode: RecordingMode
  detection: DetectionConfig
  audio: AudioConfig
  asr: AsrConfig
  ai: AiSummaryConfig
  integrations: IntegrationsConfig
  /** Custom data directory path; empty string uses OS default data directory. */
  storageRoot: string
  theme: ThemeMode
  locale: LocaleCode
  launchAtLogin: boolean
  minimizeToTray: boolean
  showAskNotification: boolean
  /** Whether to include inline audio timestamps (e.g. [01:23]) when exporting/copying Markdown or sharing to Feishu (default false). */
  includeTimestampsInExport: boolean
}

export type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends Record<string, unknown> ? DeepPartial<T[K]> : T[K]
}

// --- Meeting, Transcript, Audio, Corpus & Template Models ---

export interface TermCorrection {
  from: string
  to: string
  corpusEntryId?: string
}

export interface TranscriptSegment {
  id: string
  startSec: number
  endSec: number
  track: AudioTrackType
  speaker: string
  text: string
  rawText: string
  confidence?: number
  corrections?: TermCorrection[]
}

/** Maps track or speaker keys (e.g. "mic", "system") to display names (e.g. "我", "张总"). */
export type SpeakerAliasMap = Record<string, string>

export interface AudioFileInfo {
  track: AudioTrackType
  exists: boolean
  filePath: string
  sizeBytes: number
  durationSec: number
  sampleRate: number
  channels: number
}

export interface MeetingRecord {
  id: string
  title: string
  appId: string
  appName: string
  status: MeetingStatus
  startedAt: string
  endedAt?: string
  durationSec: number
  dirPath: string
  hasMicAudio: boolean
  hasSystemAudio: boolean
  hasTranscript: boolean
  hasSummary: boolean
  segmentCount: number
  summaryTemplateId?: string
  errorMessage?: string
  tags?: string[]
  createdAt: string
  updatedAt: string
}

export interface MeetingDetail extends MeetingRecord {
  segments: TranscriptSegment[]
  speakerAliases: SpeakerAliasMap
  summaryMarkdown: string
  notesMarkdown: string
  audioFiles: {
    mic: AudioFileInfo | null
    system: AudioFileInfo | null
  }
  vocabularySnapshot?: CorpusEntry[]
}

export interface MeetingUpdatePatch {
  title?: string
  notesMarkdown?: string
  summaryMarkdown?: string
  speakerAliases?: SpeakerAliasMap
  segments?: TranscriptSegment[]
  tags?: string[]
}

export interface CorpusEntry {
  id: string
  term: string
  aliases: string[]
  description: string
  category: string
  enabled: boolean
  createdAt: string
  updatedAt: string
}

export interface CorpusEntryInput {
  term: string
  aliases: string[]
  description: string
  category: string
  enabled: boolean
}

export interface CorpusBulkImportRequest {
  format: 'text' | 'json' | 'csv'
  content: string
  defaultCategory?: string
}

export interface CorpusImportResult {
  added: number
  updated: number
  skipped: number
  errors: string[]
}

export interface CorpusInjectionPreview {
  asrPrompt: string
  aiGlossary: string
  enabledCount: number
}

export interface SummaryTemplate {
  id: string
  name: string
  description: string
  systemPrompt: string
  userPromptTemplate: string
  isBuiltIn: boolean
  updatedAt: string
}

export interface SummaryTemplateInput {
  id?: string
  name: string
  description: string
  systemPrompt: string
  userPromptTemplate: string
}

// --- Detection, Audio Devices & Recording Telemetry ---

export interface AudioDeviceInfo {
  id: string
  name: string
  isDefault: boolean
}

export interface AudioDeviceList {
  platform: 'win32' | 'linux' | 'darwin'
  osBuild?: number
  supportsProcessLoopback: boolean
  audioBackend: 'wasapi' | 'pulseaudio' | 'pipewire' | 'unknown'
  microphones: AudioDeviceInfo[]
  outputs: AudioDeviceInfo[]
  error?: string
}

export interface DetectedMeetingCandidate {
  candidateId: string
  appId: string
  appName: string
  category: MeetingAppCategory
  pid: number
  processName: string
  windowTitle?: string
  hasMicActive: boolean
  hasRenderActive: boolean
  isMutedJoin: boolean
  confidence: 'high' | 'medium'
  detectedAt: string
  action: 'auto' | 'ask'
}

export type DetectorStateKind =
  | 'disabled'
  | 'idle'
  | 'candidate'
  | 'prompting'
  | 'recording'
  | 'cooldown'
  | 'error'

export interface DetectorStatus {
  state: DetectorStateKind
  platform: string
  helperAvailable: boolean
  activeCandidate: DetectedMeetingCandidate | null
  lastPollAt?: string
  error?: string
}

export type PromptResponseAction = 'accept' | 'dismiss' | 'ignore-app'

export interface RecordingWarning {
  code: string
  message: string
  timestamp: string
}

export interface RecordingState {
  isRecording: boolean
  meetingId: string | null
  appId: string | null
  appName: string | null
  scope: 'app' | 'system' | null
  durationMs: number
  /** Normalized RMS audio level 0.0 - 1.0 for microphone track. */
  micLevel: number
  /** Normalized RMS audio level 0.0 - 1.0 for system/remote track. */
  sysLevel: number
  micPeak?: number
  sysPeak?: number
  micActive?: boolean
  sysActive?: boolean
  startedAt: string | null
  warnings: RecordingWarning[]
}

export interface StartRecordingOptions {
  appId?: string
  appName?: string
  targetPid?: number
  title?: string
  scope?: AudioScope
}

// --- ASR / AI Pipeline, Search & Presets ---

export type PipelineStage =
  | 'preparing'
  | 'vad'
  | 'transcribing'
  | 'merging'
  | 'correcting'
  | 'summarizing'
  | 'done'
  | 'error'

export interface PipelineProgressEvent {
  jobId?: string
  meetingId: string
  stage: PipelineStage
  /** Completion percentage 0 - 100. */
  progress: number
  message: string
  detail?: string
  error?: string
  /** True during indeterminate phases (queued, converting, diarizing, async progress === 0, or waiting for first sync chunk) where UI should display a spinner + stage text without a fake %. */
  indeterminate?: boolean
  /** Optional normalized stage key (e.g. 'queued' | 'converting' | 'diarizing' | 'transcribing' | 'waiting') so UI can show stage-specific headlines. */
  upstreamStage?: string
}

export interface AudioDecodeRequest {
  /** Unique correlation ID matching the corresponding AudioDecodeResult. */
  requestId: string
  /** Encoded source audio bytes (e.g. MP3/M4A/OGG/FLAC/WebM) sent from main process. */
  audioData: Uint8Array
  /** Optional original file name or extension hint (for diagnostics). */
  fileName?: string
  /** Optional MIME type hint (e.g. "audio/mpeg"). */
  mimeType?: string
  /** Desired mono PCM16 WAV output sample rate in Hz (default 16000). */
  targetSampleRate?: number
}

export interface AudioDecodeResult {
  /** Correlation ID from AudioDecodeRequest. */
  requestId: string
  ok: boolean
  /** Decoded 16kHz mono PCM16 WAV file bytes when ok === true. */
  wavData?: Uint8Array
  /** Optional decoded audio duration in seconds. */
  durationSec?: number
  /** Error message when ok === false. */
  error?: string
}

export interface SummaryStreamChunk {
  meetingId: string
  templateId: string
  delta: string
  accumulated: string
  done: boolean
  error?: string
}

export interface TranscribeOptions {
  meetingId: string
  force?: boolean
}

export interface SummarizeOptions {
  meetingId: string
  templateId?: string
  customPrompt?: string
}

export interface AsrTestOptions {
  protocol?: AsrProtocolType
  baseUrl?: string
  model?: string
  apiKey?: string
  customHeaders?: Record<string, string>
}

export interface AiTestOptions {
  provider?: AiProviderType
  baseUrl?: string
  model?: string
  apiKey?: string
  customHeaders?: Record<string, string>
}

export interface AsrModelListOptions {
  protocol?: AsrProtocolType
  baseUrl?: string
  apiKey?: string
  customHeaders?: Record<string, string>
}

export interface AiModelListOptions {
  provider?: AiProviderType
  baseUrl?: string
  apiKey?: string
  customHeaders?: Record<string, string>
}

export interface ModelOption {
  id: string
  displayName?: string
  description?: string
}

export interface ModelListResult {
  ok: boolean
  models: ModelOption[]
  message?: string
  statusCode?: number
}

export interface AsrCapabilities {
  protocol?: 'openai' | 'gemini'
  supportsAsyncMeetings?: boolean
  supportsVerboseJson?: boolean
  supportsDiarization?: boolean
  maxSyncChunkSec?: number
}

export interface ConnectionTestResult {
  ok: boolean
  latencyMs: number
  message: string
  statusCode?: number
  detail?: string
  capabilities?: AsrCapabilities
}

export interface SearchResult {
  meetingId: string
  title: string
  appName: string
  startedAt: string
  durationSec: number
  status: MeetingStatus
  matchSource: 'title' | 'tags' | 'transcript' | 'summary' | 'notes'
  snippet: string
  segmentId?: string
  startSec?: number
  rank: number
}

export interface StorageStats {
  storageRoot: string
  totalMeetings: number
  totalAudioBytes: number
  totalDbBytes: number
  freeDiskBytes: number
}

export interface RetentionCleanupResult {
  cleanedMeetings: number
  freedBytes: number
}

export interface ExportMarkdownOptions {
  meetingId: string
  includeTranscript?: boolean
  includeSummary?: boolean
  includeNotes?: boolean
  includeTimestamps?: boolean
}

export interface ExportResult {
  ok: boolean
  filePath?: string
  canceled?: boolean
  error?: string
}

export interface ImportAudioOptions {
  filePath?: string
  title?: string
  appName?: string
  autoTranscribe?: boolean
}

export interface AppInfo {
  name: string
  version: string
  electronVersion: string
  nodeVersion: string
  platform: string
  arch: string
  dataRoot: string
}

export interface NavigateEventPayload {
  view: 'meetings' | 'corpus' | 'settings'
  meetingId?: string
  settingsTab?: 'detection' | 'audio' | 'asr' | 'ai' | 'integrations' | 'general'
}

// --- Preset Definition Shapes ---

export interface AsrProviderPreset {
  id: AsrProviderId
  protocol: AsrProtocolType
  nameZh: string
  nameEn: string
  baseUrl: string
  defaultModel: string
  suggestedModels: string[]
  requiresApiKey: boolean
  supportsVerboseJson: boolean
  supportsDiarization?: boolean
  recommended?: boolean
  notesZh: string
  notesEn: string
}

export interface AiProviderPreset {
  id: AiPresetId
  provider: AiProviderType
  nameZh: string
  nameEn: string
  baseUrl: string
  defaultModel: string
  suggestedModels: string[]
  requiresApiKey: boolean
  notesZh: string
  notesEn: string
}

export interface MeetingAppPreset {
  id: string
  nameZh: string
  nameEn: string
  category: MeetingAppCategory
  processNamesWin: string[]
  processNamesLinux: string[]
  windowClassesWin?: string[]
  titleKeywords?: string[]
  defaultAction: AppRuleAction
  descriptionZh: string
  descriptionEn: string
}
