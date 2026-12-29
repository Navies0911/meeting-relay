import { existsSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  AUTO_SUMMARY_TEMPLATE_ID,
  CURRENT_CONFIG_VERSION,
  DEFAULT_AI_MAX_TOKENS,
  DEFAULT_ASR_CHUNK_SECONDS,
  createDefaultAppRules,
  createDefaultConfig
} from '@shared/presets'
import type {
  AiPresetId,
  AiProviderType,
  AppConfig,
  AppRule,
  AppRuleAction,
  AsrAsyncMode,
  AsrProtocolType,
  AsrProviderId,
  AudioRetentionMode,
  AudioScope,
  DeepPartial,
  FeishuShareTarget,
  LocaleCode,
  RecordingMode,
  ThemeMode
} from '@shared/types'
import {
  atomicWriteFileSync,
  ensureBaseDirectories,
  getConfigPath,
  resolveDefaultStorageRoot,
  resolveStorageRoot
} from './paths'

const VALID_RECORDING_MODES: ReadonlySet<RecordingMode> = new Set(['auto', 'ask', 'manual'])
const VALID_APP_RULE_ACTIONS: ReadonlySet<AppRuleAction> = new Set([
  'inherit',
  'auto',
  'ask',
  'ignore'
])
const VALID_AUDIO_SCOPES: ReadonlySet<AudioScope> = new Set(['auto', 'app', 'system'])
const VALID_RETENTION_MODES: ReadonlySet<AudioRetentionMode> = new Set(['keep', 'auto-delete'])
const VALID_ASR_PROTOCOLS: ReadonlySet<AsrProtocolType> = new Set(['auto', 'openai', 'gemini'])
const VALID_ASR_ASYNC_MODES: ReadonlySet<AsrAsyncMode> = new Set(['auto', 'always', 'off'])
const VALID_ASR_PROVIDERS: ReadonlySet<AsrProviderId> = new Set([
  'google-gemini',
  'openai-whisper',
  'openai-gpt4o-transcribe',
  'groq-whisper',
  'siliconflow-sensevoice',
  'local-whisper',
  'custom'
])
const VALID_AI_PROVIDERS: ReadonlySet<AiProviderType> = new Set(['openai', 'anthropic', 'gemini'])
const VALID_AI_PRESETS: ReadonlySet<AiPresetId> = new Set([
  'gemini',
  'deepseek',
  'qwen',
  'zhipu',
  'moonshot',
  'openai',
  'anthropic',
  'openrouter',
  'ollama',
  'custom'
])
const VALID_THEMES: ReadonlySet<ThemeMode> = new Set(['light', 'dark', 'system'])
const VALID_LOCALES: ReadonlySet<LocaleCode> = new Set(['zh-CN', 'en-US'])
const VALID_FEISHU_TARGETS: ReadonlySet<FeishuShareTarget> = new Set([
  'cloud-doc',
  'webhook-card'
])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback
  }
  return Math.min(max, Math.max(min, value))
}

function clampInteger(value: unknown, fallback: number, min: number, max: number): number {
  return Math.round(clampNumber(value, fallback, min, max))
}

function normalizeVersion(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback
  }
  return Math.max(1, Math.round(value))
}

function clampSilenceAutoStopMinutes(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback
  }
  const rounded = Math.round(value)
  if (rounded <= 0) {
    return 0
  }
  return Math.min(120, Math.max(3, rounded))
}

function asString(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback
}

function asTrimmedString(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value.trim() : fallback
}

function asBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

function asEnum<T extends string>(value: unknown, valid: ReadonlySet<T>, fallback: T): T {
  return typeof value === 'string' && valid.has(value as T) ? (value as T) : fallback
}

function sanitizeHeaders(value: unknown, fallback: Record<string, string>): Record<string, string> {
  if (!isPlainObject(value)) {
    return { ...fallback }
  }
  const result: Record<string, string> = {}
  for (const [key, rawVal] of Object.entries(value)) {
    const cleanKey = key.trim()
    if (!cleanKey || typeof rawVal !== 'string') {
      continue
    }
    const cleanVal = rawVal.trim()
    if (!cleanVal) {
      continue
    }
    // Never allow accidental secret leakage via malformed config patches
    if (cleanKey.toLowerCase() === 'asrapikey' || cleanKey.toLowerCase() === 'aiapikey') {
      continue
    }
    result[cleanKey] = cleanVal
  }
  return result
}

