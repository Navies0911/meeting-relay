import { useCallback, useEffect, useRef, useState } from 'react'
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CloudUpload,
  Copy,
  Cpu,
  ExternalLink,
  Eye,
  EyeOff,
  FolderOpen,
  HardDrive,
  Info,
  Key,
  Loader2,
  Mic,
  Monitor,
  Moon,
  PenLine,
  Plus,
  Radio,
  RefreshCw,
  RotateCcw,
  Send,
  Share2,
  Shield,
  Sliders,
  Sparkles,
  Sun,
  Trash2,
  X,
  Zap
} from 'lucide-react'
import { t } from '../../../shared/i18n'
import {
  AI_PROVIDER_PRESETS,
  ASR_PROVIDER_PRESETS,
  AUTO_SUMMARY_TEMPLATE_ID,
  DEFAULT_ASR_CHUNK_SECONDS,
  MEETING_APP_PRESETS,
  getAiPreset,
  getAsrPreset
} from '../../../shared/presets'
import type {
  AiProviderType,
  AiSummaryConfig,
  AppConfig,
  AppInfo,
  AppRuleAction,
  AsrAsyncMode,
  AsrConfig,
  AsrProtocolType,
  AudioConfig,
  AudioDeviceList,
  ConnectionTestResult,
  DeepPartial,
  DetectionConfig,
  FeishuIntegrationConfig,
  FeishuShareTarget,
  LocaleCode,
  ModelOption,
  RecordingMode,
  SecretKeyName,
  SecretStatus,
  StorageStats,
  SummaryTemplate,
  SummaryTemplateInput,
  ThemeMode
} from '../../../shared/types'
import { formatBytes, getErrorMessage } from '../lib/format'
import { ui } from '../lib/uiText'
import { AppBadge } from '../components/AppBadge'
import { ConfirmDialog } from '../components/ConfirmDialog'
import { ModelPicker } from '../components/ModelPicker'
import { TemplateEditorModal } from '../components/TemplateEditorModal'
import { useToast } from '../components/Toast'

export type SettingsTabId = 'detection' | 'audio' | 'asr' | 'ai' | 'integrations' | 'general'

const MEETING_RELAY_REPO_URL = 'https://github.com/Navies0911/meeting-relay'

interface SettingsPageProps {
  activeTab: SettingsTabId
  onSelectTab: (tab: SettingsTabId) => void
  config: AppConfig
  secretStatus: SecretStatus | null
  appInfo: AppInfo | null
  templates: SummaryTemplate[]
  onUpdateConfig: (patch: DeepPartial<AppConfig>) => Promise<void>
  onResetConfig: () => Promise<void>
  onSecretStatusChange: (status: SecretStatus) => void
  onTemplatesChange: (templates: SummaryTemplate[]) => void
}

function ToggleSwitch({
  checked,
  onChange,
  disabled = false,
  testId
}: {
  checked: boolean
  onChange: (next: boolean) => void
  disabled?: boolean
  testId?: string
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      data-testid={testId}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${
        checked ? 'bg-[#4F46E5] dark:bg-[#6366F1]' : 'bg-slate-200 dark:bg-slate-700'
      }`}
    >
      <span
        className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow-xs transition-transform ${
          checked ? 'translate-x-4.5' : 'translate-x-1'
        }`}
      />
    </button>
  )
}

function BufferedNumberInput({
  value,
  min,
  max,
  step = 1,
  fallback,
  onCommit,
  className
}: {
  value: number
  min: number
  max: number
  step?: number
  fallback: number
  onCommit: (next: number) => void
  className: string
}) {
  const [draft, setDraft] = useState(String(value))

  useEffect(() => {
    setDraft(String(value))
  }, [value])

  const commit = () => {
    const parsed = Number(draft.trim())
    const base = Number.isFinite(parsed) && draft.trim() !== '' ? parsed : fallback
    const clamped = Math.max(min, Math.min(max, base))
    setDraft(String(clamped))
    if (clamped !== value) {
      onCommit(clamped)
    }
  }

  return (
    <input
      type="number"
      min={min}
      max={max}
      step={step}
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault()
          commit()
          e.currentTarget.blur()
        } else if (e.key === 'Escape') {
          setDraft(String(value))
          e.currentTarget.blur()
        }
      }}
      className={className}
    />
  )
}

