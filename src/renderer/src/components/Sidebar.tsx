import { useMemo } from 'react'
import {
  BookOpen,
  ChevronRight,
  Cpu,
  FolderOpen,
  HardDrive,
  Loader2,
  Mic,
  Monitor,
  Moon,
  Radio,
  Settings,
  Sparkles,
  Square,
  Sun
} from 'lucide-react'
import { t } from '../../../shared/i18n'
import { MEETING_APP_PRESETS } from '../../../shared/presets'
import type {
  AppInfo,
  DetectionConfig,
  DetectorStatus,
  LocaleCode,
  PipelineStage,
  RecordingMode,
  RecordingState,
  StorageStats,
  ThemeMode
} from '../../../shared/types'
import { formatBytes, formatDurationMs, getCleanDisplayTitle } from '../lib/format'
import { ui } from '../lib/uiText'

export type NavView = 'meetings' | 'corpus' | 'settings'
export type SidebarSettingsTab = 'detection' | 'audio' | 'asr' | 'ai' | 'integrations' | 'general'

export interface SidebarActivePipeline {
  meetingId: string
  title: string
  stage: PipelineStage
  progress: number
}

export interface SidebarEngineSummary {
  label: string
  model: string
  ready: boolean
}

export interface SidebarWorkspaceStats {
  totalMeetings: number
  todayMeetingsCount: number
  todayDurationSec: number
  recent7DaysCount: number
  totalDurationSec: number
}

export interface SidebarCorpusStats {
  total: number
  enabled: number
}

interface SidebarProps {
  activeView: NavView
  onSelectView: (view: NavView) => void
  locale: LocaleCode
  theme: ThemeMode
  onCycleTheme: () => void
  onSelectTheme?: (theme: ThemeMode) => void
  recordingMode: RecordingMode
  detectionConfig?: DetectionConfig
  detectorStatus: DetectorStatus | null
  recordingState: RecordingState
  recordingBusy: boolean
  onToggleRecording: () => void
  onOpenDataFolder: () => void
  onOpenSettingsTab?: (tab: SidebarSettingsTab) => void
  onSelectMeeting?: (meetingId: string) => void
  appInfo: AppInfo | null
  liveDurationMs: number
  workspaceStats?: SidebarWorkspaceStats
  corpusStats?: SidebarCorpusStats | null
  storageStats?: StorageStats | null
  activePipelines?: SidebarActivePipeline[]
  asrSummary?: SidebarEngineSummary
  aiSummary?: SidebarEngineSummary
}

const SHORT_APP_NAMES: Record<string, { zh: string; en: string }> = {
  feishu: { zh: '飞书', en: 'Feishu' },
  wechat: { zh: '微信', en: 'WeChat' },
  'tencent-meeting': { zh: '腾讯会议', en: 'Tencent' },
  wecom: { zh: '企业微信', en: 'WeCom' },
  dingtalk: { zh: '钉钉', en: 'DingTalk' },
  zoom: { zh: 'Zoom', en: 'Zoom' },
  teams: { zh: 'Teams', en: 'Teams' },
  browser: { zh: '浏览器', en: 'Browser' }
}

function formatCompactDuration(totalSec: number, locale: LocaleCode): string {
  const isZh = locale === 'zh-CN'
  if (!Number.isFinite(totalSec) || totalSec <= 0) {
    return isZh ? '0 分钟' : '0m'
  }
  const rounded = Math.round(totalSec)
  if (rounded < 60) {
    return isZh ? '<1 分钟' : '<1m'
  }
  const totalMins = Math.round(rounded / 60)
  if (totalMins < 60) {
    return isZh ? `${totalMins} 分钟` : `${totalMins}m`
  }
  const hrs = Math.floor(totalMins / 60)
  const mins = totalMins % 60
  return mins > 0 ? `${hrs}h ${mins}m` : `${hrs}h`
}

