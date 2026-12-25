import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  BUILT_IN_SUMMARY_TEMPLATES,
  createDefaultConfig,
  getAiPreset,
  getAsrPreset
} from '../../shared/presets'
import type {
  AppConfig,
  AppInfo,
  DeepPartial,
  DetectedMeetingCandidate,
  DetectorStatus,
  MeetingRecord,
  PipelineProgressEvent,
  PromptResponseAction,
  RecordingState,
  SecretStatus,
  StorageStats,
  SummaryTemplate,
  ThemeMode
} from '../../shared/types'
import { MeetingPromptBanner } from './components/MeetingPromptBanner'
import { RecordingBanner } from './components/RecordingBanner'
import {
  Sidebar,
  type NavView,
  type SidebarActivePipeline,
  type SidebarCorpusStats,
  type SidebarEngineSummary,
  type SidebarWorkspaceStats
} from './components/Sidebar'
import { useToast } from './components/Toast'
import { getDateGroupKey, getErrorMessage } from './lib/format'
import { CorpusPage } from './pages/CorpusPage'
import { MeetingsPage } from './pages/MeetingsPage'
import { SettingsPage, type SettingsTabId } from './pages/SettingsPage'

const INITIAL_RECORDING_STATE: RecordingState = {
  isRecording: false,
  meetingId: null,
  appId: null,
  appName: null,
  scope: null,
  durationMs: 0,
  micLevel: 0,
  sysLevel: 0,
  startedAt: null,
  warnings: []
}

function sortMeetingsNewestFirst(list: MeetingRecord[]): MeetingRecord[] {
  return [...list].sort((a, b) => {
    const ta = new Date(a.startedAt || a.createdAt).getTime() || 0
    const tb = new Date(b.startedAt || b.createdAt).getTime() || 0
    return tb - ta
  })
}