export function SettingsPage({
  activeTab,
  onSelectTab,
  config,
  secretStatus,
  appInfo,
  templates,
  onUpdateConfig,
  onResetConfig,
  onSecretStatusChange,
  onTemplatesChange
}: SettingsPageProps) {
  const toast = useToast()
  const locale = config.locale

  // Detection local state
  const [customProcInput, setCustomProcInput] = useState('')
  const [showAdvancedThresholds, setShowAdvancedThresholds] = useState(false)

  // Audio & storage state
  const [devices, setDevices] = useState<AudioDeviceList | null>(null)
  const [loadingDevices, setLoadingDevices] = useState(false)
  const [storageStats, setStorageStats] = useState<StorageStats | null>(null)
  const [loadingStorage, setLoadingStorage] = useState(false)
  const [cleaningRetention, setCleaningRetention] = useState(false)

  // ASR local form inputs (for smooth typing + explicit or blur save)
  const [asrBaseUrl, setAsrBaseUrl] = useState(config.asr.baseUrl)
  const [asrModel, setAsrModel] = useState(config.asr.model)
  const [asrKeyInput, setAsrKeyInput] = useState('')
  const [showAsrKey, setShowAsrKey] = useState(false)
  const [savingAsrKey, setSavingAsrKey] = useState(false)
  const [reusingAiForAsr, setReusingAiForAsr] = useState(false)
  const [showAdvancedAsr, setShowAdvancedAsr] = useState(false)
  const [testingAsr, setTestingAsr] = useState(false)
  const [asrTestResult, setAsrTestResult] = useState<ConnectionTestResult | null>(null)
  const [fetchedAsrModels, setFetchedAsrModels] = useState<ModelOption[]>([])
  const [fetchingAsrModels, setFetchingAsrModels] = useState(false)
  const [asrModelsError, setAsrModelsError] = useState<string | null>(null)
  const [asrDropdownNonce, setAsrDropdownNonce] = useState(0)

  // AI local form inputs
  const [aiBaseUrl, setAiBaseUrl] = useState(config.ai.baseUrl)
  const [aiModel, setAiModel] = useState(config.ai.model)
  const [aiKeyInput, setAiKeyInput] = useState('')
  const [showAiKey, setShowAiKey] = useState(false)
  const [savingAiKey, setSavingAiKey] = useState(false)
  const [testingAi, setTestingAi] = useState(false)
  const [aiTestResult, setAiTestResult] = useState<ConnectionTestResult | null>(null)
  const [fetchedAiModels, setFetchedAiModels] = useState<ModelOption[]>([])
  const [fetchingAiModels, setFetchingAiModels] = useState(false)
  const [aiModelsError, setAiModelsError] = useState<string | null>(null)
  const [aiDropdownNonce, setAiDropdownNonce] = useState(0)
  const lastAutoFetchAiKeyRef = useRef<string>('')
  const lastAutoFetchAsrKeyRef = useRef<string>('')

  // Feishu integration local form inputs
  const [feishuAppId, setFeishuAppId] = useState(config.integrations?.feishu?.appId ?? '')
  const [feishuFolderToken, setFeishuFolderToken] = useState(
    config.integrations?.feishu?.defaultFolderToken ?? ''
  )
  const [feishuWebhookUrl, setFeishuWebhookUrl] = useState(
    config.integrations?.feishu?.webhookUrl ?? ''
  )
  const [feishuSecretInput, setFeishuSecretInput] = useState('')
  const [showFeishuSecret, setShowFeishuSecret] = useState(false)
  const [savingFeishuSecret, setSavingFeishuSecret] = useState(false)
  const [testingFeishu, setTestingFeishu] = useState(false)
  const [feishuTestResult, setFeishuTestResult] = useState<ConnectionTestResult | null>(null)

  // Templates modal state
  const [templateModalOpen, setTemplateModalOpen] = useState(false)
  const [editingTemplate, setEditingTemplate] = useState<SummaryTemplate | null>(null)
  const [savingTemplate, setSavingTemplate] = useState(false)
  const [deletingTemplate, setDeletingTemplate] = useState<SummaryTemplate | null>(null)
  const [resettingTemplates, setResettingTemplates] = useState(false)

  // Reset config confirm
  const [confirmResetConfig, setConfirmResetConfig] = useState(false)
  const [resettingConfig, setResettingConfig] = useState(false)

  // Keep form fields synced when config updates externally (e.g. preset selection or reset)
  useEffect(() => {
    setAsrBaseUrl(config.asr.baseUrl)
    setAsrModel(config.asr.model)
  }, [config.asr.baseUrl, config.asr.model])

  useEffect(() => {
    setAiBaseUrl(config.ai.baseUrl)
    setAiModel(config.ai.model)
  }, [config.ai.baseUrl, config.ai.model])

  useEffect(() => {
    setFeishuAppId(config.integrations?.feishu?.appId ?? '')
    setFeishuFolderToken(config.integrations?.feishu?.defaultFolderToken ?? '')
    setFeishuWebhookUrl(config.integrations?.feishu?.webhookUrl ?? '')
  }, [
    config.integrations?.feishu?.appId,
    config.integrations?.feishu?.defaultFolderToken,
    config.integrations?.feishu?.webhookUrl
  ])

  const loadDevices = useCallback(async () => {
    if (!window.meetingRelay?.devices) return
    setLoadingDevices(true)
    try {
      const list = await window.meetingRelay.devices.list()
      setDevices(list)
    } catch (err) {
      toast.error(getErrorMessage(err))
    } finally {
      setLoadingDevices(false)
    }
  }, [toast])

  const loadStorageStats = useCallback(async () => {
    if (!window.meetingRelay?.app) return
    setLoadingStorage(true)
    try {
      const stats = await window.meetingRelay.app.getStorageStats()
      setStorageStats(stats)
    } catch (err) {
      toast.error(getErrorMessage(err))
    } finally {
      setLoadingStorage(false)
    }
  }, [toast])

  const rightScrollRef = useRef<HTMLDivElement | null>(null)

  const handleFetchAsrModels = useCallback(
    async (opts?: {
      protocol?: AsrProtocolType
      baseUrl?: string
      apiKey?: string
      silent?: boolean
    }) => {
      if (!window.meetingRelay?.pipeline?.listAsrModels) return
      const targetBaseUrl = (opts?.baseUrl ?? asrBaseUrl).trim()
      if (!targetBaseUrl) return
      setFetchingAsrModels(true)
      setAsrModelsError(null)
      try {
        const res = await window.meetingRelay.pipeline.listAsrModels({
          protocol: opts?.protocol ?? config.asr.protocol,
          baseUrl: targetBaseUrl,
          apiKey:
            opts?.apiKey !== undefined
              ? opts.apiKey.trim() || undefined
              : asrKeyInput.trim() || undefined
        })
        if (res.ok) {
          setFetchedAsrModels(res.models)
          if (!opts?.silent) {
            setAsrDropdownNonce((n) => n + 1)
            toast.success(ui(locale, 'settings.modelsLoaded', { count: res.models.length }))
          }
        } else {
          setFetchedAsrModels([])
          const msg = res.message || 'Failed to fetch models'
          setAsrModelsError(msg)
          if (!opts?.silent) toast.error(msg)
        }
      } catch (err) {
        const msg = getErrorMessage(err)
        setAsrModelsError(msg)
        if (!opts?.silent) toast.error(msg)
      } finally {
        setFetchingAsrModels(false)
      }
    },
    [asrBaseUrl, asrKeyInput, config.asr.protocol, locale, toast]
  )

  const handleFetchAiModels = useCallback(
    async (opts?: {
      provider?: AiProviderType
      baseUrl?: string
      apiKey?: string
      silent?: boolean
    }) => {
      if (!window.meetingRelay?.pipeline?.listAiModels) return
      const targetBaseUrl = (opts?.baseUrl ?? aiBaseUrl).trim()
      if (!targetBaseUrl) return
      setFetchingAiModels(true)
      setAiModelsError(null)
      try {
        const res = await window.meetingRelay.pipeline.listAiModels({
          provider: opts?.provider ?? config.ai.provider,
          baseUrl: targetBaseUrl,
          apiKey: opts?.apiKey !== undefined ? opts.apiKey : aiKeyInput.trim() || undefined
        })
        if (res.ok) {
          setFetchedAiModels(res.models)
          if (!opts?.silent) {
            setAiDropdownNonce((n) => n + 1)
            toast.success(ui(locale, 'settings.modelsLoaded', { count: res.models.length }))
          }
        } else {
          setFetchedAiModels([])
          const msg = res.message || 'Failed to fetch models'
          setAiModelsError(msg)
          if (!opts?.silent) toast.error(msg)
        }
      } catch (err) {
        const msg = getErrorMessage(err)
        setAiModelsError(msg)
        if (!opts?.silent) toast.error(msg)
      } finally {
        setFetchingAiModels(false)
      }
    },
    [aiBaseUrl, aiKeyInput, config.ai.provider, locale, toast]
  )

  useEffect(() => {
    rightScrollRef.current?.scrollTo({ top: 0 })
    if (activeTab === 'audio') {
      void loadDevices()
      void loadStorageStats()
    }
  }, [activeTab, loadDevices, loadStorageStats])

  // Auto-fetch available models when opening AI/ASR tab with configured Base URL + API Key (once per endpoint)
  useEffect(() => {
    if (activeTab === 'ai') {
      const trimmedUrl = config.ai.baseUrl.trim()
      const canAutoFetch =
        Boolean(trimmedUrl) &&
        !trimmedUrl.includes('example.com') &&
        (Boolean(secretStatus?.hasAiApiKey) || config.ai.presetId === 'ollama')
      const sig = `${config.ai.provider}|${trimmedUrl}|${secretStatus?.hasAiApiKey ? '1' : '0'}`
      if (canAutoFetch && lastAutoFetchAiKeyRef.current !== sig) {
        lastAutoFetchAiKeyRef.current = sig
        void handleFetchAiModels({
          provider: config.ai.provider,
          baseUrl: trimmedUrl,
          silent: true
        })
      }
    } else if (activeTab === 'asr') {
      const trimmedUrl = config.asr.baseUrl.trim()
      const canAutoFetch =
        Boolean(trimmedUrl) &&
        !trimmedUrl.includes('example.com') &&
        (Boolean(secretStatus?.hasAsrApiKey) || config.asr.provider === 'local-whisper')
      const sig = `${config.asr.protocol}|${trimmedUrl}|${secretStatus?.hasAsrApiKey ? '1' : '0'}`
      if (canAutoFetch && lastAutoFetchAsrKeyRef.current !== sig) {
        lastAutoFetchAsrKeyRef.current = sig
        void handleFetchAsrModels({
          protocol: config.asr.protocol,
          baseUrl: trimmedUrl,
          silent: true
        })
      }
    }
  }, [
    activeTab,
    config.ai.provider,
    config.ai.baseUrl,
    config.ai.presetId,
    config.asr.protocol,
    config.asr.baseUrl,
    config.asr.provider,
    secretStatus?.hasAiApiKey,
    secretStatus?.hasAsrApiKey,
    handleFetchAiModels,
    handleFetchAsrModels
  ])

  const savePatch = async (patch: DeepPartial<AppConfig>, silent = false) => {
    try {
      await onUpdateConfig(patch)
      if (!silent) toast.success(ui(locale, 'settings.savedToast'))
    } catch (err) {
      toast.error(getErrorMessage(err))
    }
  }

  // Send minimal partial patches so ConfigStore deep-merges cleanly without clobbering concurrent fields
  const patchDetection = (partial: Partial<DetectionConfig>, silent = false) =>
    savePatch({ detection: partial } as unknown as DeepPartial<AppConfig>, silent)

  const patchAudio = (partial: Partial<AudioConfig>, silent = false) =>
    savePatch({ audio: partial } as unknown as DeepPartial<AppConfig>, silent)

  const patchAsr = (partial: Partial<AsrConfig>, silent = false) =>
    savePatch({ asr: partial } as unknown as DeepPartial<AppConfig>, silent)

  const patchAi = (partial: Partial<AiSummaryConfig>, silent = false) =>
    savePatch({ ai: partial } as unknown as DeepPartial<AppConfig>, silent)

  const patchFeishu = (partial: Partial<FeishuIntegrationConfig>, silent = false) =>
    savePatch({ integrations: { feishu: partial } } as unknown as DeepPartial<AppConfig>, silent)

  // --- Detection Handlers ---
  const handleAddCustomProcess = async () => {
    const cleaned = customProcInput.trim()
    if (!cleaned) return
    const existing = config.detection.customProcessNames ?? []
    if (existing.some((p) => p.toLowerCase() === cleaned.toLowerCase())) {
      setCustomProcInput('')
      return
    }
    setCustomProcInput('')
    await patchDetection({ customProcessNames: [...existing, cleaned] }, true)
  }

  const handleRemoveCustomProcess = async (name: string) => {
    const next = (config.detection.customProcessNames ?? []).filter((p) => p !== name)
    await patchDetection({ customProcessNames: next }, true)
  }

  // --- Audio & Storage Handlers ---
  const handleChangeStorageDir = async () => {
    try {
      const chosen = await window.meetingRelay.app.selectDirectory(
        config.storageRoot || appInfo?.dataRoot || undefined
      )
      if (!chosen) return
      await savePatch({ storageRoot: chosen })
      void loadStorageStats()
    } catch (err) {
      toast.error(getErrorMessage(err))
    }
  }

  const handleOpenStorageDir = async () => {
    try {
      const target = config.storageRoot || storageStats?.storageRoot || appInfo?.dataRoot
      if (target) await window.meetingRelay.app.openPath(target)
    } catch (err) {
      toast.error(getErrorMessage(err))
    }
  }

  const handleRunRetentionCleanup = async () => {
    setCleaningRetention(true)
    try {
      const res = await window.meetingRelay.app.runAudioRetention()
      toast.success(
        ui(locale, 'settings.cleanupDone', {
          count: res.cleanedMeetings,
          size: formatBytes(res.freedBytes)
        })
      )
      void loadStorageStats()
    } catch (err) {
      toast.error(getErrorMessage(err))
    } finally {
      setCleaningRetention(false)
    }
  }

  // --- Secret Key Handlers ---
  const handleSaveSecret = async (key: SecretKeyName) => {
    const raw = (
      key === 'asrApiKey'
        ? asrKeyInput
        : key === 'aiApiKey'
          ? aiKeyInput
          : feishuSecretInput
    ).trim()
    if (!raw) return
    if (key === 'asrApiKey') setSavingAsrKey(true)
    else if (key === 'aiApiKey') setSavingAiKey(true)
    else setSavingFeishuSecret(true)
    try {
      const status = await window.meetingRelay.secrets.set(key, raw)
      onSecretStatusChange(status)
      if (key === 'asrApiKey') {
        setAsrKeyInput('')
        toast.success(ui(locale, 'settings.keySavedToast'))
        if (asrBaseUrl.trim()) {
          void handleFetchAsrModels({ apiKey: raw, silent: true })
        }
      } else if (key === 'aiApiKey') {
        setAiKeyInput('')
        toast.success(ui(locale, 'settings.keySavedToast'))
        if (aiBaseUrl.trim()) {
          void handleFetchAiModels({ apiKey: raw, silent: true })
        }
      } else {
        setFeishuSecretInput('')
        toast.success(ui(locale, 'settings.keySavedToast'))
      }
    } catch (err) {
      toast.error(getErrorMessage(err))
    } finally {
      if (key === 'asrApiKey') setSavingAsrKey(false)
      else if (key === 'aiApiKey') setSavingAiKey(false)
      else setSavingFeishuSecret(false)
    }
  }

  const handleDeleteSecret = async (key: SecretKeyName) => {
    if (key === 'asrApiKey') setSavingAsrKey(true)
    else if (key === 'aiApiKey') setSavingAiKey(true)
    else setSavingFeishuSecret(true)
    try {
      const status = await window.meetingRelay.secrets.delete(key)
      onSecretStatusChange(status)
      toast.info(ui(locale, 'settings.keyClearedToast'))
    } catch (err) {
      toast.error(getErrorMessage(err))
    } finally {
      if (key === 'asrApiKey') setSavingAsrKey(false)
      else if (key === 'aiApiKey') setSavingAiKey(false)
      else setSavingFeishuSecret(false)
    }
  }

  const handleTestFeishu = async (target: FeishuShareTarget) => {
    if (!window.meetingRelay?.integrations?.feishu) return
    setTestingFeishu(true)
    setFeishuTestResult(null)
    try {
      const currentFeishu = config.integrations?.feishu
      if (
        feishuAppId.trim() !== (currentFeishu?.appId ?? '') ||
        feishuFolderToken.trim() !== (currentFeishu?.defaultFolderToken ?? '') ||
        feishuWebhookUrl.trim() !== (currentFeishu?.webhookUrl ?? '')
      ) {
        await patchFeishu(
          {
            appId: feishuAppId.trim(),
            defaultFolderToken: feishuFolderToken.trim(),
            webhookUrl: feishuWebhookUrl.trim()
          },
          true
        )
      }
      const res = await window.meetingRelay.integrations.feishu.testConnection({
        target,
        appId: feishuAppId.trim(),
        appSecret: feishuSecretInput.trim() || undefined,
        webhookUrl: feishuWebhookUrl.trim()
      })
      setFeishuTestResult(res)
      if (res.ok) {
        toast.success(res.message)
      } else {
        toast.info(res.message)
      }
    } catch (err) {
      const msg = getErrorMessage(err)
      setFeishuTestResult({ ok: false, latencyMs: 0, message: msg })
      toast.error(msg)
    } finally {
      setTestingFeishu(false)
    }
  }

  const canReuseAiForAsr = Boolean(
    (config.ai.baseUrl.trim() && !config.ai.baseUrl.includes('example.com')) ||
      secretStatus?.hasAiApiKey
  )

  const handleReuseAiForAsr = async () => {
    if (reusingAiForAsr || !canReuseAiForAsr) return
    setReusingAiForAsr(true)
    try {
      const targetBaseUrl = config.ai.baseUrl.trim()
      const usableAiUrl = targetBaseUrl && !targetBaseUrl.includes('example.com') ? targetBaseUrl : ''
      const hasAiKey = Boolean(secretStatus?.hasAiApiKey)

      let nextProtocol: AsrProtocolType = config.asr.protocol
      let nextProvider = config.asr.provider

      if (usableAiUrl) {
        const normalizedTarget = usableAiUrl.replace(/\/+$/, '').toLowerCase()
        const matchedPreset = ASR_PROVIDER_PRESETS.find(
          (p) =>
            p.id !== 'custom' && p.baseUrl.replace(/\/+$/, '').toLowerCase() === normalizedTarget
        )
        nextProvider = matchedPreset?.id ?? 'custom'
        nextProtocol = matchedPreset ? matchedPreset.protocol : 'auto'

        setAsrBaseUrl(usableAiUrl)
        setAsrTestResult(null)
        setFetchedAsrModels([])
        setAsrModelsError(null)

        await patchAsr(
          {
            provider: nextProvider,
            protocol: nextProtocol,
            baseUrl: usableAiUrl
          },
          true
        )
      }

      let nextSecretStatus = secretStatus
      let copiedKey = false
      if (hasAiKey && window.meetingRelay?.secrets?.copy) {
        nextSecretStatus = await window.meetingRelay.secrets.copy('aiApiKey', 'asrApiKey')
        onSecretStatusChange(nextSecretStatus)
        setAsrKeyInput('')
        copiedKey = Boolean(nextSecretStatus?.hasAsrApiKey)
      }

      if (usableAiUrl && copiedKey) {
        toast.success(ui(locale, 'settings.reusedAiToast'))
      } else if (usableAiUrl) {
        toast.success(ui(locale, 'settings.reusedAiUrlOnlyToast'))
      } else if (copiedKey) {
        toast.success(ui(locale, 'settings.reusedAiKeyOnlyToast'))
      }

      const effectiveUrl = usableAiUrl || asrBaseUrl.trim()
      if (effectiveUrl && !effectiveUrl.includes('example.com')) {
        const effectiveHasKey = Boolean(nextSecretStatus?.hasAsrApiKey)
        lastAutoFetchAsrKeyRef.current = `${nextProtocol}|${effectiveUrl}|${effectiveHasKey ? '1' : '0'}`
        void handleFetchAsrModels({
          protocol: nextProtocol,
          baseUrl: effectiveUrl,
          apiKey: '',
          silent: true
        })
      }
    } catch (err) {
      toast.error(getErrorMessage(err))
    } finally {
      setReusingAiForAsr(false)
    }
  }

  // --- Connection Tests ---
  const handleTestAsr = async () => {
    setTestingAsr(true)
    setAsrTestResult(null)
    try {
      // Persist URL/Model edits first so config stays aligned
      if (asrBaseUrl.trim() !== config.asr.baseUrl || asrModel.trim() !== config.asr.model) {
        await patchAsr({ baseUrl: asrBaseUrl.trim(), model: asrModel.trim() }, true)
      }
      const res = await window.meetingRelay.pipeline.testAsr({
        protocol: config.asr.protocol,
        baseUrl: asrBaseUrl.trim(),
        model: asrModel.trim(),
        apiKey: asrKeyInput.trim() || undefined
      })
      setAsrTestResult(res)
      if (res.ok) {
        toast.success(ui(locale, 'settings.testOk', { ms: res.latencyMs }))
      } else {
        toast.error(res.message)
      }
    } catch (err) {
      const msg = getErrorMessage(err)
      setAsrTestResult({ ok: false, latencyMs: 0, message: msg })
      toast.error(msg)
    } finally {
      setTestingAsr(false)
    }
  }

  const handleTestAi = async () => {
    setTestingAi(true)
    setAiTestResult(null)
    try {
      if (aiBaseUrl.trim() !== config.ai.baseUrl || aiModel.trim() !== config.ai.model) {
        await patchAi({ baseUrl: aiBaseUrl.trim(), model: aiModel.trim() }, true)
      }
      const res = await window.meetingRelay.pipeline.testAi({
        provider: config.ai.provider,
        baseUrl: aiBaseUrl.trim(),
        model: aiModel.trim(),
        apiKey: aiKeyInput.trim() || undefined
      })
      setAiTestResult(res)
      if (res.ok) {
        toast.success(ui(locale, 'settings.testOk', { ms: res.latencyMs }))
      } else {
        toast.error(res.message)
      }
    } catch (err) {
      const msg = getErrorMessage(err)
      setAiTestResult({ ok: false, latencyMs: 0, message: msg })
      toast.error(msg)
    } finally {
      setTestingAi(false)
    }
  }

  // --- Templates Handlers ---
  const handleSaveTemplate = async (input: SummaryTemplateInput) => {
    setSavingTemplate(true)
    try {
      const saved = await window.meetingRelay.templates.save(input)
      const exists = templates.some((tpl) => tpl.id === saved.id)
      const next = exists
        ? templates.map((tpl) => (tpl.id === saved.id ? saved : tpl))
        : [...templates, saved]
      onTemplatesChange(next)
      setTemplateModalOpen(false)
      toast.success(ui(locale, 'settings.templateSaved'))
    } catch (err) {
      toast.error(getErrorMessage(err))
    } finally {
      setSavingTemplate(false)
    }
  }

  const handleDeleteTemplate = async () => {
    if (!deletingTemplate) return
    try {
      await window.meetingRelay.templates.delete(deletingTemplate.id)
      onTemplatesChange(templates.filter((tpl) => tpl.id !== deletingTemplate.id))
      toast.success(ui(locale, 'settings.templateDeleted'))
    } catch (err) {
      toast.error(getErrorMessage(err))
    } finally {
      setDeletingTemplate(null)
    }
  }

  const handleResetBuiltInTemplates = async () => {
    setResettingTemplates(true)
    try {
      const fresh = await window.meetingRelay.templates.resetBuiltIns()
      onTemplatesChange(fresh)
      toast.success(ui(locale, 'settings.templatesReset'))
    } catch (err) {
      toast.error(getErrorMessage(err))
    } finally {
      setResettingTemplates(false)
    }
  }

  const openExternal = async (url: string) => {
    try {
      await window.meetingRelay.app.openExternal(url)
    } catch (err) {
      toast.error(getErrorMessage(err))
    }
  }

  const activeAsrPreset = getAsrPreset(config.asr.provider)
  const activeAiPreset = getAiPreset(config.ai.presetId)
  const asrReady =
    activeAsrPreset?.requiresApiKey === false || Boolean(secretStatus?.hasAsrApiKey)
  const aiReady =
    activeAiPreset?.requiresApiKey === false || Boolean(secretStatus?.hasAiApiKey)
  const feishuConfig = config.integrations?.feishu ?? {
    enabled: false,
    appId: '',
    defaultFolderToken: '',
    webhookUrl: '',
    defaultTarget: 'cloud-doc' as FeishuShareTarget
  }

  const navSections: Array<{
    id: SettingsTabId
    testId: string
    label: string
    icon: typeof Radio
    statusDot?: 'ready' | 'warn' | 'muted'
  }> = [
    {
      id: 'detection',
      testId: 'settings-tab-detection',
      label: t(locale, 'settings.tabDetection'),
      icon: Radio
    },
    {
      id: 'audio',
      testId: 'settings-tab-audio',
      label: t(locale, 'settings.tabAudio'),
      icon: HardDrive
    },
    {
      id: 'asr',
      testId: 'settings-tab-asr',
      label: t(locale, 'settings.tabAsr'),
      icon: Mic,
      statusDot: secretStatus ? (asrReady ? 'ready' : 'warn') : undefined
    },
    {
      id: 'ai',
      testId: 'settings-tab-ai',
      label: t(locale, 'settings.tabAi'),
      icon: Sparkles,
      statusDot: secretStatus ? (aiReady ? 'ready' : 'warn') : undefined
    },
    {
      id: 'integrations',
      testId: 'settings-tab-integrations',
      label: t(locale, 'settings.tabIntegrations'),
      icon: Share2,
      statusDot: feishuConfig.enabled ? 'ready' : 'muted'
    },
    {
      id: 'general',
      testId: 'settings-tab-general',
      label: t(locale, 'settings.tabGeneral'),
      icon: Sliders
    }
  ]

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 overflow-hidden bg-[#F7F8FA] dark:bg-[#0B0E14]">
      {/* Left Settings Sub-Navigation */}
      <aside className="flex w-[220px] shrink-0 flex-col border-r border-[#E6E9F0] bg-white px-3 py-5 dark:border-white/[0.07] dark:bg-[#10141F]">
        <h1 className="mb-4 px-2.5 text-[15px] font-semibold tracking-tight text-[#0F172A] dark:text-[#F3F4F6]">
          {ui(locale, 'settings.title')}
        </h1>
        <nav className="flex flex-col gap-1" aria-label="Settings sections">
          {navSections.map((sec) => {
            const Icon = sec.icon
            const isActive = activeTab === sec.id
            return (
              <button
                key={sec.id}
                type="button"
                data-testid={sec.testId}
                onClick={() => onSelectTab(sec.id)}
                className={`flex items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-[13px] font-medium transition-colors ${
                  isActive
                    ? 'bg-indigo-50/90 text-[#4338CA] dark:bg-indigo-500/15 dark:text-indigo-300'
                    : 'text-[#4B5563] hover:bg-[#F7F8FA] hover:text-[#0F172A] dark:text-[#9CA3AF] dark:hover:bg-[#1C202B] dark:hover:text-[#F3F4F6]'
                }`}
              >
                <span className="flex min-w-0 items-center gap-2.5">
                  <Icon
                    className={`h-4 w-4 shrink-0 ${
                      isActive ? 'text-[#4F46E5] dark:text-indigo-400' : 'text-[#94A3B8]'
                    }`}
                  />
                  <span className="truncate">{sec.label}</span>
                </span>
                {sec.statusDot && (
                  <span
                    className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                      sec.statusDot === 'ready'
                        ? 'bg-emerald-500'
                        : sec.statusDot === 'warn'
                          ? 'bg-amber-400'
                          : 'bg-slate-300 dark:bg-slate-600'
                    }`}
                  />
                )}
              </button>
            )
          })}
        </nav>
      </aside>

      {/* Right Scrollable Settings Form */}
      <div ref={rightScrollRef} className="min-h-0 min-w-0 flex-1 overflow-y-auto px-7 py-6">
        <div className="mx-auto flex max-w-3xl flex-col gap-6 pb-10">
          {/* ===================== 1. DETECTION ===================== */}
          {activeTab === 'detection' && (
            <>
              <div>
                <h2 className="text-[17px] font-semibold text-[#111827] dark:text-[#F3F4F6]">
                  {t(locale, 'settings.tabDetection')}
                </h2>
                <p className="mt-1 text-xs text-[#6B7280] dark:text-[#9CA3AF]">
                  {t(locale, 'settings.detectionMode')}
                </p>
              </div>

              {/* Global Mode Selector Cards */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                {(
                  [
                    {
                      id: 'auto' as RecordingMode,
                      title: t(locale, 'mode.auto'),
                      desc: ui(locale, 'settings.modeAutoDesc'),
                      icon: Zap
                    },
                    {
                      id: 'ask' as RecordingMode,
                      title: t(locale, 'mode.ask'),
                      desc: ui(locale, 'settings.modeAskDesc'),
                      icon: Radio
                    },
                    {
                      id: 'manual' as RecordingMode,
                      title: t(locale, 'mode.manual'),
                      desc: ui(locale, 'settings.modeManualDesc'),
                      icon: Mic
                    }
                  ] as const
                ).map((mode) => {
                  const Icon = mode.icon
                  const selected = config.recordingMode === mode.id
                  return (
                    <button
                      key={mode.id}
                      type="button"
                      onClick={() => void savePatch({ recordingMode: mode.id })}
                      className={`flex flex-col items-start rounded-2xl border p-4 text-left transition-all ${
                        selected
                          ? 'border-[#4F46E5] bg-indigo-50/40 ring-1 ring-indigo-500/20 dark:border-[#6366F1] dark:bg-indigo-500/10'
                          : 'border-[#ECEEF2] bg-white hover:border-[#D1D5DB] dark:border-[#252A36] dark:bg-[#161922] dark:hover:border-[#343B4D]'
                      }`}
                    >
                      <div className="flex w-full items-center justify-between">
                        <div
                          className={`flex h-8 w-8 items-center justify-center rounded-xl ${
                            selected
                              ? 'bg-[#4F46E5] text-white dark:bg-[#6366F1]'
                              : 'bg-[#F3F4F6] text-[#6B7280] dark:bg-[#1C202B] dark:text-[#9CA3AF]'
                          }`}
                        >
                          <Icon className="h-4 w-4" />
                        </div>
                        {selected && (
                          <CheckCircle2 className="h-4 w-4 text-[#4F46E5] dark:text-indigo-400" />
                        )}
                      </div>
                      <div className="mt-3 text-[13.5px] font-semibold text-[#111827] dark:text-[#F3F4F6]">
                        {mode.title}
                      </div>
                      <p className="mt-1 text-[11.5px] leading-relaxed text-[#6B7280] dark:text-[#9CA3AF]">
                        {mode.desc}
                      </p>
                    </button>
                  )
                })}
              </div>

              {/* Per-App Rules Table */}
              <div className="rounded-2xl border border-[#ECEEF2] bg-white shadow-xs dark:border-[#252A36] dark:bg-[#161922]">
                <div className="border-b border-[#ECEEF2] px-5 py-3.5 dark:border-[#252A36]">
                  <h3 className="text-[13.5px] font-semibold text-[#111827] dark:text-[#F3F4F6]">
                    {t(locale, 'settings.perAppRules')}
                  </h3>
                </div>
                <div className="divide-y divide-[#F1F3F5] dark:divide-[#1F2430]">
                  {MEETING_APP_PRESETS.map((preset) => {
                    const rule = config.detection.appRules?.[preset.id] ?? {
                      appId: preset.id,
                      enabled: true,
                      action: preset.defaultAction
                    }
                    return (
                      <div
                        key={preset.id}
                        className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <AppBadge
                              appId={preset.id}
                              appName={locale === 'zh-CN' ? preset.nameZh : preset.nameEn}
                              locale={locale}
                              size="sm"
                            />
                            <span className="text-[13px] font-medium text-[#111827] dark:text-[#F3F4F6]">
                              {locale === 'zh-CN' ? preset.nameZh : preset.nameEn}
                            </span>
                            {preset.id === 'wechat' && (
                              <span className="rounded-md bg-emerald-50 px-1.5 py-0.5 text-[10.5px] font-medium text-emerald-700 dark:bg-emerald-500/12 dark:text-emerald-300">
                                {ui(locale, 'settings.wechatHintBadge')}
                              </span>
                            )}
                          </div>
                          <p className="mt-1 text-xs text-[#6B7280] dark:text-[#9CA3AF]">
                            {locale === 'zh-CN' ? preset.descriptionZh : preset.descriptionEn}
                          </p>
                        </div>

                        <div className="flex shrink-0 items-center gap-3">
                          <select
                            value={rule.action}
                            disabled={!rule.enabled}
                            onChange={(e) => {
                              const nextAction = e.target.value as AppRuleAction
                              void patchDetection(
                                {
                                  appRules: {
                                    [preset.id]: {
                                      ...rule,
                                      action: nextAction
                                    }
                                  }
                                },
                                true
                              )
                            }}
                            className="rounded-lg border border-[#E5E7EB] bg-[#F8F9FB] px-2.5 py-1.5 text-xs font-medium text-[#111827] focus:border-indigo-400 focus:outline-none disabled:opacity-45 dark:border-[#252A36] dark:bg-[#0F1117] dark:text-[#F3F4F6]"
                          >
                            <option value="inherit">{ui(locale, 'settings.ruleInherit')}</option>
                            <option value="auto">{ui(locale, 'settings.ruleAuto')}</option>
                            <option value="ask">{ui(locale, 'settings.ruleAsk')}</option>
                            <option value="ignore">{ui(locale, 'settings.ruleIgnore')}</option>
                          </select>

                          <ToggleSwitch
                            checked={rule.enabled}
                            onChange={(nextEnabled) =>
                              void patchDetection(
                                {
                                  appRules: {
                                    [preset.id]: { ...rule, enabled: nextEnabled }
                                  }
                                },
                                true
                              )
                            }
                          />
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>

              {/* Custom Process Names */}
              <div className="rounded-2xl border border-[#ECEEF2] bg-white p-5 shadow-xs dark:border-[#252A36] dark:bg-[#161922]">
                <h3 className="text-[13.5px] font-semibold text-[#111827] dark:text-[#F3F4F6]">
                  {t(locale, 'settings.customProcesses')}
                </h3>
                <div className="mt-3 flex gap-2">
                  <input
                    type="text"
                    value={customProcInput}
                    onChange={(e) => setCustomProcInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        void handleAddCustomProcess()
                      }
                    }}
                    placeholder={ui(locale, 'settings.customProcPlaceholder')}
                    className="flex-1 rounded-xl border border-[#E5E7EB] bg-[#F8F9FB] px-3 py-2 text-xs text-[#111827] placeholder-[#9CA3AF] focus:border-indigo-400 focus:bg-white focus:outline-none dark:border-[#252A36] dark:bg-[#0F1117] dark:text-[#F3F4F6]"
                  />
                  <button
                    type="button"
                    onClick={() => void handleAddCustomProcess()}
                    className="inline-flex items-center gap-1 rounded-xl bg-[#4F46E5] px-3.5 py-2 text-xs font-medium text-white hover:bg-[#4338CA] dark:bg-[#6366F1] dark:hover:bg-[#818CF8]"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    <span>{t(locale, 'action.add')}</span>
                  </button>
                </div>

                <div className="mt-3 flex flex-wrap gap-1.5">
                  {(config.detection.customProcessNames ?? []).length === 0 ? (
                    <span className="text-xs text-[#9CA3AF]">
                      {ui(locale, 'settings.customProcEmpty')}
                    </span>
                  ) : (
                    config.detection.customProcessNames.map((proc) => (
                      <span
                        key={proc}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-[#E5E7EB] bg-[#F8F9FB] px-2.5 py-1 font-mono text-xs text-[#374151] dark:border-[#252A36] dark:bg-[#1C202B] dark:text-slate-200"
                      >
                        <span>{proc}</span>
                        <button
                          type="button"
                          onClick={() => void handleRemoveCustomProcess(proc)}
                          className="text-[#9CA3AF] hover:text-rose-500"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </span>
                    ))
                  )}
                </div>
              </div>

              {/* Collapsible Advanced Thresholds */}
              <div className="rounded-2xl border border-[#ECEEF2] bg-white shadow-xs dark:border-[#252A36] dark:bg-[#161922]">
                <button
                  type="button"
                  onClick={() => setShowAdvancedThresholds((v) => !v)}
                  className="flex w-full items-center justify-between px-5 py-3.5 text-left"
                >
                  <span className="text-[13.5px] font-semibold text-[#111827] dark:text-[#F3F4F6]">
                    {ui(locale, 'settings.advancedThresholds')}
                  </span>
                  {showAdvancedThresholds ? (
                    <ChevronDown className="h-4 w-4 text-[#6B7280]" />
                  ) : (
                    <ChevronRight className="h-4 w-4 text-[#6B7280]" />
                  )}
                </button>

                {showAdvancedThresholds && (
                  <div className="border-t border-[#ECEEF2] px-5 py-4 dark:border-[#252A36]">
                    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                      <div>
                        <label className="mb-1 block text-xs font-medium text-[#374151] dark:text-slate-300">
                          {ui(locale, 'settings.imGate')}
                        </label>
                        <BufferedNumberInput
                          min={1}
                          max={60}
                          fallback={5}
                          value={config.detection.imStartGateSec}
                          onCommit={(val) => void patchDetection({ imStartGateSec: Math.round(val) }, true)}
                          className="w-full rounded-xl border border-[#E5E7EB] bg-[#F8F9FB] px-3 py-1.5 font-mono text-xs tabular-nums dark:border-[#252A36] dark:bg-[#0F1117]"
                        />
                      </div>

                      <div>
                        <label className="mb-1 block text-xs font-medium text-[#374151] dark:text-slate-300">
                          {ui(locale, 'settings.wechatGate')}
                        </label>
                        <BufferedNumberInput
                          min={1}
                          max={60}
                          fallback={3}
                          value={config.detection.wechatStartGateSec}
                          onCommit={(val) =>
                            void patchDetection({ wechatStartGateSec: Math.round(val) }, true)
                          }
                          className="w-full rounded-xl border border-[#E5E7EB] bg-[#F8F9FB] px-3 py-1.5 font-mono text-xs tabular-nums dark:border-[#252A36] dark:bg-[#0F1117]"
                        />
                      </div>

                      <div>
                        <label className="mb-1 block text-xs font-medium text-[#374151] dark:text-slate-300">
                          {ui(locale, 'settings.dedicatedGate')}
                        </label>
                        <BufferedNumberInput
                          min={1}
                          max={60}
                          fallback={2}
                          value={config.detection.dedicatedStartGateSec}
                          onCommit={(val) =>
                            void patchDetection({ dedicatedStartGateSec: Math.round(val) }, true)
                          }
                          className="w-full rounded-xl border border-[#E5E7EB] bg-[#F8F9FB] px-3 py-1.5 font-mono text-xs tabular-nums dark:border-[#252A36] dark:bg-[#0F1117]"
                        />
                      </div>

                      <div>
                        <label className="mb-1 block text-xs font-medium text-[#374151] dark:text-slate-300">
                          {ui(locale, 'settings.stopDebounce')}
                        </label>
                        <BufferedNumberInput
                          min={5}
                          max={120}
                          fallback={15}
                          value={config.detection.stopDebounceSec}
                          onCommit={(val) =>
                            void patchDetection({ stopDebounceSec: Math.round(val) }, true)
                          }
                          className="w-full rounded-xl border border-[#E5E7EB] bg-[#F8F9FB] px-3 py-1.5 font-mono text-xs tabular-nums dark:border-[#252A36] dark:bg-[#0F1117]"
                        />
                      </div>

                      <div>
                        <label className="mb-1 block text-xs font-medium text-[#374151] dark:text-slate-300">
                          {ui(locale, 'settings.silenceAutoStop')}
                        </label>
                        <BufferedNumberInput
                          min={0}
                          max={120}
                          fallback={0}
                          value={config.detection.silenceAutoStopMinutes}
                          onCommit={(val) =>
                            void patchDetection({ silenceAutoStopMinutes: Math.round(val) }, true)
                          }
                          className="w-full rounded-xl border border-[#E5E7EB] bg-[#F8F9FB] px-3 py-1.5 font-mono text-xs tabular-nums dark:border-[#252A36] dark:bg-[#0F1117]"
                        />
                      </div>

                      <div>
                        <label className="mb-1 block text-xs font-medium text-[#374151] dark:text-slate-300">
                          {ui(locale, 'settings.browserGate')}
                        </label>
                        <BufferedNumberInput
                          min={1}
                          max={60}
                          fallback={4}
                          value={config.detection.browserStartGateSec}
                          onCommit={(val) =>
                            void patchDetection({ browserStartGateSec: Math.round(val) }, true)
                          }
                          className="w-full rounded-xl border border-[#E5E7EB] bg-[#F8F9FB] px-3 py-1.5 font-mono text-xs tabular-nums dark:border-[#252A36] dark:bg-[#0F1117]"
                        />
                      </div>

                      <div>
                        <label className="mb-1 block text-xs font-medium text-[#374151] dark:text-slate-300">
                          {ui(locale, 'settings.cooldownMinutes')}
                        </label>
                        <BufferedNumberInput
                          min={0}
                          max={120}
                          fallback={5}
                          value={config.detection.cooldownMinutes}
                          onCommit={(val) =>
                            void patchDetection({ cooldownMinutes: Math.round(val) }, true)
                          }
                          className="w-full rounded-xl border border-[#E5E7EB] bg-[#F8F9FB] px-3 py-1.5 font-mono text-xs tabular-nums dark:border-[#252A36] dark:bg-[#0F1117]"
                        />
                      </div>

                      <div>
                        <label className="mb-1 block text-xs font-medium text-[#374151] dark:text-slate-300">
                          {ui(locale, 'settings.minFreeDiskGb')}
                        </label>
                        <BufferedNumberInput
                          min={0.2}
                          step={0.5}
                          max={100}
                          fallback={1}
                          value={Number((config.detection.minFreeDiskMb / 1024).toFixed(1))}
                          onCommit={(gb) =>
                            void patchDetection({ minFreeDiskMb: Math.round(gb * 1024) }, true)
                          }
                          className="w-full rounded-xl border border-[#E5E7EB] bg-[#F8F9FB] px-3 py-1.5 font-mono text-xs tabular-nums dark:border-[#252A36] dark:bg-[#0F1117]"
                        />
                      </div>
                    </div>

                    <div className="mt-4 flex items-center justify-between rounded-xl border border-[#ECEEF2] bg-[#F8F9FB] px-4 py-3 dark:border-[#252A36] dark:bg-[#0F1117]">
                      <span className="text-xs font-medium text-[#374151] dark:text-slate-300">
                        {ui(locale, 'settings.detectMutedJoin')}
                      </span>
                      <ToggleSwitch
                        checked={config.detection.detectMutedJoin}
                        onChange={(next) => void patchDetection({ detectMutedJoin: next }, true)}
                      />
                    </div>
                  </div>
                )}
              </div>
            </>
          )}

          {/* ===================== 2. AUDIO & STORAGE ===================== */}
          {activeTab === 'audio' && (
            <>
              <div>
                <h2 className="text-[17px] font-semibold text-[#111827] dark:text-[#F3F4F6]">
                  {t(locale, 'settings.tabAudio')}
                </h2>
              </div>

              {/* Microphone Device & Capture Scope */}
              <div className="rounded-2xl border border-[#ECEEF2] bg-white p-5 shadow-xs dark:border-[#252A36] dark:bg-[#161922]">
                <div className="flex items-center justify-between gap-2">
                  <label className="text-[13.5px] font-semibold text-[#111827] dark:text-[#F3F4F6]">
                    {t(locale, 'settings.audioInput')}
                  </label>
                  <button
                    type="button"
                    disabled={loadingDevices}
                    onClick={() => void loadDevices()}
                    className="inline-flex items-center gap-1 rounded-lg border border-[#E5E7EB] bg-white px-2.5 py-1 text-xs font-medium text-[#4B5563] hover:bg-[#F8F9FB] dark:border-[#252A36] dark:bg-[#1C202B] dark:text-slate-300"
                  >
                    <RefreshCw className={`h-3 w-3 ${loadingDevices ? 'animate-spin' : ''}`} />
                    <span>{ui(locale, 'settings.refreshDevices')}</span>
                  </button>
                </div>

                <select
                  value={config.audio.micDeviceId}
                  onChange={(e) => void patchAudio({ micDeviceId: e.target.value })}
                  className="mt-2.5 w-full rounded-xl border border-[#E5E7EB] bg-[#F8F9FB] px-3 py-2 text-xs text-[#111827] focus:border-indigo-400 focus:bg-white focus:outline-none dark:border-[#252A36] dark:bg-[#0F1117] dark:text-[#F3F4F6]"
                >
                  <option value="default">{ui(locale, 'settings.defaultDevice')}</option>
                  {devices?.microphones.map((dev) => (
                    <option key={dev.id} value={dev.id}>
                      {dev.name} {dev.isDefault ? '★' : ''}
                    </option>
                  ))}
                </select>

                {devices && (
                  <div className="mt-2.5 flex flex-wrap items-center gap-2 text-[11.5px]">
                    <span className="rounded-md bg-[#F3F4F6] px-2 py-0.5 font-mono uppercase text-[#4B5563] dark:bg-[#1C202B] dark:text-slate-300">
                      {devices.audioBackend}
                    </span>
                    <span
                      className={`rounded-md px-2 py-0.5 font-medium ${
                        devices.supportsProcessLoopback
                          ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/12 dark:text-emerald-300'
                          : 'bg-amber-50 text-amber-700 dark:bg-amber-500/12 dark:text-amber-300'
                      }`}
                    >
                      {devices.supportsProcessLoopback
                        ? ui(locale, 'settings.loopbackSupported')
                        : ui(locale, 'settings.loopbackFallback')}
                    </span>
                  </div>
                )}

                <div className="mt-5">
                  <div className="mb-2 text-[13px] font-semibold text-[#111827] dark:text-[#F3F4F6]">
                    {t(locale, 'settings.audioScope')}
                  </div>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <button
                      type="button"
                      onClick={() => void patchAudio({ scope: 'auto' })}
                      className={`rounded-xl border p-3.5 text-left transition-all ${
                        config.audio.scope === 'auto' || config.audio.scope === 'app'
                          ? 'border-[#4F46E5] bg-indigo-50/40 dark:border-[#6366F1] dark:bg-indigo-500/10'
                          : 'border-[#ECEEF2] bg-[#F8F9FB] hover:border-[#D1D5DB] dark:border-[#252A36] dark:bg-[#0F1117]'
                      }`}
                    >
                      <div className="text-xs font-semibold text-[#111827] dark:text-[#F3F4F6]">
                        {ui(locale, 'settings.scopeAutoTitle')}
                      </div>
                      <p className="mt-1 text-[11.5px] leading-relaxed text-[#6B7280] dark:text-[#9CA3AF]">
                        {ui(locale, 'settings.scopeAutoDesc')}
                      </p>
                    </button>

                    <button
                      type="button"
                      onClick={() => void patchAudio({ scope: 'system' })}
                      className={`rounded-xl border p-3.5 text-left transition-all ${
                        config.audio.scope === 'system'
                          ? 'border-[#4F46E5] bg-indigo-50/40 dark:border-[#6366F1] dark:bg-indigo-500/10'
                          : 'border-[#ECEEF2] bg-[#F8F9FB] hover:border-[#D1D5DB] dark:border-[#252A36] dark:bg-[#0F1117]'
                      }`}
                    >
                      <div className="text-xs font-semibold text-[#111827] dark:text-[#F3F4F6]">
                        {ui(locale, 'settings.scopeSystemTitle')}
                      </div>
                      <p className="mt-1 text-[11.5px] leading-relaxed text-[#6B7280] dark:text-[#9CA3AF]">
                        {ui(locale, 'settings.scopeSystemDesc')}
                      </p>
                    </button>
                  </div>
                </div>
              </div>

              {/* Local Data Directory & Usage Stats */}
              <div className="rounded-2xl border border-[#ECEEF2] bg-white p-5 shadow-xs dark:border-[#252A36] dark:bg-[#161922]">
                <h3 className="text-[13.5px] font-semibold text-[#111827] dark:text-[#F3F4F6]">
                  {t(locale, 'settings.storageRoot')}
                </h3>
                <div className="mt-2.5 flex flex-wrap items-center gap-2">
                  <div className="min-w-0 flex-1 truncate rounded-xl border border-[#E5E7EB] bg-[#F8F9FB] px-3 py-2 font-mono text-xs text-[#374151] dark:border-[#252A36] dark:bg-[#0F1117] dark:text-slate-300">
                    {config.storageRoot ||
                      storageStats?.storageRoot ||
                      appInfo?.dataRoot ||
                      ui(locale, 'settings.defaultStorageLabel')}
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleChangeStorageDir()}
                    className="rounded-xl border border-[#E5E7EB] bg-white px-3 py-2 text-xs font-medium text-[#374151] hover:bg-[#F8F9FB] dark:border-[#252A36] dark:bg-[#1C202B] dark:text-slate-200"
                  >
                    {ui(locale, 'settings.changeDir')}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleOpenStorageDir()}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-[#E5E7EB] bg-white px-3 py-2 text-xs font-medium text-[#374151] hover:bg-[#F8F9FB] dark:border-[#252A36] dark:bg-[#1C202B] dark:text-slate-200"
                  >
                    <FolderOpen className="h-3.5 w-3.5" />
                    <span>{t(locale, 'action.openFolder')}</span>
                  </button>
                </div>

                <div className="mt-2.5 flex items-center gap-2 rounded-xl border border-[#E6EAF2] bg-[#F8F9FC] px-3 py-2 text-[11.5px] text-[#4B5563] dark:border-white/[0.07] dark:bg-[#0B0E15] dark:text-slate-400">
                  <FolderOpen className="h-3.5 w-3.5 shrink-0 text-indigo-500 dark:text-indigo-400" />
                  <span>{ui(locale, 'settings.storageLayoutHint')}</span>
                </div>

                {config.storageRoot &&
                  appInfo?.dataRoot &&
                  config.storageRoot !== appInfo.dataRoot && (
                    <div className="mt-2.5 flex items-center gap-2 rounded-xl border border-indigo-200/80 bg-indigo-50/70 px-3 py-2 text-xs text-[#4338CA] dark:border-indigo-500/30 dark:bg-indigo-500/12 dark:text-indigo-300">
                      <Info className="h-3.5 w-3.5 shrink-0" />
                      <span>{ui(locale, 'settings.storageRestartNotice')}</span>
                    </div>
                  )}

                {/* Usage Breakdown Grid */}
                <div className="mt-5">
                  <div className="mb-2.5 flex items-center justify-between">
                    <span className="text-xs font-semibold text-[#374151] dark:text-slate-300">
                      {ui(locale, 'settings.storageOverview')}
                    </span>
                    <button
                      type="button"
                      disabled={loadingStorage}
                      onClick={() => void loadStorageStats()}
                      className="text-xs text-indigo-600 hover:underline dark:text-indigo-400"
                    >
                      {loadingStorage ? '...' : ui(locale, 'settings.refresh')}
                    </button>
                  </div>

                  <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                    {[
                      {
                        label: ui(locale, 'settings.statMeetings'),
                        value: storageStats ? String(storageStats.totalMeetings) : '—'
                      },
                      {
                        label: ui(locale, 'settings.statAudio'),
                        value: storageStats ? formatBytes(storageStats.totalAudioBytes) : '—'
                      },
                      {
                        label: ui(locale, 'settings.statDb'),
                        value: storageStats ? formatBytes(storageStats.totalDbBytes) : '—'
                      },
                      {
                        label: ui(locale, 'settings.statFree'),
                        value: storageStats ? formatBytes(storageStats.freeDiskBytes) : '—'
                      }
                    ].map((stat) => (
                      <div
                        key={stat.label}
                        className="rounded-xl border border-[#ECEEF2] bg-[#F8F9FB] px-3.5 py-2.5 dark:border-[#252A36] dark:bg-[#0F1117]"
                      >
                        <div className="text-[11px] text-[#6B7280] dark:text-[#9CA3AF]">
                          {stat.label}
                        </div>
                        <div className="mt-1 font-mono text-[14px] font-semibold text-[#111827] tabular-nums dark:text-[#F3F4F6]">
                          {stat.value}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Audio Retention Policy */}
                <div className="mt-5 border-t border-[#ECEEF2] pt-4 dark:border-[#252A36]">
                  <h4 className="text-[13px] font-semibold text-[#111827] dark:text-[#F3F4F6]">
                    {t(locale, 'settings.audioRetention')}
                  </h4>
                  <div className="mt-2.5 flex flex-col gap-2.5">
                    <label className="flex items-center gap-2.5 text-xs text-[#374151] dark:text-slate-300">
                      <input
                        type="radio"
                        name="retentionMode"
                        checked={config.audio.retentionMode === 'keep'}
                        onChange={() => void patchAudio({ retentionMode: 'keep' })}
                        className="accent-[#4F46E5]"
                      />
                      <span>{ui(locale, 'settings.retentionKeep')}</span>
                    </label>
                    <label className="flex flex-wrap items-center gap-2.5 text-xs text-[#374151] dark:text-slate-300">
                      <input
                        type="radio"
                        name="retentionMode"
                        checked={config.audio.retentionMode === 'auto-delete'}
                        onChange={() => void patchAudio({ retentionMode: 'auto-delete' })}
                        className="accent-[#4F46E5]"
                      />
                      <span>{ui(locale, 'settings.retentionAutoDelete')}</span>
                    </label>

                    {config.audio.retentionMode === 'auto-delete' && (
                      <div className="mt-1 ml-6 flex flex-wrap items-center gap-3">
                        <div className="flex items-center gap-2">
                          <span className="text-xs text-[#6B7280] dark:text-[#9CA3AF]">
                            {ui(locale, 'settings.retentionDaysLabel')}
                          </span>
                          <BufferedNumberInput
                            min={1}
                            max={3650}
                            fallback={30}
                            value={config.audio.retentionDays}
                            onCommit={(days) =>
                              void patchAudio({ retentionDays: Math.round(days) }, true)
                            }
                            className="w-20 rounded-lg border border-[#E5E7EB] bg-[#F8F9FB] px-2.5 py-1 font-mono text-xs tabular-nums dark:border-[#252A36] dark:bg-[#0F1117]"
                          />
                        </div>

                        <button
                          type="button"
                          disabled={cleaningRetention}
                          onClick={() => void handleRunRetentionCleanup()}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-[#E5E7EB] bg-white px-3 py-1.5 text-xs font-medium text-[#374151] hover:bg-[#F8F9FB] disabled:opacity-50 dark:border-[#252A36] dark:bg-[#1C202B] dark:text-slate-200"
                        >
                          {cleaningRetention && <Loader2 className="h-3 w-3 animate-spin" />}
                          <span>{ui(locale, 'settings.runCleanupNow')}</span>
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </>
          )}

          {/* ===================== 3. TRANSCRIPTION API (ASR) ===================== */}
          {activeTab === 'asr' && (
            <>
              <div>
                <h2 className="text-[17px] font-semibold text-[#111827] dark:text-[#F3F4F6]">
                  {t(locale, 'settings.tabAsr')}
                </h2>
              </div>

              <div className="mr-card rounded-2xl p-5">
                {/* Provider Preset Pills */}
                <div className="text-xs font-semibold text-[#374151] dark:text-slate-300">
                  {ui(locale, 'settings.providerPreset')}
                </div>
                <div className="mt-2.5 flex flex-wrap gap-2">
                  {ASR_PROVIDER_PRESETS.map((preset) => {
                    const active = config.asr.provider === preset.id
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        onClick={() => {
                          setAsrBaseUrl(preset.baseUrl)
                          setAsrModel(preset.defaultModel)
                          setAsrTestResult(null)
                          setFetchedAsrModels([])
                          setAsrModelsError(null)
                          void patchAsr({
                            provider: preset.id,
                            protocol: preset.protocol,
                            baseUrl: preset.baseUrl,
                            model: preset.defaultModel,
                            requestVerboseJson: preset.supportsVerboseJson,
                            enableDiarization: preset.supportsDiarization ?? config.asr.enableDiarization
                          })
                        }}
                        className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-medium transition-all ${
                          active
                            ? 'border-[#4F46E5] bg-indigo-50 text-[#4338CA] shadow-2xs dark:border-[#6366F1] dark:bg-indigo-500/18 dark:text-indigo-200'
                            : 'border-[#E2E5EC] bg-[#F8F9FC] text-[#4B5563] hover:border-slate-300 hover:bg-white dark:border-white/[0.08] dark:bg-[#0B0E15] dark:text-[#9CA3AF] dark:hover:bg-[#191E2D]'
                        }`}
                      >
                        <span>{locale === 'zh-CN' ? preset.nameZh : preset.nameEn}</span>
                        {preset.recommended && (
                          <span className="rounded-md bg-indigo-600/12 px-1.5 py-0.25 text-[10px] font-semibold text-[#4F46E5] dark:bg-indigo-400/20 dark:text-indigo-300">
                            {ui(locale, 'settings.recommendedBadge')}
                          </span>
                        )}
                      </button>
                    )
                  })}
                </div>
                {activeAsrPreset && (
                  <p className="mt-2.5 rounded-xl border border-[#EBEEF5] bg-[#F8F9FC] px-3 py-2 text-xs leading-relaxed text-[#64748B] dark:border-white/[0.06] dark:bg-[#0B0E15] dark:text-[#94A3B8]">
                    {locale === 'zh-CN' ? activeAsrPreset.notesZh : activeAsrPreset.notesEn}
                  </p>
                )}

                {/* Core Setup: Base URL (+ One-Click Reuse AI), API Key, Model */}
                <div className="mt-5 grid grid-cols-1 gap-4">
                  <div>
                    <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
                      <label className="text-xs font-medium text-[#374151] dark:text-slate-300">
                        {ui(locale, 'settings.baseUrl')}
                      </label>
                      {canReuseAiForAsr && (
                        <button
                          type="button"
                          data-testid="asr-reuse-ai-btn"
                          disabled={reusingAiForAsr}
                          onClick={() => void handleReuseAiForAsr()}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200/80 bg-indigo-50/70 px-2.5 py-1 text-[11.5px] font-medium text-[#4338CA] transition-all hover:border-indigo-300 hover:bg-indigo-100/80 disabled:opacity-55 dark:border-indigo-500/30 dark:bg-indigo-500/12 dark:text-indigo-300 dark:hover:bg-indigo-500/20"
                        >
                          {reusingAiForAsr ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <Copy className="h-3 w-3" />
                          )}
                          <span>
                            {reusingAiForAsr
                              ? ui(locale, 'settings.reusingAiForAsr')
                              : ui(locale, 'settings.reuseAiForAsr')}
                          </span>
                        </button>
                      )}
                    </div>
                    <input
                      type="url"
                      value={asrBaseUrl}
                      onChange={(e) => setAsrBaseUrl(e.target.value)}
                      onBlur={() => {
                        if (asrBaseUrl.trim() !== config.asr.baseUrl) {
                          void patchAsr({ baseUrl: asrBaseUrl.trim() }, true)
                        }
                      }}
                      placeholder={ui(locale, 'settings.asrBaseUrlPlaceholder')}
                      className="w-full rounded-xl border border-[#E2E5EC] bg-[#F8F9FC] px-3 py-2 font-mono text-xs text-[#111827] placeholder-[#9CA3AF] focus:border-indigo-400 focus:bg-white focus:ring-2 focus:ring-indigo-500/15 focus:outline-none dark:border-white/[0.08] dark:bg-[#0B0E15] dark:text-[#F3F4F6]"
                    />
                  </div>

                  {/* Masked API Key */}
                  <div>
                    <div className="mb-1 flex items-center justify-between gap-2">
                      <label className="text-xs font-medium text-[#374151] dark:text-slate-300">
                        {ui(locale, 'settings.apiKey')}
                      </label>
                      <span
                        className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium ${
                          secretStatus?.hasAsrApiKey
                            ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/12 dark:text-emerald-300'
                            : 'bg-slate-100 text-[#6B7280] dark:bg-[#1C202B] dark:text-[#9CA3AF]'
                        }`}
                      >
                        <Key className="h-3 w-3" />
                        {secretStatus?.hasAsrApiKey
                          ? t(locale, 'settings.apiKeyConfigured')
                          : t(locale, 'settings.apiKeyNotConfigured')}
                      </span>
                    </div>
                    <div className="flex gap-2">
                      <div className="relative flex-1">
                        <input
                          type={showAsrKey ? 'text' : 'password'}
                          value={asrKeyInput}
                          onChange={(e) => setAsrKeyInput(e.target.value)}
                          placeholder={
                            activeAsrPreset?.requiresApiKey === false
                              ? ui(locale, 'settings.apiKeyOptional')
                              : ui(locale, 'settings.apiKeyPlaceholder')
                          }
                          className="w-full rounded-xl border border-[#E2E5EC] bg-[#F8F9FC] py-2 pr-9 pl-3 font-mono text-xs text-[#111827] placeholder-[#9CA3AF] focus:border-indigo-400 focus:bg-white focus:ring-2 focus:ring-indigo-500/15 focus:outline-none dark:border-white/[0.08] dark:bg-[#0B0E15] dark:text-[#F3F4F6]"
                        />
                        <button
                          type="button"
                          onClick={() => setShowAsrKey((v) => !v)}
                          className="absolute top-1/2 right-2.5 -translate-y-1/2 text-[#9CA3AF] hover:text-[#374151] dark:hover:text-slate-200"
                        >
                          {showAsrKey ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                        </button>
                      </div>
                      <button
                        type="button"
                        disabled={!asrKeyInput.trim() || savingAsrKey}
                        onClick={() => void handleSaveSecret('asrApiKey')}
                        className="mr-btn-primary rounded-xl px-3.5 py-2 text-xs font-medium text-white disabled:opacity-45"
                      >
                        {ui(locale, 'settings.saveKey')}
                      </button>
                      {secretStatus?.hasAsrApiKey && (
                        <button
                          type="button"
                          disabled={savingAsrKey}
                          onClick={() => void handleDeleteSecret('asrApiKey')}
                          className="rounded-xl border border-[#E2E5EC] bg-white px-3 py-2 text-xs font-medium text-rose-600 hover:bg-rose-50 dark:border-white/[0.08] dark:bg-[#191E2D] dark:text-rose-400"
                        >
                          {ui(locale, 'settings.clearKey')}
                        </button>
                      )}
                    </div>
                    <p className="mt-1 text-[11px] text-[#6B7280] dark:text-[#9CA3AF]">
                      {ui(locale, 'settings.apiKeySavedHint')}
                    </p>
                  </div>

                  {/* Model Picker with Auto-Fetch & Search */}
                  <ModelPicker
                    locale={locale}
                    label={ui(locale, 'settings.modelName')}
                    value={asrModel}
                    onChange={setAsrModel}
                    onCommit={(nextModel) => {
                      if (nextModel !== config.asr.model) {
                        void patchAsr({ model: nextModel }, true)
                      }
                    }}
                    fetchedModels={fetchedAsrModels}
                    suggestedModels={activeAsrPreset?.suggestedModels ?? []}
                    loading={fetchingAsrModels}
                    fetchError={asrModelsError}
                    onFetchModels={() => void handleFetchAsrModels()}
                    recommendedModelId={
                      activeAsrPreset?.recommended ? activeAsrPreset.defaultModel : undefined
                    }
                    autoOpenNonce={asrDropdownNonce}
                    testIdPrefix="asr"
                  />

                  {/* Essential Business Controls: Language + 2 Key Toggles */}
                  <div className="pt-1">
                    <label className="mb-1 block text-xs font-medium text-[#374151] dark:text-slate-300">
                      {ui(locale, 'settings.language')}
                    </label>
                    <select
                      value={config.asr.language}
                      onChange={(e) => void patchAsr({ language: e.target.value }, true)}
                      className="w-full rounded-xl border border-[#E2E5EC] bg-[#F8F9FC] px-3 py-2 text-xs text-[#111827] focus:border-indigo-400 focus:bg-white focus:outline-none sm:max-w-xs dark:border-white/[0.08] dark:bg-[#0B0E15] dark:text-[#F3F4F6]"
                    >
                      <option value="auto">{ui(locale, 'settings.langAuto')}</option>
                      <option value="zh">{ui(locale, 'settings.langZh')}</option>
                      <option value="en">{ui(locale, 'settings.langEn')}</option>
                      <option value="ja">{ui(locale, 'settings.langJa')}</option>
                      <option value="ko">{ui(locale, 'settings.langKo')}</option>
                    </select>
                  </div>
                </div>

                {/* Essential Toggles: Auto-Transcribe & Speaker Diarization */}
                <div className="mt-4 divide-y divide-[#EBEEF5] rounded-xl border border-[#E6EAF2] bg-[#F8F9FC]/80 dark:divide-white/[0.06] dark:border-white/[0.07] dark:bg-[#0B0E15]">
                  <div className="flex items-center justify-between gap-3 px-4 py-3 text-xs text-[#374151] dark:text-slate-300">
                    <span>{ui(locale, 'settings.autoTranscribe')}</span>
                    <ToggleSwitch
                      checked={config.asr.autoTranscribe}
                      onChange={(v) => void patchAsr({ autoTranscribe: v }, true)}
                    />
                  </div>
                  <div className="flex items-start justify-between gap-4 px-4 py-3 text-xs text-[#374151] dark:text-slate-300">
                    <div className="min-w-0">
                      <div>{ui(locale, 'settings.enableDiarization')}</div>
                      <div className="mt-0.5 text-[11px] leading-relaxed text-[#64748B] dark:text-[#94A3B8]">
                        {ui(locale, 'settings.enableDiarizationHint')}
                      </div>
                    </div>
                    <div className="pt-0.5">
                      <ToggleSwitch
                        checked={config.asr.enableDiarization}
                        onChange={(v) => void patchAsr({ enableDiarization: v }, true)}
                      />
                    </div>
                  </div>
                </div>

                {/* Test Connection Row + Detected Capability Badges */}
                <div className="mt-5">
                  <div className="flex flex-wrap items-center gap-3">
                    <button
                      type="button"
                      disabled={testingAsr}
                      onClick={() => void handleTestAsr()}
                      className="mr-btn-primary inline-flex items-center gap-2 rounded-xl px-4 py-2 text-xs font-semibold text-white transition-all active:scale-[0.98] disabled:opacity-50"
                    >
                      {testingAsr ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Zap className="h-3.5 w-3.5" />
                      )}
                      <span>
                        {testingAsr
                          ? ui(locale, 'settings.testing')
                          : t(locale, 'action.testConnection')}
                      </span>
                    </button>

                    {asrTestResult?.ok && (
                      <div className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-xs font-medium text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/12 dark:text-emerald-300">
                        <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                        <span>{ui(locale, 'settings.testOk', { ms: asrTestResult.latencyMs })}</span>
                      </div>
                    )}
                  </div>

                  {/* Capability Badges on Successful Connection Test */}
                  {asrTestResult?.ok && asrTestResult.capabilities && (
                    <div
                      data-testid="asr-capability-badges"
                      className="mt-2.5 flex flex-wrap items-center gap-1.5"
                    >
                      {asrTestResult.capabilities.protocol && (
                        <span className="inline-flex items-center gap-1 rounded-full border border-indigo-200/80 bg-indigo-50/80 px-2.5 py-0.5 text-[11px] font-medium text-[#4338CA] dark:border-indigo-500/30 dark:bg-indigo-500/15 dark:text-indigo-200">
                          {asrTestResult.capabilities.protocol === 'gemini'
                            ? ui(locale, 'settings.capProtocolGemini')
                            : ui(locale, 'settings.capProtocolOpenai')}
                        </span>
                      )}
                      {asrTestResult.capabilities.supportsAsyncMeetings && (
                        <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200/80 bg-emerald-50/80 px-2.5 py-0.5 text-[11px] font-medium text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/15 dark:text-emerald-300">
                          <Check className="h-3 w-3" />
                          {ui(locale, 'settings.capAsyncMeetings')}
                        </span>
                      )}
                      {asrTestResult.capabilities.supportsDiarization && (
                        <span className="inline-flex items-center gap-1 rounded-full border border-sky-200/80 bg-sky-50/80 px-2.5 py-0.5 text-[11px] font-medium text-sky-700 dark:border-sky-500/30 dark:bg-sky-500/15 dark:text-sky-300">
                          {ui(locale, 'settings.capDiarization')}
                        </span>
                      )}
                      {asrTestResult.capabilities.supportsVerboseJson && (
                        <span className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-slate-50 px-2.5 py-0.5 text-[11px] font-medium text-[#475569] dark:border-white/[0.1] dark:bg-[#191E2D] dark:text-slate-300">
                          {ui(locale, 'settings.capVerboseJson')}
                        </span>
                      )}
                      {typeof asrTestResult.capabilities.maxSyncChunkSec === 'number' &&
                        asrTestResult.capabilities.maxSyncChunkSec > 0 && (
                          <span className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-slate-50 px-2.5 py-0.5 font-mono text-[11px] font-medium text-[#475569] dark:border-white/[0.1] dark:bg-[#191E2D] dark:text-slate-300">
                            {ui(locale, 'settings.capMaxSyncChunk', {
                              sec: asrTestResult.capabilities.maxSyncChunkSec
                            })}
                          </span>
                        )}
                      <span className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-slate-50 px-2.5 py-0.5 text-[11px] font-medium text-[#475569] dark:border-white/[0.1] dark:bg-[#191E2D] dark:text-slate-300">
                        {(config.asr.concurrency ?? 0) === 0
                          ? ui(locale, 'settings.capAdaptiveConcurrency')
                          : ui(locale, 'settings.capFixedConcurrency', {
                              n: config.asr.concurrency
                            })}
                      </span>
                    </div>
                  )}

                  {/* Full Error Message on Failed Connection Test */}
                  {asrTestResult && !asrTestResult.ok && (
                    <div className="mt-3 flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs leading-relaxed text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/12 dark:text-rose-300">
                      <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                      <div className="min-w-0 flex-1 break-words whitespace-pre-wrap">
                        <div className="font-medium">{asrTestResult.message}</div>
                        {asrTestResult.detail &&
                          !asrTestResult.message.includes(asrTestResult.detail) && (
                            <div className="mt-1 font-mono text-[11px] opacity-85">
                              {asrTestResult.detail}
                            </div>
                          )}
                      </div>
                    </div>
                  )}
                </div>
              </div>

              {/* Collapsible Advanced Compatibility Panel (Collapsed by Default) */}
              <div className="mr-card rounded-2xl">
                <button
                  type="button"
                  data-testid="asr-advanced-toggle"
                  aria-expanded={showAdvancedAsr}
                  onClick={() => setShowAdvancedAsr((v) => !v)}
                  className="flex w-full items-center justify-between gap-3 px-5 py-3.5 text-left"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <Sliders className="h-4 w-4 shrink-0 text-[#64748B] dark:text-[#94A3B8]" />
                    <div className="min-w-0">
                      <div className="text-[13.5px] font-semibold text-[#111827] dark:text-[#F3F4F6]">
                        {ui(locale, 'settings.asrAdvancedTitle')}
                      </div>
                      <div className="mt-0.5 truncate text-[11.5px] text-[#6B7280] dark:text-[#9CA3AF]">
                        {ui(locale, 'settings.asrAdvancedSubtitle')}
                      </div>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <span className="hidden rounded-lg bg-[#F3F4F6] px-2 py-0.5 font-mono text-[11px] text-[#64748B] sm:inline-block dark:bg-[#1C202B] dark:text-slate-400">
                      {config.asr.protocol} · {config.asr.asyncMode ?? 'auto'} ·{' '}
                      {config.asr.chunkSeconds}s
                    </span>
                    {showAdvancedAsr ? (
                      <ChevronDown className="h-4 w-4 text-[#6B7280]" />
                    ) : (
                      <ChevronRight className="h-4 w-4 text-[#6B7280]" />
                    )}
                  </div>
                </button>

                {showAdvancedAsr && (
                  <div className="space-y-4 border-t border-[#ECEEF2] px-5 py-4 dark:border-white/[0.07]">
                    {/* Protocol Selector */}
                    <div>
                      <label className="mb-1.5 block text-xs font-medium text-[#374151] dark:text-slate-300">
                        {ui(locale, 'settings.asrProtocol')}
                      </label>
                      <div className="inline-flex flex-wrap rounded-xl border border-[#E6EAF2] bg-[#F5F7FB] p-0.5 text-xs dark:border-white/[0.08] dark:bg-[#0B0E15]">
                        {(
                          [
                            {
                              id: 'auto' as AsrProtocolType,
                              label: ui(locale, 'settings.protocolAuto')
                            },
                            {
                              id: 'openai' as AsrProtocolType,
                              label: ui(locale, 'settings.protocolOpenaiShort')
                            },
                            {
                              id: 'gemini' as AsrProtocolType,
                              label: ui(locale, 'settings.protocolGeminiShort')
                            }
                          ] as const
                        ).map((proto) => (
                          <button
                            key={proto.id}
                            type="button"
                            data-testid={`asr-protocol-${proto.id}`}
                            onClick={() => {
                              setFetchedAsrModels([])
                              setAsrModelsError(null)
                              setAsrTestResult(null)
                              void patchAsr({ protocol: proto.id }, true)
                            }}
                            className={`rounded-lg px-3 py-1.5 font-medium transition-all ${
                              config.asr.protocol === proto.id
                                ? 'bg-white text-[#4338CA] shadow-xs dark:bg-[#1A2032] dark:text-indigo-300'
                                : 'text-[#6B7280] hover:text-[#111827] dark:text-[#9CA3AF] dark:hover:text-slate-200'
                            }`}
                          >
                            {proto.label}
                          </button>
                        ))}
                      </div>
                    </div>

                    {/* Long-Audio Mode */}
                    <div>
                      <label className="mb-1.5 block text-xs font-medium text-[#374151] dark:text-slate-300">
                        {ui(locale, 'settings.asrAsyncMode')}
                      </label>
                      <div className="flex flex-col gap-1 rounded-xl border border-[#E6EAF2] bg-[#F5F7FB] p-1 text-xs dark:border-white/[0.08] dark:bg-[#0B0E15]">
                        {(
                          [
                            {
                              id: 'auto' as AsrAsyncMode,
                              label: ui(locale, 'settings.asrAsyncAuto')
                            },
                            {
                              id: 'always' as AsrAsyncMode,
                              label: ui(locale, 'settings.asrAsyncAlways')
                            },
                            {
                              id: 'off' as AsrAsyncMode,
                              label: ui(locale, 'settings.asrAsyncOff')
                            }
                          ] as const
                        ).map((mode) => {
                          const selected = (config.asr.asyncMode ?? 'auto') === mode.id
                          return (
                            <button
                              key={mode.id}
                              type="button"
                              data-testid={`asr-async-${mode.id}`}
                              onClick={() => void patchAsr({ asyncMode: mode.id }, true)}
                              className={`flex items-center justify-between gap-2 rounded-lg px-3 py-2 text-left font-medium transition-colors ${
                                selected
                                  ? 'bg-white text-[#4338CA] shadow-xs dark:bg-[#1A2032] dark:text-indigo-300'
                                  : 'text-[#6B7280] hover:text-[#111827] dark:text-[#9CA3AF] dark:hover:text-slate-200'
                              }`}
                            >
                              <span>{mode.label}</span>
                              {selected && <Check className="h-3.5 w-3.5 shrink-0" />}
                            </button>
                          )
                        })}
                      </div>
                      <p className="mt-1.5 text-[11px] leading-relaxed text-[#6B7280] dark:text-[#9CA3AF]">
                        {ui(locale, 'settings.asrAsyncHint')}
                      </p>
                    </div>

                    {/* Sync Chunk Duration & Max Concurrency */}
                    <div className="grid grid-cols-1 gap-4 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
                      <div>
                        <label className="mb-1 block text-xs font-medium text-[#374151] dark:text-slate-300">
                          {ui(locale, 'settings.syncChunkDuration')}
                        </label>
                        <BufferedNumberInput
                          min={15}
                          max={300}
                          step={5}
                          fallback={DEFAULT_ASR_CHUNK_SECONDS}
                          value={config.asr.chunkSeconds}
                          onCommit={(sec) =>
                            void patchAsr({ chunkSeconds: Math.round(sec) }, true)
                          }
                          className="w-full rounded-xl border border-[#E2E5EC] bg-[#F8F9FC] px-3 py-2 font-mono text-xs tabular-nums dark:border-white/[0.08] dark:bg-[#0B0E15]"
                        />
                        <p className="mt-1 text-[11px] leading-relaxed text-[#6B7280] dark:text-[#9CA3AF]">
                          {ui(locale, 'settings.syncChunkHint')}
                        </p>
                      </div>

                      <div>
                        <label className="mb-1 block text-xs font-medium text-[#374151] dark:text-slate-300">
                          {ui(locale, 'settings.asrMaxConcurrency')}
                        </label>
                        <select
                          value={String(config.asr.concurrency ?? 0)}
                          title={
                            (config.asr.concurrency ?? 0) === 0
                              ? ui(locale, 'settings.asrConcurrencyAuto')
                              : undefined
                          }
                          onChange={(e) =>
                            void patchAsr({ concurrency: Number(e.target.value) }, true)
                          }
                          className="w-full rounded-xl border border-[#E2E5EC] bg-[#F8F9FC] px-3 py-2 text-xs text-[#111827] dark:border-white/[0.08] dark:bg-[#0B0E15] dark:text-[#F3F4F6]"
                        >
                          <option value="0">{ui(locale, 'settings.asrConcurrencyAuto')}</option>
                          {[1, 2, 3, 4, 5, 6].map((n) => (
                            <option key={n} value={String(n)}>
                              {ui(locale, 'settings.asrConcurrencyFixed', { n })}
                            </option>
                          ))}
                        </select>
                        <p className="mt-1 text-[11px] leading-relaxed text-[#6B7280] dark:text-[#9CA3AF]">
                          {ui(locale, 'settings.asrConcurrencyHint')}
                        </p>
                      </div>
                    </div>

                    {/* Technical Post-Processing & Compatibility Toggles */}
                    <div className="divide-y divide-[#EBEEF5] rounded-xl border border-[#E6EAF2] bg-[#F8F9FC]/80 dark:divide-white/[0.06] dark:border-white/[0.07] dark:bg-[#0B0E15]">
                      {[
                        {
                          label: ui(locale, 'settings.requestWordTimestamps'),
                          checked: config.asr.requestVerboseJson,
                          onChange: (v: boolean) => void patchAsr({ requestVerboseJson: v }, true)
                        },
                        {
                          label: ui(locale, 'settings.enableCorpusPrompt'),
                          checked: config.asr.enableCorpusPrompt,
                          onChange: (v: boolean) => void patchAsr({ enableCorpusPrompt: v }, true)
                        },
                        {
                          label: ui(locale, 'settings.enablePostCorrection'),
                          checked: config.asr.enablePostCorrection,
                          onChange: (v: boolean) => void patchAsr({ enablePostCorrection: v }, true)
                        },
                        {
                          label: ui(locale, 'settings.enableCrossTrackDedup'),
                          checked: config.asr.enableCrossTrackDedup,
                          onChange: (v: boolean) =>
                            void patchAsr({ enableCrossTrackDedup: v }, true)
                        }
                      ].map((row) => (
                        <div
                          key={row.label}
                          className="flex items-center justify-between gap-3 px-4 py-3 text-xs text-[#374151] dark:text-slate-300"
                        >
                          <span>{row.label}</span>
                          <ToggleSwitch checked={row.checked} onChange={row.onChange} />
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </>
          )}

          {/* ===================== 4. AI SUMMARY & TEMPLATES ===================== */}
          {activeTab === 'ai' && (
            <>
              <div>
                <h2 className="text-[17px] font-semibold text-[#111827] dark:text-[#F3F4F6]">
                  {t(locale, 'settings.tabAi')}
                </h2>
              </div>

              {/* AI Provider Card */}
              <div className="mr-card rounded-2xl p-5">
                <div className="text-xs font-semibold text-[#374151] dark:text-slate-300">
                  {ui(locale, 'settings.providerPreset')}
                </div>
                <div className="mt-2.5 flex flex-wrap gap-2">
                  {AI_PROVIDER_PRESETS.map((preset) => {
                    const active = config.ai.presetId === preset.id
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        onClick={() => {
                          setAiBaseUrl(preset.baseUrl)
                          setAiModel(preset.defaultModel)
                          setAiTestResult(null)
                          setFetchedAiModels([])
                          setAiModelsError(null)
                          void patchAi({
                            presetId: preset.id,
                            provider: preset.provider,
                            baseUrl: preset.baseUrl,
                            model: preset.defaultModel
                          })
                        }}
                        className={`rounded-xl border px-3 py-1.5 text-xs font-medium transition-all ${
                          active
                            ? 'border-[#4F46E5] bg-indigo-50 text-[#4338CA] shadow-2xs dark:border-[#6366F1] dark:bg-indigo-500/18 dark:text-indigo-200'
                            : 'border-[#E2E5EC] bg-[#F8F9FC] text-[#4B5563] hover:border-slate-300 hover:bg-white dark:border-white/[0.08] dark:bg-[#0B0E15] dark:text-[#9CA3AF] dark:hover:bg-[#191E2D]'
                        }`}
                      >
                        {locale === 'zh-CN' ? preset.nameZh : preset.nameEn}
                      </button>
                    )
                  })}
                </div>
                {activeAiPreset && (
                  <p className="mt-2.5 rounded-xl border border-[#EBEEF5] bg-[#F8F9FC] px-3 py-2 text-xs leading-relaxed text-[#64748B] dark:border-white/[0.06] dark:bg-[#0B0E15] dark:text-[#94A3B8]">
                    {locale === 'zh-CN' ? activeAiPreset.notesZh : activeAiPreset.notesEn}
                  </p>
                )}

                <div className="mt-5 grid grid-cols-1 gap-4">
                  {/* Protocol selector (OpenAI / Anthropic / Google Gemini) */}
                  <div>
                    <label className="mb-1.5 block text-xs font-medium text-[#374151] dark:text-slate-300">
                      {ui(locale, 'settings.aiProtocol')}
                    </label>
                    <div className="inline-flex flex-wrap rounded-xl border border-[#E6EAF2] bg-[#F5F7FB] p-0.5 text-xs dark:border-white/[0.08] dark:bg-[#0B0E15]">
                      {(
                        [
                          { id: 'openai' as AiProviderType, label: ui(locale, 'settings.protocolOpenai') },
                          { id: 'anthropic' as AiProviderType, label: ui(locale, 'settings.protocolAnthropic') },
                          { id: 'gemini' as AiProviderType, label: ui(locale, 'settings.protocolGemini') }
                        ] as const
                      ).map((proto) => (
                        <button
                          key={proto.id}
                          type="button"
                          data-testid={`ai-protocol-${proto.id}`}
                          onClick={() => {
                            setFetchedAiModels([])
                            setAiModelsError(null)
                            void patchAi({ provider: proto.id }, true)
                          }}
                          className={`rounded-lg px-3 py-1.5 font-medium transition-all ${
                            config.ai.provider === proto.id
                              ? 'bg-white text-[#4338CA] shadow-xs dark:bg-[#1A2032] dark:text-indigo-300'
                              : 'text-[#6B7280] hover:text-[#111827] dark:text-[#9CA3AF] dark:hover:text-slate-200'
                          }`}
                        >
                          {proto.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Base URL */}
                  <div>
                    <label className="mb-1 block text-xs font-medium text-[#374151] dark:text-slate-300">
                      {ui(locale, 'settings.baseUrl')}
                    </label>
                    <input
                      type="url"
                      value={aiBaseUrl}
                      onChange={(e) => setAiBaseUrl(e.target.value)}
                      onBlur={() => {
                        if (aiBaseUrl.trim() !== config.ai.baseUrl) {
                          void patchAi({ baseUrl: aiBaseUrl.trim() }, true)
                        }
                      }}
                      className="w-full rounded-xl border border-[#E2E5EC] bg-[#F8F9FC] px-3 py-2 font-mono text-xs text-[#111827] focus:border-indigo-400 focus:bg-white focus:ring-2 focus:ring-indigo-500/15 focus:outline-none dark:border-white/[0.08] dark:bg-[#0B0E15] dark:text-[#F3F4F6]"
                    />
                  </div>

                  {/* Masked AI API Key */}
                  <div>
                    <div className="mb-1 flex items-center justify-between gap-2">
                      <label className="text-xs font-medium text-[#374151] dark:text-slate-300">
                        {ui(locale, 'settings.apiKey')}
                      </label>
                      <span
                        className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium ${
                          secretStatus?.hasAiApiKey
                            ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/12 dark:text-emerald-300'
                            : 'bg-slate-100 text-[#6B7280] dark:bg-[#1C202B] dark:text-[#9CA3AF]'
                        }`}
                      >
                        <Key className="h-3 w-3" />
                        {secretStatus?.hasAiApiKey
                          ? t(locale, 'settings.apiKeyConfigured')
                          : t(locale, 'settings.apiKeyNotConfigured')}
                      </span>
                    </div>
                    <div className="flex gap-2">
                      <div className="relative flex-1">
                        <input
                          type={showAiKey ? 'text' : 'password'}
                          value={aiKeyInput}
                          onChange={(e) => setAiKeyInput(e.target.value)}
                          placeholder={
                            activeAiPreset?.requiresApiKey === false
                              ? ui(locale, 'settings.apiKeyOptional')
                              : ui(locale, 'settings.apiKeyPlaceholder')
                          }
                          className="w-full rounded-xl border border-[#E2E5EC] bg-[#F8F9FC] py-2 pr-9 pl-3 font-mono text-xs text-[#111827] placeholder-[#9CA3AF] focus:border-indigo-400 focus:bg-white focus:ring-2 focus:ring-indigo-500/15 focus:outline-none dark:border-white/[0.08] dark:bg-[#0B0E15] dark:text-[#F3F4F6]"
                        />
                        <button
                          type="button"
                          onClick={() => setShowAiKey((v) => !v)}
                          className="absolute top-1/2 right-2.5 -translate-y-1/2 text-[#9CA3AF] hover:text-[#374151] dark:hover:text-slate-200"
                        >
                          {showAiKey ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                        </button>
                      </div>
                      <button
                        type="button"
                        disabled={!aiKeyInput.trim() || savingAiKey}
                        onClick={() => void handleSaveSecret('aiApiKey')}
                        className="mr-btn-primary rounded-xl px-3.5 py-2 text-xs font-medium text-white disabled:opacity-45"
                      >
                        {ui(locale, 'settings.saveKey')}
                      </button>
                      {secretStatus?.hasAiApiKey && (
                        <button
                          type="button"
                          disabled={savingAiKey}
                          onClick={() => void handleDeleteSecret('aiApiKey')}
                          className="rounded-xl border border-[#E2E5EC] bg-white px-3 py-2 text-xs font-medium text-rose-600 hover:bg-rose-50 dark:border-white/[0.08] dark:bg-[#191E2D] dark:text-rose-400"
                        >
                          {ui(locale, 'settings.clearKey')}
                        </button>
                      )}
                    </div>
                    <p className="mt-1 text-[11px] text-[#6B7280] dark:text-[#9CA3AF]">
                      {ui(locale, 'settings.apiKeySavedHint')}
                    </p>
                  </div>

                  {/* Model Picker with Auto-Fetch & Searchable Selection */}
                  <ModelPicker
                    locale={locale}
                    label={ui(locale, 'settings.modelName')}
                    value={aiModel}
                    onChange={setAiModel}
                    onCommit={(nextModel) => {
                      if (nextModel !== config.ai.model) {
                        void patchAi({ model: nextModel }, true)
                      }
                    }}
                    fetchedModels={fetchedAiModels}
                    suggestedModels={activeAiPreset?.suggestedModels ?? []}
                    loading={fetchingAiModels}
                    fetchError={aiModelsError}
                    onFetchModels={() => void handleFetchAiModels()}
                    autoOpenNonce={aiDropdownNonce}
                    testIdPrefix="ai"
                  />

                  {/* Output Language & Max Output Tokens (Temperature omitted for universal model compatibility) */}
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <div>
                      <label className="mb-1 block text-xs font-medium text-[#374151] dark:text-slate-300">
                        {ui(locale, 'settings.outputLanguage')}
                      </label>
                      <select
                        value={config.ai.language}
                        onChange={(e) => void patchAi({ language: e.target.value }, true)}
                        className="w-full rounded-xl border border-[#E2E5EC] bg-[#F8F9FC] px-3 py-2 text-xs text-[#111827] dark:border-white/[0.08] dark:bg-[#0B0E15] dark:text-[#F3F4F6]"
                      >
                        <option value="auto">{ui(locale, 'settings.outLangFollow')}</option>
                        <option value="zh-CN">简体中文</option>
                        <option value="en-US">English</option>
                      </select>
                    </div>

                    <div>
                      <label className="mb-1 block text-xs font-medium text-[#374151] dark:text-slate-300">
                        {ui(locale, 'settings.maxOutputTokens')}
                      </label>
                      <select
                        value={config.ai.maxTokens}
                        onChange={(e) =>
                          void patchAi({ maxTokens: Number(e.target.value) }, true)
                        }
                        className="w-full rounded-xl border border-[#E2E5EC] bg-[#F8F9FC] px-3 py-2 font-mono text-xs text-[#111827] tabular-nums dark:border-white/[0.08] dark:bg-[#0B0E15] dark:text-[#F3F4F6]"
                      >
                        {![8192, 16384, 32768, 65536].includes(config.ai.maxTokens) && (
                          <option value={config.ai.maxTokens}>{config.ai.maxTokens}</option>
                        )}
                        <option value={8192}>8192</option>
                        <option value={16384}>
                          16384 ({ui(locale, 'settings.recommendedBadge')})
                        </option>
                        <option value={32768}>32768</option>
                        <option value={65536}>65536</option>
                      </select>
                      <p className="mt-1 text-[11px] text-[#64748B] dark:text-[#94A3B8]">
                        {ui(locale, 'settings.maxOutputTokensHint')}
                      </p>
                    </div>
                  </div>
                </div>

                {/* AI Toggles */}
                <div className="mt-5 divide-y divide-[#EBEEF5] rounded-xl border border-[#E6EAF2] bg-[#F8F9FC]/80 dark:divide-white/[0.06] dark:border-white/[0.07] dark:bg-[#0B0E15]">
                  <div className="flex items-center justify-between gap-3 px-4 py-3 text-xs text-[#374151] dark:text-slate-300">
                    <span>{ui(locale, 'settings.autoSummarize')}</span>
                    <ToggleSwitch
                      checked={config.ai.autoSummarize}
                      onChange={(v) => void patchAi({ autoSummarize: v }, true)}
                    />
                  </div>
                  <div className="flex items-center justify-between gap-3 px-4 py-3 text-xs text-[#374151] dark:text-slate-300">
                    <div className="min-w-0">
                      <div>{ui(locale, 'settings.autoRenameTitle')}</div>
                      <div className="mt-0.5 text-[11px] text-[#64748B] dark:text-[#94A3B8]">
                        {ui(locale, 'settings.autoRenameHint')}
                      </div>
                    </div>
                    <ToggleSwitch
                      checked={config.ai.autoRenameTitle}
                      onChange={(v) => void patchAi({ autoRenameTitle: v }, true)}
                    />
                  </div>
                  <div className="flex items-center justify-between gap-3 px-4 py-3 text-xs text-[#374151] dark:text-slate-300">
                    <span>{ui(locale, 'settings.enableCorpusGlossary')}</span>
                    <ToggleSwitch
                      checked={config.ai.enableCorpusGlossary}
                      onChange={(v) => void patchAi({ enableCorpusGlossary: v }, true)}
                    />
                  </div>
                  <div className="flex items-start justify-between gap-4 px-4 py-3 text-xs text-[#374151] dark:text-slate-300">
                    <div className="min-w-0">
                      <div>{ui(locale, 'settings.includeTimestampsInExport')}</div>
                      <div className="mt-0.5 text-[11px] leading-relaxed text-[#64748B] dark:text-[#94A3B8]">
                        {ui(locale, 'settings.includeTimestampsInExportHint')}
                      </div>
                    </div>
                    <div className="pt-0.5">
                      <ToggleSwitch
                        checked={Boolean(config.includeTimestampsInExport)}
                        onChange={(v) => void savePatch({ includeTimestampsInExport: v }, true)}
                        testId="toggle-export-timestamps-ai"
                      />
                    </div>
                  </div>
                </div>

                {/* Test AI Connection */}
                <div className="mt-5 flex flex-wrap items-center gap-3">
                  <button
                    type="button"
                    disabled={testingAi}
                    onClick={() => void handleTestAi()}
                    className="mr-btn-primary inline-flex items-center gap-2 rounded-xl px-4 py-2 text-xs font-semibold text-white transition-all active:scale-[0.98] disabled:opacity-50"
                  >
                    {testingAi ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Zap className="h-3.5 w-3.5" />
                    )}
                    <span>
                      {testingAi
                        ? ui(locale, 'settings.testing')
                        : t(locale, 'action.testConnection')}
                    </span>
                  </button>

                  {aiTestResult && (
                    <div
                      className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-medium ${
                        aiTestResult.ok
                          ? 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/12 dark:text-emerald-300'
                          : 'border-rose-200 bg-rose-50 text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/12 dark:text-rose-300'
                      }`}
                    >
                      {aiTestResult.ok ? (
                        <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                      ) : (
                        <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                      )}
                      <span>
                        {aiTestResult.ok
                          ? ui(locale, 'settings.testOk', { ms: aiTestResult.latencyMs })
                          : aiTestResult.message}
                      </span>
                    </div>
                  )}
                </div>
              </div>

              {/* Prompt Templates Manager */}
              <div className="rounded-2xl border border-[#ECEEF2] bg-white shadow-xs dark:border-[#252A36] dark:bg-[#161922]">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#ECEEF2] px-5 py-4 dark:border-[#252A36]">
                  <div>
                    <h3 className="text-[14px] font-semibold text-[#111827] dark:text-[#F3F4F6]">
                      {ui(locale, 'settings.templatesTitle')}
                    </h3>
                    <p className="mt-0.5 text-xs text-[#6B7280] dark:text-[#9CA3AF]">
                      {ui(locale, 'settings.templatesSubtitle')}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={resettingTemplates}
                      onClick={() => void handleResetBuiltInTemplates()}
                      className="inline-flex items-center gap-1 rounded-lg border border-[#E5E7EB] bg-white px-2.5 py-1.5 text-xs font-medium text-[#4B5563] hover:bg-[#F8F9FB] dark:border-[#252A36] dark:bg-[#1C202B] dark:text-slate-300"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      <span>{ui(locale, 'settings.resetTemplates')}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setEditingTemplate(null)
                        setTemplateModalOpen(true)
                      }}
                      className="inline-flex items-center gap-1 rounded-lg bg-[#4F46E5] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#4338CA] dark:bg-[#6366F1]"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      <span>{ui(locale, 'settings.newTemplate')}</span>
                    </button>
                  </div>
                </div>

                <div className="divide-y divide-[#F1F3F5] dark:divide-[#1F2430]">
                  {/* Smart Auto-Match Default Row */}
                  {(() => {
                    const isAutoDefault = config.ai.defaultTemplateId === AUTO_SUMMARY_TEMPLATE_ID
                    return (
                      <div className="flex flex-wrap items-start justify-between gap-3 bg-indigo-50/40 px-5 py-3.5 dark:bg-indigo-500/[0.06]">
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <Sparkles className="h-3.5 w-3.5 text-[#4F46E5] dark:text-indigo-400" />
                            <span className="text-[13px] font-semibold text-[#111827] dark:text-[#F3F4F6]">
                              {ui(locale, 'template.autoName')}
                            </span>
                            <span className="rounded-md bg-indigo-100/90 px-1.5 py-0.5 text-[10.5px] font-semibold text-[#4338CA] dark:bg-indigo-500/25 dark:text-indigo-200">
                              {ui(locale, 'settings.recommendedBadge')}
                            </span>
                            {isAutoDefault && (
                              <span className="inline-flex items-center gap-1 rounded-md bg-emerald-50 px-1.5 py-0.5 text-[10.5px] font-medium text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300">
                                <Check className="h-2.5 w-2.5" />
                                {ui(locale, 'settings.defaultTemplateBadge')}
                              </span>
                            )}
                          </div>
                          <p className="mt-1 text-xs text-[#6B7280] dark:text-[#9CA3AF]">
                            {ui(locale, 'template.autoDesc')}
                          </p>
                        </div>

                        {!isAutoDefault && (
                          <div className="flex shrink-0 items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => void patchAi({ defaultTemplateId: AUTO_SUMMARY_TEMPLATE_ID })}
                              className="rounded-lg border border-indigo-200 bg-white px-2.5 py-1 text-[11.5px] font-medium text-[#4338CA] hover:bg-indigo-50 dark:border-indigo-500/35 dark:bg-[#1C202B] dark:text-indigo-300 dark:hover:bg-indigo-500/15"
                            >
                              {ui(locale, 'settings.setAsDefault')}
                            </button>
                          </div>
                        )}
                      </div>
                    )
                  })()}

                  {templates.map((tpl) => {
                    const isDefault = config.ai.defaultTemplateId === tpl.id
                    return (
                      <div
                        key={tpl.id}
                        className="flex flex-wrap items-start justify-between gap-3 px-5 py-3.5"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-[13px] font-semibold text-[#111827] dark:text-[#F3F4F6]">
                              {tpl.name}
                            </span>
                            <span
                              className={`rounded-md px-1.5 py-0.5 text-[10.5px] font-medium ${
                                tpl.isBuiltIn
                                  ? 'bg-slate-100 text-[#4B5563] dark:bg-[#1C202B] dark:text-slate-300'
                                  : 'bg-purple-50 text-purple-700 dark:bg-purple-500/15 dark:text-purple-300'
                              }`}
                            >
                              {tpl.isBuiltIn
                                ? ui(locale, 'settings.builtInBadge')
                                : ui(locale, 'settings.customBadge')}
                            </span>
                            {isDefault && (
                              <span className="inline-flex items-center gap-1 rounded-md bg-indigo-50 px-1.5 py-0.5 text-[10.5px] font-medium text-[#4338CA] dark:bg-indigo-500/15 dark:text-indigo-300">
                                <Check className="h-2.5 w-2.5" />
                                {ui(locale, 'settings.defaultTemplateBadge')}
                              </span>
                            )}
                          </div>
                          <p className="mt-1 line-clamp-2 text-xs text-[#6B7280] dark:text-[#9CA3AF]">
                            {tpl.description}
                          </p>
                        </div>

                        <div className="flex shrink-0 items-center gap-1.5">
                          {!isDefault && (
                            <button
                              type="button"
                              onClick={() => void patchAi({ defaultTemplateId: tpl.id })}
                              className="rounded-lg border border-[#E5E7EB] bg-white px-2.5 py-1 text-[11.5px] font-medium text-[#4B5563] hover:bg-[#F8F9FB] dark:border-[#252A36] dark:bg-[#1C202B] dark:text-slate-300"
                            >
                              {ui(locale, 'settings.setAsDefault')}
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => {
                              setEditingTemplate(tpl)
                              setTemplateModalOpen(true)
                            }}
                            title={t(locale, 'action.edit')}
                            className="rounded-lg p-1.5 text-[#6B7280] hover:bg-[#F3F4F6] hover:text-[#111827] dark:text-[#9CA3AF] dark:hover:bg-[#1C202B] dark:hover:text-slate-100"
                          >
                            <PenLine className="h-3.5 w-3.5" />
                          </button>
                          {!tpl.isBuiltIn && (
                            <button
                              type="button"
                              onClick={() => setDeletingTemplate(tpl)}
                              title={t(locale, 'action.delete')}
                              className="rounded-lg p-1.5 text-[#6B7280] hover:bg-rose-50 hover:text-rose-600 dark:text-[#9CA3AF] dark:hover:bg-rose-500/10 dark:hover:text-rose-400"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>
            </>
          )}

          {/* ===================== 5. INTEGRATIONS (FEISHU RESERVED) ===================== */}
          {activeTab === 'integrations' && (
            <>
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-[17px] font-semibold text-[#0F172A] dark:text-[#F3F4F6]">
                    {ui(locale, 'feishu.settingsTitle')}
                  </h2>
                  <span className="rounded-md bg-sky-50 px-2 py-0.5 text-[11px] font-medium text-sky-700 dark:bg-sky-500/15 dark:text-sky-300">
                    {ui(locale, 'feishu.reservedBadge')}
                  </span>
                </div>
                <p className="mt-1 text-xs text-[#64748B] dark:text-[#94A3B8]">
                  {ui(locale, 'feishu.settingsSubtitle')}
                </p>
              </div>

              {/* Master Toggle & Default Action */}
              <div className="mr-card rounded-2xl p-5">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <div className="text-[13.5px] font-semibold text-[#0F172A] dark:text-[#F3F4F6]">
                      {ui(locale, 'feishu.enableIntegration')}
                    </div>
                    <p className="mt-0.5 text-xs text-[#64748B] dark:text-[#94A3B8]">
                      {ui(locale, 'feishu.cloudDocNotice')}
                    </p>
                  </div>
                  <ToggleSwitch
                    checked={feishuConfig.enabled}
                    onChange={(v) => void patchFeishu({ enabled: v })}
                  />
                </div>

                <div className="mt-4 border-t border-[#EBEEF5] pt-4 dark:border-white/[0.07]">
                  <label className="mb-1.5 block text-xs font-medium text-[#374151] dark:text-slate-300">
                    {ui(locale, 'feishu.defaultTarget')}
                  </label>
                  <div className="inline-flex flex-wrap rounded-xl border border-[#E6EAF2] bg-[#F7F8FA] p-0.5 text-xs dark:border-white/[0.08] dark:bg-[#0B0E14]">
                    {(
                      [
                        {
                          id: 'cloud-doc' as FeishuShareTarget,
                          label: ui(locale, 'feishu.importCloudDoc')
                        },
                        {
                          id: 'webhook-card' as FeishuShareTarget,
                          label: ui(locale, 'feishu.sendWebhookCard')
                        }
                      ] as const
                    ).map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => void patchFeishu({ defaultTarget: item.id }, true)}
                        className={`rounded-lg px-3 py-1.5 font-medium transition-all ${
                          feishuConfig.defaultTarget === item.id
                            ? 'bg-white text-[#4338CA] shadow-2xs dark:bg-[#1A2032] dark:text-indigo-300'
                            : 'text-[#64748B] hover:text-[#0F172A] dark:text-[#94A3B8] dark:hover:text-slate-200'
                        }`}
                      >
                        {item.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {/* Reserved Cloud Docs Open Platform Credentials */}
              <div className="mr-card rounded-2xl p-5">
                <div className="flex items-center gap-2">
                  <CloudUpload className="h-4 w-4 text-sky-600 dark:text-sky-400" />
                  <h3 className="text-[13.5px] font-semibold text-[#0F172A] dark:text-[#F3F4F6]">
                    {ui(locale, 'feishu.cloudDocSection')}
                  </h3>
                </div>

                <div className="mt-4 grid grid-cols-1 gap-4">
                  <div>
                    <label className="mb-1 block text-xs font-medium text-[#374151] dark:text-slate-300">
                      {ui(locale, 'feishu.appId')}
                    </label>
                    <input
                      type="text"
                      value={feishuAppId}
                      onChange={(e) => setFeishuAppId(e.target.value)}
                      onBlur={() => {
                        if (feishuAppId.trim() !== feishuConfig.appId) {
                          void patchFeishu({ appId: feishuAppId.trim() }, true)
                        }
                      }}
                      placeholder={ui(locale, 'feishu.appIdPlaceholder')}
                      className="w-full rounded-xl border border-[#E2E5EC] bg-[#F8F9FC] px-3 py-2 font-mono text-xs text-[#0F172A] placeholder-[#94A3B8] focus:border-indigo-400 focus:bg-white focus:ring-2 focus:ring-indigo-500/15 focus:outline-none dark:border-white/[0.08] dark:bg-[#0B0E14] dark:text-[#F3F4F6]"
                    />
                  </div>

                  <div>
                    <div className="mb-1 flex items-center justify-between gap-2">
                      <label className="text-xs font-medium text-[#374151] dark:text-slate-300">
                        {ui(locale, 'feishu.appSecret')}
                      </label>
                      <span
                        className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium ${
                          secretStatus?.hasFeishuAppSecret
                            ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/12 dark:text-emerald-300'
                            : 'bg-slate-100 text-[#64748B] dark:bg-[#1C202B] dark:text-[#94A3B8]'
                        }`}
                      >
                        <Key className="h-3 w-3" />
                        {secretStatus?.hasFeishuAppSecret
                          ? t(locale, 'settings.apiKeyConfigured')
                          : t(locale, 'settings.apiKeyNotConfigured')}
                      </span>
                    </div>
                    <div className="flex gap-2">
                      <div className="relative flex-1">
                        <input
                          type={showFeishuSecret ? 'text' : 'password'}
                          value={feishuSecretInput}
                          onChange={(e) => setFeishuSecretInput(e.target.value)}
                          placeholder={ui(locale, 'feishu.appSecretPlaceholder')}
                          className="w-full rounded-xl border border-[#E2E5EC] bg-[#F8F9FC] py-2 pr-9 pl-3 font-mono text-xs text-[#0F172A] placeholder-[#94A3B8] focus:border-indigo-400 focus:bg-white focus:ring-2 focus:ring-indigo-500/15 focus:outline-none dark:border-white/[0.08] dark:bg-[#0B0E14] dark:text-[#F3F4F6]"
                        />
                        <button
                          type="button"
                          onClick={() => setShowFeishuSecret((v) => !v)}
                          className="absolute top-1/2 right-2.5 -translate-y-1/2 text-[#94A3B8] hover:text-[#334155] dark:hover:text-slate-200"
                        >
                          {showFeishuSecret ? (
                            <EyeOff className="h-3.5 w-3.5" />
                          ) : (
                            <Eye className="h-3.5 w-3.5" />
                          )}
                        </button>
                      </div>
                      <button
                        type="button"
                        disabled={!feishuSecretInput.trim() || savingFeishuSecret}
                        onClick={() => void handleSaveSecret('feishuAppSecret')}
                        className="mr-btn-primary rounded-xl px-3.5 py-2 text-xs font-medium text-white disabled:opacity-45"
                      >
                        {ui(locale, 'settings.saveKey')}
                      </button>
                      {secretStatus?.hasFeishuAppSecret && (
                        <button
                          type="button"
                          disabled={savingFeishuSecret}
                          onClick={() => void handleDeleteSecret('feishuAppSecret')}
                          className="rounded-xl border border-[#E2E5EC] bg-white px-3 py-2 text-xs font-medium text-rose-600 hover:bg-rose-50 dark:border-white/[0.08] dark:bg-[#191E2D] dark:text-rose-400"
                        >
                          {ui(locale, 'settings.clearKey')}
                        </button>
                      )}
                    </div>
                  </div>

                  <div>
                    <label className="mb-1 block text-xs font-medium text-[#374151] dark:text-slate-300">
                      {ui(locale, 'feishu.folderToken')}
                    </label>
                    <input
                      type="text"
                      value={feishuFolderToken}
                      onChange={(e) => setFeishuFolderToken(e.target.value)}
                      onBlur={() => {
                        if (feishuFolderToken.trim() !== feishuConfig.defaultFolderToken) {
                          void patchFeishu({ defaultFolderToken: feishuFolderToken.trim() }, true)
                        }
                      }}
                      placeholder={ui(locale, 'feishu.folderTokenPlaceholder')}
                      className="w-full rounded-xl border border-[#E2E5EC] bg-[#F8F9FC] px-3 py-2 font-mono text-xs text-[#0F172A] placeholder-[#94A3B8] focus:border-indigo-400 focus:bg-white focus:ring-2 focus:ring-indigo-500/15 focus:outline-none dark:border-white/[0.08] dark:bg-[#0B0E14] dark:text-[#F3F4F6]"
                    />
                  </div>
                </div>

                <div className="mt-4">
                  <button
                    type="button"
                    disabled={testingFeishu}
                    onClick={() => void handleTestFeishu('cloud-doc')}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-[#E2E5EC] bg-white px-3.5 py-2 text-xs font-medium text-[#334155] hover:bg-[#F7F8FA] disabled:opacity-50 dark:border-white/[0.08] dark:bg-[#171C2B] dark:text-slate-200"
                  >
                    {testingFeishu ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <CheckCircle2 className="h-3.5 w-3.5 text-sky-600 dark:text-sky-400" />
                    )}
                    <span>{ui(locale, 'feishu.testCloudDoc')}</span>
                  </button>
                </div>
              </div>

              {/* Optional Custom Bot Webhook Card Sharing */}
              <div className="mr-card rounded-2xl p-5">
                <div className="flex items-center gap-2">
                  <Send className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
                  <h3 className="text-[13.5px] font-semibold text-[#0F172A] dark:text-[#F3F4F6]">
                    {ui(locale, 'feishu.webhookSection')}
                  </h3>
                </div>

                <div className="mt-4">
                  <label className="mb-1 block text-xs font-medium text-[#374151] dark:text-slate-300">
                    {ui(locale, 'feishu.webhookUrl')}
                  </label>
                  <input
                    type="url"
                    value={feishuWebhookUrl}
                    onChange={(e) => setFeishuWebhookUrl(e.target.value)}
                    onBlur={() => {
                      if (feishuWebhookUrl.trim() !== feishuConfig.webhookUrl) {
                        void patchFeishu({ webhookUrl: feishuWebhookUrl.trim() }, true)
                      }
                    }}
                    placeholder={ui(locale, 'feishu.webhookPlaceholder')}
                    className="w-full rounded-xl border border-[#E2E5EC] bg-[#F8F9FC] px-3 py-2 font-mono text-xs text-[#0F172A] placeholder-[#94A3B8] focus:border-indigo-400 focus:bg-white focus:ring-2 focus:ring-indigo-500/15 focus:outline-none dark:border-white/[0.08] dark:bg-[#0B0E14] dark:text-[#F3F4F6]"
                  />
                </div>

                <div className="mt-4 flex flex-wrap items-center gap-3">
                  <button
                    type="button"
                    disabled={testingFeishu}
                    onClick={() => void handleTestFeishu('webhook-card')}
                    className="mr-btn-primary inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold text-white disabled:opacity-50"
                  >
                    {testingFeishu ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Zap className="h-3.5 w-3.5" />
                    )}
                    <span>{ui(locale, 'feishu.testWebhook')}</span>
                  </button>

                  {feishuTestResult && (
                    <div
                      className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-medium ${
                        feishuTestResult.ok
                          ? 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/12 dark:text-emerald-300'
                          : 'border-slate-200 bg-slate-50 text-[#475569] dark:border-white/[0.1] dark:bg-[#171C2B] dark:text-slate-300'
                      }`}
                    >
                      {feishuTestResult.ok ? (
                        <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                      ) : (
                        <Info className="h-3.5 w-3.5 shrink-0" />
                      )}
                      <span>{feishuTestResult.message}</span>
                    </div>
                  )}
                </div>
              </div>
            </>
          )}

          {/* ===================== 6. GENERAL & ABOUT ===================== */}
          {activeTab === 'general' && (
            <>
              <div>
                <h2 className="text-[17px] font-semibold text-[#111827] dark:text-[#F3F4F6]">
                  {t(locale, 'settings.tabGeneral')}
                </h2>
              </div>

              {/* Appearance & Language */}
              <div className="rounded-2xl border border-[#ECEEF2] bg-white p-5 shadow-xs dark:border-[#252A36] dark:bg-[#161922]">
                <div>
                  <div className="mb-2 text-xs font-semibold text-[#374151] dark:text-slate-300">
                    {t(locale, 'settings.theme')}
                  </div>
                  <div className="grid grid-cols-3 gap-2.5">
                    {(
                      [
                        { id: 'light' as ThemeMode, label: t(locale, 'settings.themeLight'), icon: Sun },
                        { id: 'dark' as ThemeMode, label: t(locale, 'settings.themeDark'), icon: Moon },
                        { id: 'system' as ThemeMode, label: t(locale, 'settings.themeSystem'), icon: Monitor }
                      ] as const
                    ).map((opt) => {
                      const Icon = opt.icon
                      const active = config.theme === opt.id
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => void savePatch({ theme: opt.id }, true)}
                          className={`flex items-center justify-center gap-2 rounded-xl border px-3 py-2.5 text-xs font-medium transition-all ${
                            active
                              ? 'border-[#4F46E5] bg-indigo-50 text-[#4338CA] dark:border-[#6366F1] dark:bg-indigo-500/15 dark:text-indigo-300'
                              : 'border-[#E5E7EB] bg-[#F8F9FB] text-[#4B5563] hover:bg-white dark:border-[#252A36] dark:bg-[#0F1117] dark:text-[#9CA3AF]'
                          }`}
                        >
                          <Icon className="h-3.5 w-3.5" />
                          <span>{opt.label}</span>
                        </button>
                      )
                    })}
                  </div>
                </div>

                <div className="mt-5">
                  <div className="mb-2 text-xs font-semibold text-[#374151] dark:text-slate-300">
                    {t(locale, 'settings.locale')}
                  </div>
                  <div className="grid grid-cols-2 gap-2.5">
                    {(
                      [
                        { id: 'zh-CN' as LocaleCode, label: '简体中文' },
                        { id: 'en-US' as LocaleCode, label: 'English' }
                      ] as const
                    ).map((lang) => {
                      const active = config.locale === lang.id
                      return (
                        <button
                          key={lang.id}
                          type="button"
                          onClick={() => void savePatch({ locale: lang.id }, true)}
                          className={`rounded-xl border px-3 py-2.5 text-xs font-medium transition-all ${
                            active
                              ? 'border-[#4F46E5] bg-indigo-50 text-[#4338CA] dark:border-[#6366F1] dark:bg-indigo-500/15 dark:text-indigo-300'
                              : 'border-[#E5E7EB] bg-[#F8F9FB] text-[#4B5563] hover:bg-white dark:border-[#252A36] dark:bg-[#0F1117] dark:text-[#9CA3AF]'
                          }`}
                        >
                          {lang.label}
                        </button>
                      )
                    })}
                  </div>
                </div>

                <div className="mt-5 divide-y divide-[#F1F3F5] rounded-xl border border-[#ECEEF2] bg-[#F8F9FB]/70 dark:divide-[#1F2430] dark:border-[#252A36] dark:bg-[#0F1117]">
                  <div className="flex items-center justify-between gap-3 px-4 py-3 text-xs text-[#374151] dark:text-slate-300">
                    <span>{t(locale, 'settings.launchAtLogin')}</span>
                    <ToggleSwitch
                      checked={config.launchAtLogin}
                      onChange={(v) => void savePatch({ launchAtLogin: v }, true)}
                    />
                  </div>
                  <div className="flex items-center justify-between gap-3 px-4 py-3 text-xs text-[#374151] dark:text-slate-300">
                    <span>{t(locale, 'settings.minimizeToTray')}</span>
                    <ToggleSwitch
                      checked={config.minimizeToTray}
                      onChange={(v) => void savePatch({ minimizeToTray: v }, true)}
                    />
                  </div>
                  <div className="flex items-center justify-between gap-3 px-4 py-3 text-xs text-[#374151] dark:text-slate-300">
                    <span>{ui(locale, 'settings.showAskNotification')}</span>
                    <ToggleSwitch
                      checked={config.showAskNotification}
                      onChange={(v) => void savePatch({ showAskNotification: v }, true)}
                    />
                  </div>
                </div>
              </div>

              {/* Export & Sharing Preferences */}
              <div className="rounded-2xl border border-[#ECEEF2] bg-white p-5 shadow-xs dark:border-[#252A36] dark:bg-[#161922]">
                <div className="flex items-center gap-2">
                  <Share2 className="h-4 w-4 text-[#4F46E5] dark:text-indigo-400" />
                  <h3 className="text-[14px] font-semibold text-[#111827] dark:text-[#F3F4F6]">
                    {ui(locale, 'settings.exportSectionTitle')}
                  </h3>
                </div>
                <div className="mt-3.5 rounded-xl border border-[#ECEEF2] bg-[#F8F9FB]/70 dark:border-[#252A36] dark:bg-[#0F1117]">
                  <div className="flex items-start justify-between gap-4 px-4 py-3.5 text-xs text-[#374151] dark:text-slate-300">
                    <div className="min-w-0">
                      <div className="font-medium text-[#111827] dark:text-[#F3F4F6]">
                        {ui(locale, 'settings.includeTimestampsInExport')}
                      </div>
                      <p className="mt-1 text-[11.5px] leading-relaxed text-[#64748B] dark:text-[#94A3B8]">
                        {ui(locale, 'settings.includeTimestampsInExportHint')}
                      </p>
                    </div>
                    <div className="pt-0.5">
                      <ToggleSwitch
                        checked={Boolean(config.includeTimestampsInExport)}
                        onChange={(v) => void savePatch({ includeTimestampsInExport: v }, true)}
                        testId="toggle-export-timestamps-general"
                      />
                    </div>
                  </div>
                </div>
              </div>

              {/* Privacy Statement Card */}
              <div className="rounded-2xl border border-emerald-200/70 bg-gradient-to-br from-emerald-50/60 via-white to-white p-5 shadow-xs dark:border-emerald-500/25 dark:from-emerald-950/25 dark:via-[#161922] dark:to-[#161922]">
                <div className="flex items-start gap-3">
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300">
                    <Shield className="h-4.5 w-4.5" />
                  </div>
                  <div>
                    <h3 className="text-[14px] font-semibold text-[#111827] dark:text-[#F3F4F6]">
                      {ui(locale, 'settings.privacyTitle')}
                    </h3>
                    <p className="mt-1 text-xs leading-relaxed text-[#4B5563] dark:text-[#9CA3AF]">
                      {ui(locale, 'settings.privacyBody')}
                    </p>
                  </div>
                </div>
              </div>

              {/* About Meeting Relay & Runtime Info */}
              <div className="rounded-2xl border border-[#ECEEF2] bg-white p-5 shadow-xs dark:border-[#252A36] dark:bg-[#161922]">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="flex items-start gap-3">
                    <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-indigo-50 text-[#4F46E5] dark:bg-indigo-500/15 dark:text-indigo-400">
                      <Cpu className="h-4.5 w-4.5" />
                    </div>
                    <div className="min-w-0">
                      <h3 className="text-[14px] font-semibold text-[#111827] dark:text-[#F3F4F6]">
                        {ui(locale, 'settings.aboutTitle')}
                      </h3>
                      <p className="mt-1 text-xs leading-relaxed text-[#4B5563] dark:text-[#9CA3AF]">
                        {ui(locale, 'settings.aboutDesc')}
                      </p>
                      <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-[#6B7280] dark:text-[#9CA3AF]">
                        <span className="font-semibold text-[#111827] dark:text-[#F3F4F6]">
                          Meeting Relay v{appInfo?.version ?? '0.5.3'}
                        </span>
                        <span>·</span>
                        <span className="font-mono text-[11px]">
                          Electron {appInfo?.electronVersion ?? '—'} · Node{' '}
                          {appInfo?.nodeVersion ?? '—'} · {appInfo?.platform ?? 'desktop'}/
                          {appInfo?.arch ?? 'x64'}
                        </span>
                      </div>
                    </div>
                  </div>
                </div>

                <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-[#ECEEF2] pt-4 dark:border-[#252A36]">
                  <button
                    type="button"
                    onClick={() => void openExternal(MEETING_RELAY_REPO_URL)}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-[#E5E7EB] bg-white px-3 py-1.5 text-xs font-medium text-[#374151] transition-colors hover:bg-[#F8F9FB] dark:border-[#252A36] dark:bg-[#1C202B] dark:text-slate-200 dark:hover:bg-[#242938]"
                  >
                    <ExternalLink className="h-3.5 w-3.5" />
                    <span>{ui(locale, 'settings.openSourceRepo')}</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setConfirmResetConfig(true)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-[#E5E7EB] bg-white px-3 py-1.5 text-xs font-medium text-[#6B7280] hover:border-rose-200 hover:bg-rose-50 hover:text-rose-600 dark:border-[#252A36] dark:bg-[#1C202B] dark:text-slate-400 dark:hover:text-rose-400"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    <span>{ui(locale, 'settings.resetAllBtn')}</span>
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      </div>

      {/* Prompt Template Editor Modal */}
      <TemplateEditorModal
        open={templateModalOpen}
        template={editingTemplate}
        locale={locale}
        saving={savingTemplate}
        onSave={handleSaveTemplate}
        onClose={() => setTemplateModalOpen(false)}
      />

      {/* Delete Custom Template Confirmation */}
      <ConfirmDialog
        open={Boolean(deletingTemplate)}
        title={t(locale, 'action.delete')}
        description={
          locale === 'zh-CN'
            ? `确定删除自定义模板「${deletingTemplate?.name ?? ''}」？`
            : `Delete custom template "${deletingTemplate?.name ?? ''}"?`
        }
        confirmLabel={t(locale, 'action.delete')}
        cancelLabel={t(locale, 'action.cancel')}
        danger
        onConfirm={() => void handleDeleteTemplate()}
        onCancel={() => setDeletingTemplate(null)}
      />

      {/* Reset All Config Confirmation */}
      <ConfirmDialog
        open={confirmResetConfig}
        title={ui(locale, 'settings.resetConfirmTitle')}
        description={ui(locale, 'settings.resetConfirmBody')}
        confirmLabel={t(locale, 'action.reset')}
        cancelLabel={t(locale, 'action.cancel')}
        danger
        busy={resettingConfig}
        onConfirm={async () => {
          setResettingConfig(true)
          try {
            await onResetConfig()
            toast.success(ui(locale, 'settings.savedToast'))
          } catch (err) {
            toast.error(getErrorMessage(err))
          } finally {
            setResettingConfig(false)
            setConfirmResetConfig(false)
          }
        }}
        onCancel={() => setConfirmResetConfig(false)}
      />
    </div>
  )
}