function sanitizeAppRules(
  incoming: unknown,
  base: Record<string, AppRule>
): Record<string, AppRule> {
  const merged: Record<string, AppRule> = {}
  const defaults = createDefaultAppRules()
  for (const [id, rule] of Object.entries(defaults)) {
    merged[id] = { ...rule }
  }
  for (const [id, rule] of Object.entries(base)) {
    merged[id] = { ...rule }
  }
  if (!isPlainObject(incoming)) {
    return merged
  }
  for (const [id, rawRule] of Object.entries(incoming)) {
    const cleanId = id.trim()
    if (!cleanId || !isPlainObject(rawRule)) {
      continue
    }
    const existing = merged[cleanId] ?? {
      appId: cleanId,
      enabled: true,
      action: 'inherit' as AppRuleAction
    }
    merged[cleanId] = {
      appId: cleanId,
      enabled: asBoolean(rawRule.enabled, existing.enabled),
      action: asEnum(rawRule.action, VALID_APP_RULE_ACTIONS, existing.action)
    }
  }
  return merged
}

function sanitizeCustomProcessNames(value: unknown, fallback: string[]): string[] {
  if (!Array.isArray(value)) {
    return [...fallback]
  }
  const seen = new Set<string>()
  const result: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string') {
      continue
    }
    const trimmed = entry.trim()
    if (!trimmed) {
      continue
    }
    const key = trimmed.toLowerCase()
    if (!seen.has(key)) {
      seen.add(key)
      result.push(trimmed)
    }
  }
  return result
}