export default function App() {
  const toast = useToast()

  const [config, setConfig] = useState<AppConfig>(() => createDefaultConfig())
  const [secretStatus, setSecretStatus] = useState<SecretStatus | null>(null)
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null)
  const [detectorStatus, setDetectorStatus] = useState<DetectorStatus | null>(null)
  const [recordingState, setRecordingState] = useState<RecordingState>(INITIAL_RECORDING_STATE)
  const [promptCandidate, setPromptCandidate] = useState<DetectedMeetingCandidate | null>(null)
  const [templates, setTemplates] = useState<SummaryTemplate[]>(() => [
    ...BUILT_IN_SUMMARY_TEMPLATES
  ])

  // Navigation state
  const [activeView, setActiveView] = useState<NavView>('meetings')
  const [settingsTab, setSettingsTab] = useState<SettingsTabId>('detection')

  // Meetings list & selection
  const [meetings, setMeetings] = useState<MeetingRecord[]>([])
  const [loadingMeetings, setLoadingMeetings] = useState(true)
  const [selectedMeetingId, setSelectedMeetingId] = useState<string | null>(null)
  const [detailRefreshNonce, setDetailRefreshNonce] = useState(0)
  const selectedMeetingIdRef = useRef<string | null>(null)

  useEffect(() => {
    selectedMeetingIdRef.current = selectedMeetingId
  }, [selectedMeetingId])

  // Live pipeline progress & summary streaming maps
  const [pipelineByMeeting, setPipelineByMeeting] = useState<Record<string, PipelineProgressEvent>>(
    {}
  )
  const [streamingByMeeting, setStreamingByMeeting] = useState<Record<string, string>>({})

  // Action busy flags
  const [recordingBusy, setRecordingBusy] = useState(false)
  const [promptBusy, setPromptBusy] = useState(false)

  // Lightweight read-only sidebar glance metadata (corpus count & local storage usage)
  const [corpusStats, setCorpusStats] = useState<SidebarCorpusStats | null>(null)
  const [storageStats, setStorageStats] = useState<StorageStats | null>(null)

  // Smooth live recording timer (interpolated between IPC telemetry ticks)
  const [liveDurationMs, setLiveDurationMs] = useState(0)

  // Apply theme (light / dark / system) to documentElement
  useEffect(() => {
    const root = document.documentElement
    const media = window.matchMedia('(prefers-color-scheme: dark)')

    const apply = () => {
      const isDark =
        config.theme === 'dark' || (config.theme === 'system' && media.matches)
      root.classList.toggle('dark', isDark)
    }

    apply()
    media.addEventListener('change', apply)
    return () => media.removeEventListener('change', apply)
  }, [config.theme])

  // Sync <html lang="...">
  useEffect(() => {
    document.documentElement.lang = config.locale
  }, [config.locale])

  // Smooth elapsed timer while recording
  useEffect(() => {
    if (!recordingState.isRecording) {
      setLiveDurationMs(0)
      return
    }
    const calcElapsed = () => {
      const startedTs = recordingState.startedAt
        ? new Date(recordingState.startedAt).getTime()
        : NaN
      if (Number.isFinite(startedTs)) {
        return Math.max(recordingState.durationMs, Date.now() - startedTs)
      }
      return recordingState.durationMs
    }
    setLiveDurationMs(calcElapsed())
    const timer = window.setInterval(() => {
      setLiveDurationMs(calcElapsed())
    }, 250)
    return () => window.clearInterval(timer)
  }, [recordingState.isRecording, recordingState.startedAt, recordingState.durationMs])

  // Initial bootstrap from Electron IPC bridge
  useEffect(() => {
    const api = window.meetingRelay
    if (!api) {
      setLoadingMeetings(false)
      return
    }

    let cancelled = false

    Promise.allSettled([
      api.config.get(),
      api.secrets.getStatus(),
      api.app.getInfo(),
      api.detector.getStatus(),
      api.recording.getState(),
      api.templates.list(),
      api.meetings.list({ limit: 500, offset: 0 })
    ]).then((results) => {
      if (cancelled) return
      const [cfgRes, secRes, infoRes, detRes, recRes, tplRes, mtgRes] = results

      if (cfgRes.status === 'fulfilled' && cfgRes.value) {
        setConfig(cfgRes.value)
      }
      if (secRes.status === 'fulfilled' && secRes.value) {
        setSecretStatus(secRes.value)
      }
      if (infoRes.status === 'fulfilled' && infoRes.value) {
        setAppInfo(infoRes.value)
      }
      if (detRes.status === 'fulfilled' && detRes.value) {
        setDetectorStatus(detRes.value)
        if (detRes.value.state === 'prompting' && detRes.value.activeCandidate) {
          setPromptCandidate(detRes.value.activeCandidate)
        }
      }
      if (recRes.status === 'fulfilled' && recRes.value) {
        setRecordingState(recRes.value)
      }
      if (tplRes.status === 'fulfilled' && Array.isArray(tplRes.value) && tplRes.value.length > 0) {
        setTemplates(tplRes.value)
      }
      if (mtgRes.status === 'fulfilled' && Array.isArray(mtgRes.value)) {
        const sorted = sortMeetingsNewestFirst(mtgRes.value)
        setMeetings(sorted)
        setSelectedMeetingId((prev) => prev ?? sorted[0]?.id ?? null)
      }
      setLoadingMeetings(false)
    })

    return () => {
      cancelled = true
    }
  }, [])

  // Subscribe to all 8 Main -> Renderer push events
  useEffect(() => {
    const events = window.meetingRelay?.events
    if (!events) return

    const unsubs = [
      events.onDetectorStatus((status) => {
        setDetectorStatus(status)
        if (status.state === 'prompting' && status.activeCandidate) {
          setPromptCandidate(status.activeCandidate)
        } else if (status.state !== 'prompting') {
          setPromptCandidate((prev) =>
            prev && status.activeCandidate?.candidateId === prev.candidateId ? prev : null
          )
        }
      }),

      events.onRecordingState((state) => {
        setRecordingState(state)
        if (state.isRecording) {
          setPromptCandidate(null)
        }
      }),

      events.onMeetingPrompt((candidate) => {
        setPromptCandidate(candidate)
      }),

      events.onMeetingUpdated((meeting) => {
        setMeetings((prev) => {
          const idx = prev.findIndex((m) => m.id === meeting.id)
          if (idx === -1) {
            return sortMeetingsNewestFirst([meeting, ...prev])
          }
          const next = [...prev]
          next[idx] = { ...next[idx], ...meeting }
          return sortMeetingsNewestFirst(next)
        })
        if (selectedMeetingIdRef.current === meeting.id) {
          setDetailRefreshNonce((n) => n + 1)
        } else if (selectedMeetingIdRef.current === null) {
          setSelectedMeetingId(meeting.id)
        }
      }),

      events.onMeetingDeleted(({ meetingId }) => {
        setMeetings((prev) => {
          const next = prev.filter((m) => m.id !== meetingId)
          if (selectedMeetingIdRef.current === meetingId) {
            window.queueMicrotask(() => setSelectedMeetingId(next[0]?.id ?? null))
          }
          return next
        })
        setPipelineByMeeting((prev) => {
          if (!(meetingId in prev)) return prev
          const copy = { ...prev }
          delete copy[meetingId]
          return copy
        })
        setStreamingByMeeting((prev) => {
          if (!(meetingId in prev)) return prev
          const copy = { ...prev }
          delete copy[meetingId]
          return copy
        })
      }),

      events.onPipelineProgress((event) => {
        if (event.stage === 'done' || event.stage === 'error') {
          setPipelineByMeeting((prev) => {
            const copy = { ...prev }
            delete copy[event.meetingId]
            return copy
          })
          setDetailRefreshNonce((n) => n + 1)
        } else {
          setPipelineByMeeting((prev) => ({
            ...prev,
            [event.meetingId]: event
          }))
        }
      }),

      events.onSummaryStream((chunk) => {
        if (chunk.done) {
          setStreamingByMeeting((prev) => {
            const copy = { ...prev }
            delete copy[chunk.meetingId]
            return copy
          })
          setDetailRefreshNonce((n) => n + 1)
        } else {
          setStreamingByMeeting((prev) => ({
            ...prev,
            [chunk.meetingId]: chunk.accumulated
          }))
        }
      }),

      events.onNavigate((payload) => {
        if (payload.view) setActiveView(payload.view)
        if (payload.meetingId) setSelectedMeetingId(payload.meetingId)
        if (payload.settingsTab) setSettingsTab(payload.settingsTab)
      })
    ]

    return () => {
      for (const unsub of unsubs) {
        try {
          unsub()
        } catch {
          // ignore cleanup errors
        }
      }
    }
  }, [])

  // Refresh config & secret status whenever navigating into Settings so tray/detector edits reflect immediately
  useEffect(() => {
    if (activeView !== 'settings' || !window.meetingRelay) return
    window.meetingRelay.config
      .get()
      .then((fresh) => {
        if (fresh) setConfig(fresh)
      })
      .catch(() => undefined)
    window.meetingRelay.secrets
      .getStatus()
      .then((status) => {
        if (status) setSecretStatus(status)
      })
      .catch(() => undefined)
  }, [activeView])

  // Non-blocking refresh of lightweight sidebar metadata (corpus count & local storage size)
  useEffect(() => {
    const api = window.meetingRelay
    if (!api) return
    let cancelled = false

    api.corpus
      ?.list?.()
      .then((entries) => {
        if (cancelled || !Array.isArray(entries)) return
        setCorpusStats({
          total: entries.length,
          enabled: entries.filter((entry) => entry.enabled).length
        })
      })
      .catch(() => undefined)

    api.app
      ?.getStorageStats?.()
      .then((stats) => {
        if (cancelled || !stats) return
        setStorageStats(stats)
      })
      .catch(() => undefined)

    return () => {
      cancelled = true
    }
  }, [activeView, meetings.length])

  const handleUpdateConfig = useCallback(async (patch: DeepPartial<AppConfig>) => {
    // Optimistically apply top-level UI fields (theme / locale / recordingMode) for snappy feedback
    setConfig((prev) => ({
      ...prev,
      ...(patch.theme ? { theme: patch.theme } : {}),
      ...(patch.locale ? { locale: patch.locale } : {}),
      ...(patch.recordingMode ? { recordingMode: patch.recordingMode } : {})
    }))

    if (!window.meetingRelay?.config) return
    const updated = await window.meetingRelay.config.update(patch)
    setConfig(updated)
  }, [])

  const handleResetConfig = useCallback(async () => {
    if (!window.meetingRelay?.config) {
      setConfig(createDefaultConfig())
      return
    }
    const fresh = await window.meetingRelay.config.reset()
    setConfig(fresh)
  }, [])

  const handleCycleTheme = useCallback(() => {
    const order: ThemeMode[] = ['light', 'dark', 'system']
    const next = order[(order.indexOf(config.theme) + 1) % order.length]
    void handleUpdateConfig({ theme: next }).catch((err) => {
      toast.error(getErrorMessage(err))
    })
  }, [config.theme, handleUpdateConfig, toast])

  const handleSelectTheme = useCallback(
    (next: ThemeMode) => {
      if (next === config.theme) return
      void handleUpdateConfig({ theme: next }).catch((err) => {
        toast.error(getErrorMessage(err))
      })
    },
    [config.theme, handleUpdateConfig, toast]
  )

  const handleToggleRecording = useCallback(async () => {
    if (recordingBusy || !window.meetingRelay?.recording) return
    setRecordingBusy(true)
    try {
      if (recordingState.isRecording) {
        const stoppedMeeting = await window.meetingRelay.recording.stop()
        if (stoppedMeeting) {
          setMeetings((prev) => {
            const rest = prev.filter((m) => m.id !== stoppedMeeting.id)
            return sortMeetingsNewestFirst([stoppedMeeting, ...rest])
          })
          setSelectedMeetingId(stoppedMeeting.id)
          setActiveView('meetings')
          setDetailRefreshNonce((n) => n + 1)
        }
      } else {
        const nextState = await window.meetingRelay.recording.start()
        setRecordingState(nextState)
        if (nextState.meetingId) {
          setSelectedMeetingId(nextState.meetingId)
        }
      }
    } catch (err) {
      toast.error(getErrorMessage(err))
    } finally {
      setRecordingBusy(false)
    }
  }, [recordingBusy, recordingState.isRecording, toast])

  const handleRespondPrompt = useCallback(
    async (candidateId: string, action: PromptResponseAction) => {
      if (promptBusy || !window.meetingRelay?.detector) return
      setPromptBusy(true)
      try {
        await window.meetingRelay.detector.respondPrompt(candidateId, action)
        setPromptCandidate(null)
        if (action === 'ignore-app' && window.meetingRelay.config) {
          const fresh = await window.meetingRelay.config.get()
          if (fresh) setConfig(fresh)
        }
      } catch (err) {
        toast.error(getErrorMessage(err))
      } finally {
        setPromptBusy(false)
      }
    },
    [promptBusy, toast]
  )

  const handleOpenDataFolder = useCallback(async () => {
    try {
      const target = config.storageRoot || appInfo?.dataRoot
      if (target && window.meetingRelay?.app) {
        await window.meetingRelay.app.openPath(target)
      }
    } catch (err) {
      toast.error(getErrorMessage(err))
    }
  }, [config.storageRoot, appInfo?.dataRoot, toast])

  const handleOpenSettingsTab = useCallback((tab: 'asr' | 'ai' | 'integrations') => {
    setSettingsTab(tab)
    setActiveView('settings')
  }, [])

  const handleSidebarOpenSettingsTab = useCallback((tab: SettingsTabId) => {
    setSettingsTab(tab)
    setActiveView('settings')
  }, [])

  const handleSelectMeetingFromSidebar = useCallback((meetingId: string) => {
    setSelectedMeetingId(meetingId)
    setActiveView('meetings')
  }, [])

  const sidebarWorkspaceStats = useMemo<SidebarWorkspaceStats>(() => {
    const now = new Date()
    let todayMeetingsCount = 0
    let todayDurationSec = 0
    let recent7DaysCount = 0
    let totalDurationSec = 0

    for (const meeting of meetings) {
      const dur = Number.isFinite(meeting.durationSec) && meeting.durationSec > 0 ? meeting.durationSec : 0
      totalDurationSec += dur
      const bucket = getDateGroupKey(meeting.startedAt || meeting.createdAt, now)
      if (bucket === 'today') {
        todayMeetingsCount++
        todayDurationSec += dur
        recent7DaysCount++
      } else if (bucket === 'yesterday' || bucket === 'last7days') {
        recent7DaysCount++
      }
    }

    return {
      totalMeetings: meetings.length,
      todayMeetingsCount,
      todayDurationSec,
      recent7DaysCount,
      totalDurationSec
    }
  }, [meetings])

  const sidebarActivePipelines = useMemo<SidebarActivePipeline[]>(() => {
    const byId = new Map<string, SidebarActivePipeline>()
    const titleLookup = new Map<string, string>()
    for (const m of meetings) {
      titleLookup.set(m.id, m.title)
    }

    for (const [meetingId, event] of Object.entries(pipelineByMeeting)) {
      if (event.stage === 'done' || event.stage === 'error') continue
      byId.set(meetingId, {
        meetingId,
        title: titleLookup.get(meetingId) || meetingId,
        stage: event.stage,
        progress: event.progress
      })
    }

    for (const m of meetings) {
      if ((m.status === 'transcribing' || m.status === 'summarizing') && !byId.has(m.id)) {
        byId.set(m.id, {
          meetingId: m.id,
          title: m.title,
          stage: m.status === 'summarizing' ? 'summarizing' : 'transcribing',
          progress: 0
        })
      }
    }

    return Array.from(byId.values())
  }, [meetings, pipelineByMeeting])

  const sidebarAsrSummary = useMemo<SidebarEngineSummary>(() => {
    const preset = getAsrPreset(config.asr.provider)
    const requiresKey = preset?.requiresApiKey ?? true
    const ready = !secretStatus || !requiresKey || secretStatus.hasAsrApiKey
    return {
      label:
        (config.locale === 'zh-CN' ? preset?.nameZh : preset?.nameEn) || config.asr.provider,
      model: config.asr.model || preset?.defaultModel || config.asr.provider,
      ready
    }
  }, [config.asr.provider, config.asr.model, config.locale, secretStatus])

  const sidebarAiSummary = useMemo<SidebarEngineSummary>(() => {
    const preset = getAiPreset(config.ai.presetId)
    const requiresKey = preset?.requiresApiKey ?? true
    const ready = !secretStatus || !requiresKey || secretStatus.hasAiApiKey
    return {
      label:
        (config.locale === 'zh-CN' ? preset?.nameZh : preset?.nameEn) || config.ai.presetId,
      model: config.ai.model || preset?.defaultModel || config.ai.presetId,
      ready
    }
  }, [config.ai.presetId, config.ai.model, config.locale, secretStatus])

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-[#F7F8FA] text-[#0F172A] dark:bg-[#0B0E14] dark:text-[#F1F5F9]">
      {/* Left Compact Navigation Rail */}
      <Sidebar
        activeView={activeView}
        onSelectView={setActiveView}
        locale={config.locale}
        theme={config.theme}
        onCycleTheme={handleCycleTheme}
        onSelectTheme={handleSelectTheme}
        recordingMode={config.recordingMode}
        detectionConfig={config.detection}
        detectorStatus={detectorStatus}
        recordingState={recordingState}
        recordingBusy={recordingBusy}
        onToggleRecording={() => void handleToggleRecording()}
        onOpenDataFolder={() => void handleOpenDataFolder()}
        onOpenSettingsTab={handleSidebarOpenSettingsTab}
        onSelectMeeting={handleSelectMeetingFromSidebar}
        appInfo={appInfo}
        liveDurationMs={liveDurationMs}
        workspaceStats={sidebarWorkspaceStats}
        corpusStats={corpusStats}
        storageStats={storageStats}
        activePipelines={sidebarActivePipelines}
        asrSummary={sidebarAsrSummary}
        aiSummary={sidebarAiSummary}
      />

      {/* Main Content Area with Slide-in Top Banners */}
      <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {/* Live Recording Banner */}
        <RecordingBanner
          recordingState={recordingState}
          liveDurationMs={liveDurationMs}
          locale={config.locale}
          stopping={recordingBusy}
          onStop={() => void handleToggleRecording()}
        />

        {/* Detected Meeting Ask Prompt Banner */}
        {!recordingState.isRecording && (
          <MeetingPromptBanner
            candidate={promptCandidate}
            locale={config.locale}
            busy={promptBusy}
            onRespond={(id, action) => void handleRespondPrompt(id, action)}
          />
        )}

        {/* Active Page View */}
        <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
          {activeView === 'meetings' && (
            <MeetingsPage
              locale={config.locale}
              config={config}
              secretStatus={secretStatus}
              templates={templates}
              meetings={meetings}
              loadingMeetings={loadingMeetings}
              selectedMeetingId={selectedMeetingId}
              onSelectMeetingId={setSelectedMeetingId}
              onMeetingsUpdated={setMeetings}
              pipelineByMeeting={pipelineByMeeting}
              streamingByMeeting={streamingByMeeting}
              isRecording={recordingState.isRecording}
              recordingBusy={recordingBusy}
              onToggleRecording={() => void handleToggleRecording()}
              onOpenSettingsTab={handleOpenSettingsTab}
              detailRefreshNonce={detailRefreshNonce}
            />
          )}

          {activeView === 'corpus' && <CorpusPage locale={config.locale} />}

          {activeView === 'settings' && (
            <SettingsPage
              activeTab={settingsTab}
              onSelectTab={setSettingsTab}
              config={config}
              secretStatus={secretStatus}
              appInfo={appInfo}
              templates={templates}
              onUpdateConfig={handleUpdateConfig}
              onResetConfig={handleResetConfig}
              onSecretStatusChange={setSecretStatus}
              onTemplatesChange={setTemplates}
            />
          )}
        </div>
      </main>
    </div>
  )
}