export function Sidebar({
  activeView,
  onSelectView,
  locale,
  theme,
  onCycleTheme,
  onSelectTheme,
  recordingMode,
  detectionConfig,
  detectorStatus,
  recordingState,
  recordingBusy,
  onToggleRecording,
  onOpenDataFolder,
  onOpenSettingsTab,
  onSelectMeeting,
  appInfo,
  liveDurationMs,
  workspaceStats,
  corpusStats,
  storageStats,
  activePipelines = [],
  asrSummary,
  aiSummary
}: SidebarProps) {
  const isZh = locale === 'zh-CN'
  const lbl = (zh: string, en: string) => (isZh ? zh : en)

  const totalMeetings = workspaceStats?.totalMeetings ?? 0
  const todayMeetingsCount = workspaceStats?.todayMeetingsCount ?? 0
  const todayDurationSec = workspaceStats?.todayDurationSec ?? 0
  const recent7DaysCount = workspaceStats?.recent7DaysCount ?? 0
  const totalDurationSec = workspaceStats?.totalDurationSec ?? 0

  const hasSetupWarning = Boolean(
    (asrSummary && !asrSummary.ready) || (aiSummary && !aiSummary.ready)
  )

  const navItems: Array<{
    id: NavView
    testId: string
    label: string
    icon: typeof Radio
  }> = [
    {
      id: 'meetings',
      testId: 'nav-meetings',
      label: ui(locale, 'rail.meetings'),
      icon: Radio
    },
    {
      id: 'corpus',
      testId: 'nav-corpus',
      label: ui(locale, 'rail.corpus'),
      icon: BookOpen
    },
    {
      id: 'settings',
      testId: 'nav-settings',
      label: ui(locale, 'rail.settings'),
      icon: Settings
    }
  ]

  // Derive active monitored meeting apps cleanly from detection rules
  const monitoredApps = useMemo(() => {
    const rules = detectionConfig?.appRules
    const activeNames: string[] = []
    for (const preset of MEETING_APP_PRESETS) {
      const rule = rules?.[preset.id]
      const isEnabled = rule ? rule.enabled && rule.action !== 'ignore' : true
      if (isEnabled) {
        const short = SHORT_APP_NAMES[preset.id]
        activeNames.push(short ? (isZh ? short.zh : short.en) : isZh ? preset.nameZh : preset.nameEn)
      }
    }
    const customCount = detectionConfig?.customProcessNames?.filter((n) => n.trim()).length ?? 0
    return {
      visible: activeNames.slice(0, 3),
      overflow: Math.max(0, activeNames.length - 3) + customCount,
      allTooltip:
        activeNames.length > 0
          ? activeNames.join(isZh ? '、' : ', ') +
            (customCount > 0 ? (isZh ? ` 等 +${customCount} 自定义进程` : ` +${customCount} custom`) : '')
          : isZh
            ? '未启用监测应用'
            : 'No monitored apps enabled'
    }
  }, [detectionConfig, isZh])

  const isDetectionLive =
    recordingMode !== 'manual' &&
    detectionConfig?.enabled !== false &&
    detectorStatus?.state !== 'disabled'

  const getDetectorMeta = (): {
    dotClass: string
    pulse: boolean
    title: string
    tooltip?: string
  } => {
    if (recordingState.isRecording) {
      return {
        dotClass: 'bg-rose-500',
        pulse: true,
        title: ui(locale, 'rail.detectorRecording')
      }
    }
    if (recordingMode === 'manual') {
      return {
        dotClass: 'bg-slate-400 dark:bg-slate-500',
        pulse: false,
        title: ui(locale, 'rail.detectorManual')
      }
    }
    if (detectionConfig?.enabled === false || detectorStatus?.state === 'disabled') {
      return {
        dotClass: 'bg-slate-400 dark:bg-slate-500',
        pulse: false,
        title: ui(locale, 'rail.detectorDisabled')
      }
    }
    switch (detectorStatus?.state) {
      case 'error':
        return {
          dotClass: 'bg-rose-500',
          pulse: false,
          title: ui(locale, 'rail.detectorError'),
          tooltip: detectorStatus.error
        }
      case 'prompting':
        return {
          dotClass: 'bg-amber-500',
          pulse: true,
          title: lbl('发现会议 · 待确认', 'Meeting detected')
        }
      case 'candidate':
        return {
          dotClass: 'bg-amber-400',
          pulse: true,
          title: lbl('检测到活动音频', 'Audio detected')
        }
      case 'cooldown':
        return {
          dotClass: 'bg-sky-400',
          pulse: false,
          title: ui(locale, 'rail.detectorCooldown')
        }
      case 'idle':
      default:
        return {
          dotClass: 'bg-emerald-500',
          pulse: true,
          title: lbl('自动感知中', 'Auto-watching')
        }
    }
  }

  const detectorMeta = getDetectorMeta()

  const modeShortBadge =
    recordingMode === 'auto'
      ? lbl('自动', 'Auto')
      : recordingMode === 'ask'
        ? lbl('询问', 'Ask')
        : lbl('手动', 'Manual')

  const primaryPipeline = activePipelines[0] ?? null

  const storageBytesLabel = useMemo(() => {
    if (!storageStats) return isZh ? '100% 本地' : '100% Local'
    const totalUsed = (storageStats.totalAudioBytes || 0) + (storageStats.totalDbBytes || 0)
    return formatBytes(totalUsed)
  }, [storageStats, isZh])

  const handleThemePick = (next: ThemeMode) => {
    if (onSelectTheme) {
      onSelectTheme(next)
    } else if (next !== theme) {
      onCycleTheme()
    }
  }

  const micMeterPct = Math.min(100, Math.max(6, Math.round((recordingState.micLevel || 0) * 100)))
  const sysMeterPct = Math.min(100, Math.max(6, Math.round((recordingState.sysLevel || 0) * 100)))

  const themeOptions: Array<{ id: ThemeMode; icon: typeof Sun; title: string }> = [
    { id: 'light', icon: Sun, title: t(locale, 'settings.themeLight') },
    { id: 'dark', icon: Moon, title: t(locale, 'settings.themeDark') },
    { id: 'system', icon: Monitor, title: t(locale, 'settings.themeSystem') }
  ]

  return (
    <aside className="flex h-full w-[208px] shrink-0 flex-col border-r border-[#E6E9F0] bg-[#F8F9FC] px-3 pt-4 pb-3 select-none xl:w-[216px] dark:border-white/[0.07] dark:bg-[#0D1017]">
      {/* Top Brand Header */}
      <div className="mb-4 flex shrink-0 items-center gap-2.5 px-1.5">
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px] bg-gradient-to-b from-[#5B52F0] to-[#4338CA] text-white shadow-[0_2px_6px_rgba(79,70,229,0.26)] ring-1 ring-inset ring-white/20 dark:from-[#6366F1] dark:to-[#4F46E5] dark:shadow-[0_2px_8px_rgba(99,102,241,0.32)]">
          <svg
            viewBox="0 0 24 24"
            fill="none"
            className="h-4 w-4"
            stroke="currentColor"
            strokeWidth="2.1"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M4 12h2" />
            <path d="M8.5 8v8" />
            <path d="M12 5v14" />
            <path d="M15.5 8v8" />
            <path d="M18 12h2" />
          </svg>
        </div>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13.5px] leading-tight font-semibold tracking-[-0.015em] text-[#0F172A] dark:text-[#F8FAFC]">
            {t(locale, 'app.name')}
          </div>
          <div className="mt-0.5 flex items-center gap-1.5 text-[10.5px] text-[#64748B] dark:text-[#94A3B8]">
            <span className="font-mono tracking-tight">v{appInfo?.version ?? '0.4.1'}</span>
            <span className="text-slate-300 dark:text-slate-700">·</span>
            <span className="inline-flex items-center gap-1 font-medium text-emerald-600 dark:text-emerald-400">
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 dark:bg-emerald-400" />
              Local
            </span>
          </div>
        </div>
      </div>

      {/* Main Scrollable Sidebar Body */}
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto pr-0.5">
        {/* Section 1: Workspace Navigation */}
        <div className="mb-1.5 px-2 text-[10.5px] font-semibold tracking-[0.06em] uppercase text-[#94A3B8] dark:text-[#64748B]">
          {lbl('工作台', 'Workspace')}
        </div>
        <nav className="flex flex-col gap-0.5" aria-label="Main navigation">
          {navItems.map((item) => {
            const Icon = item.icon
            const isActive = activeView === item.id
            return (
              <button
                key={item.id}
                type="button"
                data-testid={item.testId}
                onClick={() => onSelectView(item.id)}
                className={`group flex h-9 items-center gap-2.5 rounded-xl px-2.5 text-[13px] font-medium transition-all duration-150 focus-visible:ring-2 focus-visible:ring-indigo-500/40 focus-visible:outline-none ${
                  isActive
                    ? 'bg-indigo-50/95 text-[#4338CA] ring-1 ring-inset ring-indigo-500/12 dark:bg-indigo-500/15 dark:text-indigo-300 dark:ring-indigo-400/20'
                    : 'text-[#475569] hover:bg-[#EFF2F8]/85 hover:text-[#0F172A] dark:text-[#94A3B8] dark:hover:bg-white/[0.05] dark:hover:text-[#F1F5F9]'
                }`}
              >
                <Icon
                  className={`h-4 w-4 shrink-0 transition-colors ${
                    isActive
                      ? 'text-[#4F46E5] dark:text-indigo-400'
                      : 'text-[#64748B] group-hover:text-[#334155] dark:text-[#64748B] dark:group-hover:text-slate-300'
                  }`}
                />
                <span className="truncate">{item.label}</span>

                {/* Right live metadata badges */}
                {item.id === 'meetings' && (
                  <span className="ml-auto flex items-center gap-1.5">
                    {recordingState.isRecording ? (
                      <span className="relative flex h-2 w-2" title={ui(locale, 'rail.recordingNow')}>
                        <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-rose-400 opacity-75" />
                        <span className="relative inline-flex h-2 w-2 rounded-full bg-rose-500" />
                      </span>
                    ) : activePipelines.length > 0 ? (
                      <Loader2 className="h-3 w-3 animate-spin text-[#4F46E5] dark:text-indigo-400" />
                    ) : null}
                    <span
                      className={`min-w-[20px] rounded-md px-1.5 py-[1px] text-center text-[11px] font-semibold tabular-nums transition-colors ${
                        isActive
                          ? 'bg-indigo-100/90 text-[#4338CA] dark:bg-indigo-500/25 dark:text-indigo-200'
                          : 'bg-[#ECEFF5] text-[#64748B] group-hover:bg-[#E2E7F0] group-hover:text-[#334155] dark:bg-white/[0.06] dark:text-[#94A3B8]'
                      }`}
                    >
                      {totalMeetings}
                    </span>
                  </span>
                )}

                {item.id === 'corpus' && corpusStats && (
                  <span
                    title={
                      isZh
                        ? `已启用 ${corpusStats.enabled} / 共 ${corpusStats.total} 条词条`
                        : `${corpusStats.enabled} enabled of ${corpusStats.total} terms`
                    }
                    className={`ml-auto min-w-[20px] rounded-md px-1.5 py-[1px] text-center text-[11px] font-semibold tabular-nums transition-colors ${
                      isActive
                        ? 'bg-indigo-100/90 text-[#4338CA] dark:bg-indigo-500/25 dark:text-indigo-200'
                        : 'bg-[#ECEFF5] text-[#64748B] group-hover:bg-[#E2E7F0] group-hover:text-[#334155] dark:bg-white/[0.06] dark:text-[#94A3B8]'
                    }`}
                  >
                    {corpusStats.enabled}
                  </span>
                )}

                {item.id === 'settings' && hasSetupWarning && (
                  <span
                    title={lbl('部分 API 密钥尚未配置', 'API key setup needed')}
                    className="ml-auto h-1.5 w-1.5 rounded-full bg-amber-500"
                  />
                )}
              </button>
            )
          })}
        </nav>

        {/* Section 2: Cohesive Capture & Auto-Detection Panel */}
        <div className="mt-4 mb-1.5 px-2 text-[10.5px] font-semibold tracking-[0.06em] uppercase text-[#94A3B8] dark:text-[#64748B]">
          {lbl('录制与感知', 'Capture')}
        </div>
        <div
          className={`rounded-2xl border p-2.5 transition-colors ${
            recordingState.isRecording
              ? 'border-rose-200/90 bg-rose-50/45 shadow-[0_1px_3px_rgba(244,63,94,0.08)] dark:border-rose-500/25 dark:bg-rose-500/[0.07]'
              : 'border-[#E5E9F2] bg-white shadow-[0_1px_2px_rgba(15,23,42,0.03)] dark:border-white/[0.07] dark:bg-[#131825] dark:shadow-none'
          }`}
        >
          {/* Interactive Detection Status Row -> Settings / Detection */}
          <button
            type="button"
            onClick={() => onOpenSettingsTab?.('detection')}
            title={
              detectorMeta.tooltip ||
              `${detectorMeta.title} · ${monitoredApps.allTooltip} (${lbl('点击配置会议感知', 'Click to configure detection')})`
            }
            className="group flex w-full items-center justify-between gap-1.5 rounded-lg px-0.5 py-0.5 text-left transition-colors hover:opacity-90 focus-visible:ring-2 focus-visible:ring-indigo-500/40 focus-visible:outline-none"
          >
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="relative flex h-2 w-2 shrink-0">
                {detectorMeta.pulse && (
                  <span
                    className={`absolute inline-flex h-full w-full animate-ping rounded-full opacity-60 ${detectorMeta.dotClass}`}
                  />
                )}
                <span className={`relative inline-flex h-2 w-2 rounded-full ${detectorMeta.dotClass}`} />
              </span>
              <span className="truncate text-[11.5px] font-semibold text-[#1E293B] dark:text-[#E2E8F0]">
                {detectorMeta.title}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-0.5">
              <span className="rounded-md bg-[#F1F4F9] px-1.5 py-[1px] text-[10px] font-medium text-[#64748B] dark:bg-white/[0.06] dark:text-[#94A3B8]">
                {modeShortBadge}
              </span>
              <ChevronRight className="h-3 w-3 text-[#94A3B8] transition-transform group-hover:translate-x-0.5 group-hover:text-[#475569] dark:text-[#64748B] dark:group-hover:text-slate-300" />
            </div>
          </button>

          {/* Contextual Middle Area: Live Recording Telemetry OR Monitored App Chips */}
          {recordingState.isRecording ? (
            <div className="mt-2 space-y-1.5 rounded-xl bg-white/80 px-2 py-1.5 dark:bg-black/20">
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span className="truncate font-medium text-[#334155] dark:text-slate-200">
                  {recordingState.appName || ui(locale, 'rec.manualLabel')}
                </span>
                <span className="shrink-0 font-mono text-[11px] font-semibold text-rose-600 tabular-nums dark:text-rose-400">
                  {formatDurationMs(liveDurationMs)}
                </span>
              </div>
              <div className="grid grid-cols-2 gap-1.5">
                <div className="flex items-center gap-1">
                  <span className="text-[9.5px] font-medium text-[#64748B] dark:text-[#94A3B8]">
                    {ui(locale, 'rec.meShort')}
                  </span>
                  <div className="h-1 flex-1 overflow-hidden rounded-full bg-rose-100 dark:bg-rose-950/60">
                    <div
                      className="h-full rounded-full bg-rose-500 transition-all duration-150"
                      style={{ width: `${micMeterPct}%` }}
                    />
                  </div>
                </div>
                <div className="flex items-center gap-1">
                  <span className="text-[9.5px] font-medium text-[#64748B] dark:text-[#94A3B8]">
                    {ui(locale, 'rec.remoteShort')}
                  </span>
                  <div className="h-1 flex-1 overflow-hidden rounded-full bg-indigo-100 dark:bg-indigo-950/60">
                    <div
                      className="h-full rounded-full bg-indigo-500 transition-all duration-150"
                      style={{ width: `${sysMeterPct}%` }}
                    />
                  </div>
                </div>
              </div>
            </div>
          ) : isDetectionLive ? (
            <div
              className="mt-2 flex flex-wrap items-center gap-1"
              title={monitoredApps.allTooltip}
            >
              {monitoredApps.visible.length > 0 ? (
                <>
                  {monitoredApps.visible.map((name) => (
                    <span
                      key={name}
                      className="rounded-md bg-[#F3F5F9] px-1.5 py-[2px] text-[10.5px] font-medium text-[#475569] dark:bg-white/[0.06] dark:text-[#94A3B8]"
                    >
                      {name}
                    </span>
                  ))}
                  {monitoredApps.overflow > 0 && (
                    <span className="rounded-md bg-[#F3F5F9] px-1.5 py-[2px] text-[10.5px] font-medium text-[#64748B] tabular-nums dark:bg-white/[0.05] dark:text-[#64748B]">
                      +{monitoredApps.overflow}
                    </span>
                  )}
                </>
              ) : (
                <span className="px-0.5 text-[11px] text-[#64748B] dark:text-[#94A3B8]">
                  {lbl('未启用监测应用', 'No apps watched')}
                </span>
              )}
            </div>
          ) : (
            <div className="mt-1.5 px-0.5 text-[11px] leading-snug text-[#64748B] dark:text-[#94A3B8]">
              {lbl('手动点击下方按钮即可录制', 'Start recording manually anytime')}
            </div>
          )}

          {/* Integrated Primary Start / Stop Recording CTA */}
          <button
            type="button"
            data-testid="btn-toggle-recording"
            disabled={recordingBusy}
            onClick={onToggleRecording}
            className={`mt-2.5 flex w-full items-center justify-center gap-1.5 rounded-xl px-3 py-2 text-[12.5px] font-semibold transition-all duration-150 active:scale-[0.98] focus-visible:ring-2 focus-visible:ring-indigo-500/40 focus-visible:outline-none disabled:opacity-60 ${
              recordingState.isRecording
                ? 'bg-gradient-to-b from-rose-500 to-rose-600 text-white shadow-xs shadow-rose-500/25 hover:from-rose-600 hover:to-rose-700'
                : 'mr-btn-primary text-white'
            }`}
          >
            {recordingState.isRecording ? (
              <>
                <Square className="h-3.5 w-3.5 fill-current" />
                <span>{t(locale, 'action.stopRecording')}</span>
              </>
            ) : (
              <>
                <Mic className="h-3.5 w-3.5" />
                <span>{t(locale, 'action.startRecording')}</span>
              </>
            )}
          </button>
        </div>

        {/* Section 3: Calm Workspace Overview & Local Readiness */}
        <div className="mt-4 mb-1.5 px-2 text-[10.5px] font-semibold tracking-[0.06em] uppercase text-[#94A3B8] dark:text-[#64748B]">
          {lbl('工作台概览', 'Overview')}
        </div>
        <div className="rounded-2xl border border-[#E5E9F2] bg-white p-2.5 shadow-[0_1px_2px_rgba(15,23,42,0.03)] dark:border-white/[0.07] dark:bg-[#131825] dark:shadow-none">
          {/* Today & Total Duration 2-column glance */}
          <div className="grid grid-cols-2 gap-1.5">
            <div className="rounded-xl bg-[#F6F8FC] px-2 py-2 dark:bg-white/[0.035]">
              <div className="text-[10.5px] font-medium text-[#64748B] dark:text-[#94A3B8]">
                {lbl('今日会议', 'Today')}
              </div>
              <div className="mt-1 flex h-[20px] items-baseline gap-0.5">
                <span className="text-[15px] leading-none font-semibold tracking-tight text-[#0F172A] tabular-nums dark:text-[#F8FAFC]">
                  {todayMeetingsCount}
                </span>
                {isZh && (
                  <span className="text-[10.5px] leading-none font-normal text-[#64748B] dark:text-[#94A3B8]">
                    场
                  </span>
                )}
              </div>
              <div className="mt-1 truncate text-[10px] text-[#64748B] tabular-nums dark:text-[#94A3B8]">
                {todayMeetingsCount > 0
                  ? formatCompactDuration(todayDurationSec, locale)
                  : lbl('暂无记录', 'No calls')}
              </div>
            </div>

            <div className="rounded-xl bg-[#F6F8FC] px-2 py-2 dark:bg-white/[0.035]">
              <div className="text-[10.5px] font-medium text-[#64748B] dark:text-[#94A3B8]">
                {lbl('累计时长', 'Total')}
              </div>
              <div className="mt-1 flex h-[20px] items-baseline">
                <span className="truncate text-[15px] leading-none font-semibold tracking-tight text-[#0F172A] tabular-nums dark:text-[#F8FAFC]">
                  {formatCompactDuration(totalDurationSec, locale)}
                </span>
              </div>
              <div className="mt-1 truncate text-[10px] text-[#64748B] tabular-nums dark:text-[#94A3B8]">
                {isZh ? `近7天 ${recent7DaysCount}场` : `${recent7DaysCount} in 7d`}
              </div>
            </div>
          </div>

          {/* Live Pipeline Mini-Item (shown only when transcribing / summarizing) */}
          {primaryPipeline && (
            <button
              type="button"
              onClick={() => onSelectMeeting?.(primaryPipeline.meetingId)}
              title={lbl('点击跳转查看处理进度', 'Click to inspect progress')}
              className="mt-2 w-full rounded-xl border border-indigo-200/75 bg-indigo-50/70 px-2.5 py-2 text-left transition-colors hover:bg-indigo-50 focus-visible:ring-2 focus-visible:ring-indigo-500/40 focus-visible:outline-none dark:border-indigo-500/25 dark:bg-indigo-500/[0.10] dark:hover:bg-indigo-500/[0.15]"
            >
              <div className="flex items-center justify-between gap-1.5">
                <span className="flex min-w-0 items-center gap-1.5 text-[11px] font-semibold text-[#4338CA] dark:text-indigo-300">
                  {primaryPipeline.stage === 'summarizing' ? (
                    <Sparkles className="h-3 w-3 shrink-0 animate-pulse" />
                  ) : (
                    <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
                  )}
                  <span className="truncate">
                    {primaryPipeline.stage === 'summarizing'
                      ? lbl('AI 润色中', 'Summarizing')
                      : lbl('转写中', 'Transcribing')}
                  </span>
                </span>
                <span className="flex shrink-0 items-center gap-1 font-mono text-[10.5px] font-semibold text-[#4F46E5] tabular-nums dark:text-indigo-300">
                  {primaryPipeline.progress > 0 ? `${Math.round(primaryPipeline.progress)}%` : '…'}
                  {activePipelines.length > 1 && (
                    <span className="rounded bg-indigo-200/70 px-1 text-[9.5px] dark:bg-indigo-500/30">
                      +{activePipelines.length - 1}
                    </span>
                  )}
                </span>
              </div>
              <div className="mt-1 truncate text-[11px] text-[#475569] dark:text-slate-300">
                {getCleanDisplayTitle(primaryPipeline.title, undefined, locale)}
              </div>
              <div className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-indigo-100 dark:bg-indigo-950/80">
                <div
                  className="mr-progress-bar h-full rounded-full transition-all duration-300"
                  style={{ width: `${Math.max(10, Math.min(100, primaryPipeline.progress || 15))}%` }}
                />
              </div>
            </button>
          )}

          {/* Local Engine & Storage Quick-Status Rows */}
          <div className="mt-2.5 space-y-0.5 border-t border-[#EFF2F7] pt-2 dark:border-white/[0.06]">
            {asrSummary && (
              <button
                type="button"
                onClick={() => onOpenSettingsTab?.('asr')}
                title={`${asrSummary.label} · ${asrSummary.model}`}
                className="flex w-full items-center justify-between gap-2 rounded-lg px-1.5 py-1 text-[11px] transition-colors hover:bg-[#F4F6FA] focus-visible:ring-2 focus-visible:ring-indigo-500/40 focus-visible:outline-none dark:hover:bg-white/[0.05]"
              >
                <span className="flex shrink-0 items-center gap-1.5 text-[#64748B] dark:text-[#94A3B8]">
                  <Cpu className="h-3 w-3 text-[#94A3B8] dark:text-[#64748B]" />
                  <span>{lbl('转写', 'ASR')}</span>
                </span>
                <span className="flex min-w-0 items-center gap-1.5">
                  <span
                    className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                      asrSummary.ready ? 'bg-emerald-500' : 'bg-amber-500'
                    }`}
                  />
                  <span
                    className={`truncate font-mono text-[10.5px] ${
                      asrSummary.ready
                        ? 'text-[#334155] dark:text-slate-300'
                        : 'font-sans font-medium text-amber-600 dark:text-amber-400'
                    }`}
                  >
                    {asrSummary.ready ? asrSummary.model : lbl('待配置', 'Setup')}
                  </span>
                </span>
              </button>
            )}

            {aiSummary && (
              <button
                type="button"
                onClick={() => onOpenSettingsTab?.('ai')}
                title={`${aiSummary.label} · ${aiSummary.model}`}
                className="flex w-full items-center justify-between gap-2 rounded-lg px-1.5 py-1 text-[11px] transition-colors hover:bg-[#F4F6FA] focus-visible:ring-2 focus-visible:ring-indigo-500/40 focus-visible:outline-none dark:hover:bg-white/[0.05]"
              >
                <span className="flex shrink-0 items-center gap-1.5 text-[#64748B] dark:text-[#94A3B8]">
                  <Sparkles className="h-3 w-3 text-[#94A3B8] dark:text-[#64748B]" />
                  <span>{lbl('纪要', 'AI')}</span>
                </span>
                <span className="flex min-w-0 items-center gap-1.5">
                  <span
                    className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                      aiSummary.ready ? 'bg-emerald-500' : 'bg-amber-500'
                    }`}
                  />
                  <span
                    className={`truncate font-mono text-[10.5px] ${
                      aiSummary.ready
                        ? 'text-[#334155] dark:text-slate-300'
                        : 'font-sans font-medium text-amber-600 dark:text-amber-400'
                    }`}
                  >
                    {aiSummary.ready ? aiSummary.model : lbl('待配置', 'Setup')}
                  </span>
                </span>
              </button>
            )}

            <button
              type="button"
              onClick={() => onOpenSettingsTab?.('audio')}
              title={
                storageStats
                  ? `${lbl('本地存储占用', 'Local storage')}: ${storageBytesLabel}`
                  : lbl('管理本地存储目录', 'Manage local storage')
              }
              className="flex w-full items-center justify-between gap-2 rounded-lg px-1.5 py-1 text-[11px] transition-colors hover:bg-[#F4F6FA] focus-visible:ring-2 focus-visible:ring-indigo-500/40 focus-visible:outline-none dark:hover:bg-white/[0.05]"
            >
              <span className="flex shrink-0 items-center gap-1.5 text-[#64748B] dark:text-[#94A3B8]">
                <HardDrive className="h-3 w-3 text-[#94A3B8] dark:text-[#64748B]" />
                <span>{lbl('存储', 'Disk')}</span>
              </span>
              <span className="truncate font-medium text-[#334155] tabular-nums dark:text-slate-300">
                {storageBytesLabel}
              </span>
            </button>
          </div>
        </div>
      </div>

      {/* Pinned Footer: Segmented Theme Switcher + Open Local Data Directory */}
      <div className="mt-3 flex shrink-0 items-center justify-between gap-2 border-t border-[#E6EAF2] pt-2.5 dark:border-white/[0.07]">
        <div
          role="group"
          data-testid="theme-toggle"
          aria-label={ui(locale, 'rail.switchTheme')}
          className="inline-flex shrink-0 items-center rounded-lg bg-[#ECEFF5] p-0.5 dark:bg-white/[0.06]"
        >
          {themeOptions.map((opt) => {
            const Icon = opt.icon
            const selected = theme === opt.id
            return (
              <button
                key={opt.id}
                type="button"
                data-testid={`theme-${opt.id}`}
                aria-pressed={selected}
                aria-label={opt.title}
                title={`${ui(locale, 'rail.switchTheme')} · ${opt.title}`}
                onClick={() => handleThemePick(opt.id)}
                className={`flex h-6 w-7 items-center justify-center rounded-md transition-all focus-visible:ring-2 focus-visible:ring-indigo-500/40 focus-visible:outline-none ${
                  selected
                    ? 'bg-white text-[#0F172A] shadow-2xs ring-1 ring-black/[0.04] dark:bg-[#1E2538] dark:text-[#F8FAFC] dark:ring-white/[0.08]'
                    : 'text-[#64748B] hover:text-[#1E293B] dark:text-[#64748B] dark:hover:text-[#CBD5E1]'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
              </button>
            )
          })}
        </div>

        <button
          type="button"
          onClick={onOpenDataFolder}
          title={ui(locale, 'rail.openDataDir')}
          aria-label={ui(locale, 'rail.openDataDir')}
          className="flex h-7 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-lg border border-transparent px-2 text-[11.5px] font-medium text-[#64748B] transition-colors hover:border-[#E2E7F0] hover:bg-white hover:text-[#0F172A] focus-visible:ring-2 focus-visible:ring-indigo-500/40 focus-visible:outline-none dark:text-[#94A3B8] dark:hover:border-white/[0.08] dark:hover:bg-white/[0.05] dark:hover:text-[#F1F5F9]"
        >
          <FolderOpen className="h-3.5 w-3.5 shrink-0" />
          <span className="truncate">{lbl('数据目录', 'Data')}</span>
        </button>
      </div>
    </aside>
  )
}