export function normalizeConfig(raw: unknown, baseConfig?: AppConfig): AppConfig {
  const defaults = baseConfig ? structuredClone(baseConfig) : createDefaultConfig()
  if (!isPlainObject(raw)) {
    return defaults
  }

  const rawDetection = isPlainObject(raw.detection) ? raw.detection : {}
  const rawAudio = isPlainObject(raw.audio) ? raw.audio : {}
  const rawAsr = isPlainObject(raw.asr) ? raw.asr : {}
  const rawAi = isPlainObject(raw.ai) ? raw.ai : {}
  const rawIntegrations = isPlainObject(raw.integrations) ? raw.integrations : {}
  const rawFeishu = isPlainObject(rawIntegrations.feishu) ? rawIntegrations.feishu : {}

  const asrProvider = asEnum(rawAsr.provider, VALID_ASR_PROVIDERS, defaults.asr.provider)
  const inferredAsrProtocol: AsrProtocolType =
    asrProvider === 'google-gemini' && (!baseConfig || rawAsr.provider === 'google-gemini')
      ? 'gemini'
      : defaults.asr.protocol

  return {
    version: normalizeVersion(raw.version, defaults.version),
    recordingMode: asEnum(raw.recordingMode, VALID_RECORDING_MODES, defaults.recordingMode),
    detection: {
      enabled: asBoolean(rawDetection.enabled, defaults.detection.enabled),
      pollIntervalMs: clampInteger(
        rawDetection.pollIntervalMs,
        defaults.detection.pollIntervalMs,
        500,
        10000
      ),
      dedicatedStartGateSec: clampInteger(
        rawDetection.dedicatedStartGateSec,
        defaults.detection.dedicatedStartGateSec,
        1,
        60
      ),
      imStartGateSec: clampInteger(
        rawDetection.imStartGateSec,
        defaults.detection.imStartGateSec,
        1,
        60
      ),
      wechatStartGateSec: clampInteger(
        rawDetection.wechatStartGateSec,
        defaults.detection.wechatStartGateSec,
        1,
        60
      ),
      browserStartGateSec: clampInteger(
        rawDetection.browserStartGateSec,
        defaults.detection.browserStartGateSec,
        1,
        60
      ),
      stopDebounceSec: clampInteger(
        rawDetection.stopDebounceSec,
        defaults.detection.stopDebounceSec,
        5,
        120
      ),
      silenceAutoStopMinutes: clampSilenceAutoStopMinutes(
        rawDetection.silenceAutoStopMinutes,
        defaults.detection.silenceAutoStopMinutes
      ),
      detectMutedJoin: asBoolean(rawDetection.detectMutedJoin, defaults.detection.detectMutedJoin),
      cooldownMinutes: clampInteger(
        rawDetection.cooldownMinutes,
        defaults.detection.cooldownMinutes,
        0,
        120
      ),
      minFreeDiskMb: clampInteger(
        rawDetection.minFreeDiskMb,
        defaults.detection.minFreeDiskMb,
        100,
        102400
      ),
      appRules: sanitizeAppRules(rawDetection.appRules, defaults.detection.appRules),
      customProcessNames: sanitizeCustomProcessNames(
        rawDetection.customProcessNames,
        defaults.detection.customProcessNames
      )
    },
    audio: {
      micDeviceId: asTrimmedString(rawAudio.micDeviceId, defaults.audio.micDeviceId) || 'default',
      outputDeviceId:
        asTrimmedString(rawAudio.outputDeviceId, defaults.audio.outputDeviceId) || 'default',
      scope: asEnum(rawAudio.scope, VALID_AUDIO_SCOPES, defaults.audio.scope),
      retentionMode: asEnum(
        rawAudio.retentionMode,
        VALID_RETENTION_MODES,
        defaults.audio.retentionMode
      ),
      retentionDays: clampInteger(
        rawAudio.retentionDays,
        defaults.audio.retentionDays,
        1,
        3650
      ),
      minAutoTranscribeSec: clampInteger(
        rawAudio.minAutoTranscribeSec,
        defaults.audio.minAutoTranscribeSec,
        0,
        600
      )
    },
    asr: {
      provider: asrProvider,
      protocol: asEnum(rawAsr.protocol, VALID_ASR_PROTOCOLS, inferredAsrProtocol),
      baseUrl: asTrimmedString(rawAsr.baseUrl, defaults.asr.baseUrl),
      model: asTrimmedString(rawAsr.model, defaults.asr.model),
      language: asTrimmedString(rawAsr.language, defaults.asr.language) || 'auto',
      chunkSeconds: clampInteger(rawAsr.chunkSeconds, defaults.asr.chunkSeconds, 15, 300),
      asyncMode: asEnum(rawAsr.asyncMode, VALID_ASR_ASYNC_MODES, defaults.asr.asyncMode),
      concurrency: clampInteger(rawAsr.concurrency, defaults.asr.concurrency, 0, 6),
      customHeaders:
        'customHeaders' in rawAsr
          ? sanitizeHeaders(rawAsr.customHeaders, {})
          : { ...defaults.asr.customHeaders },
      autoTranscribe: asBoolean(rawAsr.autoTranscribe, defaults.asr.autoTranscribe),
      enableCorpusPrompt: asBoolean(rawAsr.enableCorpusPrompt, defaults.asr.enableCorpusPrompt),
      enablePostCorrection: asBoolean(
        rawAsr.enablePostCorrection,
        defaults.asr.enablePostCorrection
      ),
      enableCrossTrackDedup: asBoolean(
        rawAsr.enableCrossTrackDedup,
        defaults.asr.enableCrossTrackDedup
      ),
      requestVerboseJson: asBoolean(rawAsr.requestVerboseJson, defaults.asr.requestVerboseJson),
      enableDiarization: asBoolean(rawAsr.enableDiarization, defaults.asr.enableDiarization)
    },
    ai: {
      presetId: asEnum(rawAi.presetId, VALID_AI_PRESETS, defaults.ai.presetId),
      provider: asEnum(rawAi.provider, VALID_AI_PROVIDERS, defaults.ai.provider),
      baseUrl: asTrimmedString(rawAi.baseUrl, defaults.ai.baseUrl),
      model: asTrimmedString(rawAi.model, defaults.ai.model),
      maxTokens: clampInteger(rawAi.maxTokens, defaults.ai.maxTokens, 256, 65536),
      language: asTrimmedString(rawAi.language, defaults.ai.language) || 'auto',
      defaultTemplateId:
        asTrimmedString(rawAi.defaultTemplateId, defaults.ai.defaultTemplateId) ||
        defaults.ai.defaultTemplateId,
      autoSummarize: asBoolean(rawAi.autoSummarize, defaults.ai.autoSummarize),
      autoRenameTitle: asBoolean(rawAi.autoRenameTitle, defaults.ai.autoRenameTitle),
      customHeaders:
        'customHeaders' in rawAi
          ? sanitizeHeaders(rawAi.customHeaders, {})
          : { ...defaults.ai.customHeaders },
      enableCorpusGlossary: asBoolean(
        rawAi.enableCorpusGlossary,
        defaults.ai.enableCorpusGlossary
      )
    },
    integrations: {
      feishu: {
        enabled: asBoolean(rawFeishu.enabled, defaults.integrations.feishu.enabled),
        appId: asTrimmedString(rawFeishu.appId, defaults.integrations.feishu.appId),
        defaultFolderToken: asTrimmedString(
          rawFeishu.defaultFolderToken,
          defaults.integrations.feishu.defaultFolderToken
        ),
        webhookUrl: asTrimmedString(rawFeishu.webhookUrl, defaults.integrations.feishu.webhookUrl),
        defaultTarget: asEnum(
          rawFeishu.defaultTarget,
          VALID_FEISHU_TARGETS,
          defaults.integrations.feishu.defaultTarget
        )
      }
    },
    storageRoot: asString(raw.storageRoot, defaults.storageRoot).trim(),
    theme: asEnum(raw.theme, VALID_THEMES, defaults.theme),
    locale: asEnum(raw.locale, VALID_LOCALES, defaults.locale),
    launchAtLogin: asBoolean(raw.launchAtLogin, defaults.launchAtLogin),
    minimizeToTray: asBoolean(raw.minimizeToTray, defaults.minimizeToTray),
    showAskNotification: asBoolean(raw.showAskNotification, defaults.showAskNotification),
    includeTimestampsInExport: asBoolean(
      raw.includeTimestampsInExport,
      defaults.includeTimestampsInExport
    )
  }
}

export type RecursivePartial<T> = {
  [K in keyof T]?: T[K] extends Array<infer U>
    ? U[]
    : T[K] extends object
      ? RecursivePartial<T[K]>
      : T[K]
}

export type AppConfigPatch = RecursivePartial<AppConfig> | DeepPartial<AppConfig>

export interface ConfigStoreOptions {
  /** Base root directory where `config.json` resides. Defaults to `resolveDefaultStorageRoot()`. */
  dataRoot?: string
  /** Explicit override for the `config.json` path. */
  configPath?: string
}

export class ConfigStore {
  private readonly bootstrapRoot: string
  private readonly configPath: string
  private config: AppConfig

  constructor(options?: ConfigStoreOptions) {
    this.bootstrapRoot = options?.dataRoot ?? resolveDefaultStorageRoot()
    this.configPath = options?.configPath ?? getConfigPath(this.bootstrapRoot)
    ensureBaseDirectories(dirname(this.configPath))
    this.config = this.loadFromDisk()
  }

  getConfigPath(): string {
    return this.configPath
  }

  getBootstrapRoot(): string {
    return this.bootstrapRoot
  }

  /**
   * Returns the effective data root (honoring saved `config.storageRoot` if non-empty,
   * otherwise falling back to `bootstrapRoot`).
   */
  getDataRoot(): string {
    const root = this.config.storageRoot
      ? resolveStorageRoot(this.config.storageRoot)
      : this.bootstrapRoot
    ensureBaseDirectories(root)
    return root
  }

  get(): AppConfig {
    return structuredClone(this.config)
  }

  reload(): AppConfig {
    this.config = this.loadFromDisk()
    return this.get()
  }

  update(patch: AppConfigPatch): AppConfig {
    this.config = normalizeConfig(patch, this.config)
    this.persist()
    if (this.config.storageRoot) {
      ensureBaseDirectories(this.getDataRoot())
    }
    return this.get()
  }

  reset(): AppConfig {
    this.config = createDefaultConfig()
    this.persist()
    return this.get()
  }

  private loadFromDisk(): AppConfig {
    if (!existsSync(this.configPath)) {
      const defaults = createDefaultConfig()
      atomicWriteFileSync(this.configPath, `${JSON.stringify(defaults, null, 2)}\n`)
      return defaults
    }

    try {
      const rawText = readFileSync(this.configPath, 'utf8')
      const parsed: unknown = JSON.parse(rawText)
      const rawObj = isPlainObject(parsed) ? parsed : null
      if (!rawObj) {
        return createDefaultConfig()
      }
      const rawVersion =
        typeof rawObj.version === 'number' && Number.isFinite(rawObj.version) ? rawObj.version : 1
      const normalized = normalizeConfig(parsed)

      if (rawVersion < CURRENT_CONFIG_VERSION) {
        // v1 -> v2 migration: switch legacy factory default 'business-client' to smart auto ('auto', fallback general-meeting)
        if (rawVersion < 2 && normalized.ai.defaultTemplateId === 'business-client') {
          normalized.ai.defaultTemplateId = AUTO_SUMMARY_TEMPLATE_ID
        }
        // v1/v2 -> v3 migration: raise legacy 4096 maxTokens cap to 16384 to prevent summary truncation on long meetings / thinking models
        if (rawVersion < 3 && normalized.ai.maxTokens === 4096) {
          normalized.ai.maxTokens = DEFAULT_AI_MAX_TOKENS
        }
        // v1/v2/v3 -> v4 migration: lower legacy factory default 120s chunkSeconds to 85s (safely below 90s/120s upstream sync caps)
        // while preserving any user-customized value (e.g. 90, 60, 150).
        if (rawVersion < 4 && normalized.asr.chunkSeconds === 120) {
          normalized.asr.chunkSeconds = DEFAULT_ASR_CHUNK_SECONDS
        }
        normalized.version = CURRENT_CONFIG_VERSION
        atomicWriteFileSync(this.configPath, `${JSON.stringify(normalized, null, 2)}\n`)
      }

      return normalized
    } catch {
      const defaults = createDefaultConfig()
      return defaults
    }
  }

  private persist(): void {
    atomicWriteFileSync(this.configPath, `${JSON.stringify(this.config, null, 2)}\n`)
  }
}
