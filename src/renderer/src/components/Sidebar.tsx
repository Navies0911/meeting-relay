import {
  BookOpen,
  FolderOpen,
  Mic,
  Monitor,
  Moon,
  Radio,
  Settings,
  Square,
  Sun
} from 'lucide-react'
import { t } from '../../../shared/i18n'
import type {
  AppInfo,
  DetectorStatus,
  LocaleCode,
  RecordingMode,
  RecordingState,
  ThemeMode
} from '../../../shared/types'
import { formatDurationMs } from '../lib/format'
import { ui } from '../lib/uiText'

export type NavView = 'meetings' | 'corpus' | 'settings'

interface SidebarProps {
  activeView: NavView
  onSelectView: (view: NavView) => void
  locale: LocaleCode
  theme: ThemeMode
  onCycleTheme: () => void
  recordingMode: RecordingMode
  detectorStatus: DetectorStatus | null
  recordingState: RecordingState
  recordingBusy: boolean
  onToggleRecording: () => void
  onOpenDataFolder: () => void
  appInfo: AppInfo | null
  liveDurationMs: number
}

export function Sidebar({
  activeView,
  onSelectView,
  locale,
  theme,
  onCycleTheme,
  recordingMode,
  detectorStatus,
  recordingState,
  recordingBusy,
  onToggleRecording,
  onOpenDataFolder,
  appInfo,
  liveDurationMs
}: SidebarProps) {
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

  // Compute refined detector live status dot & copy
  const getDetectorDisplay = (): { dotClass: string; pulse: boolean; text: string; title?: string } => {
    if (recordingState.isRecording) {
      return {
        dotClass: 'bg-rose-500',
        pulse: true,
        text: ui(locale, 'rail.detectorRecording')
      }
    }
    if (recordingMode === 'manual' || detectorStatus?.state === 'disabled') {
      return {
        dotClass: 'bg-slate-400 dark:bg-slate-500',
        pulse: false,
        text:
          recordingMode === 'manual'
            ? ui(locale, 'rail.detectorManual')
            : ui(locale, 'rail.detectorDisabled')
      }
    }
    switch (detectorStatus?.state) {
      case 'error':
        return {
          dotClass: 'bg-rose-500',
          pulse: false,
          text: ui(locale, 'rail.detectorError'),
          title: detectorStatus.error
        }
      case 'prompting':
        return {
          dotClass: 'bg-amber-500',
          pulse: true,
          text: ui(locale, 'rail.detectorPrompting')
        }
      case 'candidate':
        return {
          dotClass: 'bg-amber-400',
          pulse: true,
          text: ui(locale, 'rail.detectorCandidate')
        }
      case 'cooldown':
        return {
          dotClass: 'bg-sky-400',
          pulse: false,
          text: ui(locale, 'rail.detectorCooldown')
        }
      case 'idle':
      default:
        return {
          dotClass: 'bg-emerald-500',
          pulse: true,
          text: ui(locale, 'rail.detectorIdle')
        }
    }
  }

  const detectorDisplay = getDetectorDisplay()

  const themeLabel =
    theme === 'light'
      ? t(locale, 'settings.themeLight')
      : theme === 'dark'
        ? t(locale, 'settings.themeDark')
        : t(locale, 'settings.themeSystem')

  return (
    <aside className="flex h-full w-[196px] shrink-0 flex-col border-r border-[#E6EAF2] bg-white px-3 py-4 select-none xl:w-[216px] dark:border-white/[0.07] dark:bg-[#10141F]">
      {/* Brand mark */}
      <div className="mb-5 flex items-center gap-2.5 px-2">
        <div className="flex h-8.5 w-8.5 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-[#5B54F0] via-[#4F46E5] to-[#7C3AED] text-white shadow-md shadow-indigo-500/25 ring-1 ring-white/20">
          <svg
            viewBox="0 0 24 24"
            fill="none"
            className="h-4.5 w-4.5"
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
        <div className="min-w-0">
          <div className="truncate text-[14px] leading-tight font-semibold tracking-tight text-[#0F172A] dark:text-[#F8FAFC]">
            {t(locale, 'app.name')}
          </div>
          <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-[#64748B] dark:text-[#94A3B8]">
            <span className="font-mono">v{appInfo?.version ?? '0.3.0'}</span>
            <span className="text-slate-300 dark:text-slate-700">·</span>
            <span className="rounded bg-emerald-500/10 px-1 py-0.25 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
              Local
            </span>
          </div>
        </div>
      </div>

      {/* 3 Core Destinations */}
      <nav className="flex flex-col gap-1" aria-label="Main navigation">
        {navItems.map((item) => {
          const Icon = item.icon
          const isActive = activeView === item.id
          return (
            <button
              key={item.id}
              type="button"
              data-testid={item.testId}
              onClick={() => onSelectView(item.id)}
              className={`group flex items-center gap-2.5 rounded-xl px-3 py-2.5 text-[13.5px] font-medium transition-all duration-150 focus-visible:ring-2 focus-visible:ring-indigo-500/40 focus-visible:outline-none ${
                isActive
                  ? 'bg-indigo-50/90 text-[#4338CA] dark:bg-indigo-500/15 dark:text-indigo-300'
                  : 'text-[#4B5563] hover:bg-[#F8F9FB] hover:text-[#111827] dark:text-[#9CA3AF] dark:hover:bg-[#1C202B] dark:hover:text-[#F3F4F6]'
              }`}
            >
              <Icon
                className={`h-4 w-4 shrink-0 transition-colors ${
                  isActive
                    ? 'text-[#4F46E5] dark:text-indigo-400'
                    : 'text-[#6B7280] group-hover:text-[#374151] dark:text-[#6B7280] dark:group-hover:text-slate-300'
                }`}
              />
              <span className="truncate">{item.label}</span>
              {item.id === 'meetings' && recordingState.isRecording && (
                <span className="ml-auto inline-flex h-2 w-2 rounded-full bg-rose-500">
                  <span className="inline-flex h-2 w-2 animate-ping rounded-full bg-rose-400 opacity-75" />
                </span>
              )}
            </button>
          )
        })}
      </nav>

      {/* Bottom Controls */}
      <div className="mt-auto flex flex-col gap-2.5 pt-4">
        {/* Primary Start / Stop Recording Button */}
        <button
          type="button"
          data-testid="btn-toggle-recording"
          disabled={recordingBusy}
          onClick={onToggleRecording}
          className={`flex w-full items-center justify-center gap-2 rounded-xl px-3.5 py-2.5 text-[13px] font-semibold transition-all duration-150 active:scale-[0.98] focus-visible:ring-2 focus-visible:ring-indigo-500/40 focus-visible:outline-none disabled:opacity-60 ${
            recordingState.isRecording
              ? 'bg-gradient-to-b from-rose-500 to-rose-600 text-white shadow-sm shadow-rose-500/25 hover:from-rose-600 hover:to-rose-700'
              : 'mr-btn-primary text-white'
          }`}
        >
          {recordingState.isRecording ? (
            <>
              <Square className="h-3.5 w-3.5 fill-current" />
              <span>{t(locale, 'action.stopRecording')}</span>
              <span className="ml-0.5 font-mono text-[11.5px] font-medium tabular-nums opacity-90">
                {formatDurationMs(liveDurationMs)}
              </span>
            </>
          ) : (
            <>
              <Mic className="h-4 w-4" />
              <span>{t(locale, 'action.startRecording')}</span>
            </>
          )}
        </button>

        {/* Live Detector Status Pill */}
        <div
          title={detectorDisplay.title || detectorDisplay.text}
          className="flex items-center gap-2 rounded-xl border border-[#E6EAF2] bg-[#F5F7FB] px-2.5 py-2 dark:border-white/[0.07] dark:bg-[#151A28]"
        >
          <span className="relative flex h-2 w-2 shrink-0">
            {detectorDisplay.pulse && (
              <span
                className={`absolute inline-flex h-full w-full animate-ping rounded-full opacity-60 ${detectorDisplay.dotClass}`}
              />
            )}
            <span className={`relative inline-flex h-2 w-2 rounded-full ${detectorDisplay.dotClass}`} />
          </span>
          <span className="truncate text-[11.5px] leading-tight text-[#4B5563] dark:text-[#9CA3AF]">
            {detectorDisplay.text}
          </span>
        </div>

        {/* Footer Utility Icons: Theme toggle + Local Storage shortcut */}
        <div className="flex items-center justify-between gap-1.5 border-t border-[#ECEEF2] pt-2.5 dark:border-[#252A36]">
          <button
            type="button"
            data-testid="theme-toggle"
            onClick={onCycleTheme}
            title={`${ui(locale, 'rail.switchTheme')} (${themeLabel})`}
            className="flex flex-1 items-center justify-center gap-1.5 rounded-lg px-2 py-1.5 text-[12px] font-medium text-[#6B7280] transition-colors hover:bg-[#F3F4F6] hover:text-[#111827] dark:text-[#9CA3AF] dark:hover:bg-[#1C202B] dark:hover:text-[#F3F4F6]"
          >
            {theme === 'light' && <Sun className="h-3.5 w-3.5" />}
            {theme === 'dark' && <Moon className="h-3.5 w-3.5" />}
            {theme === 'system' && <Monitor className="h-3.5 w-3.5" />}
            <span className="truncate">{themeLabel}</span>
          </button>

          <div className="h-4 w-px bg-[#ECEEF2] dark:bg-[#252A36]" />

          <button
            type="button"
            onClick={onOpenDataFolder}
            title={ui(locale, 'rail.openDataDir')}
            aria-label={ui(locale, 'rail.openDataDir')}
            className="flex items-center justify-center rounded-lg p-1.5 text-[#6B7280] transition-colors hover:bg-[#F3F4F6] hover:text-[#111827] dark:text-[#9CA3AF] dark:hover:bg-[#1C202B] dark:hover:text-[#F3F4F6]"
          >
            <FolderOpen className="h-4 w-4" />
          </button>
        </div>
      </div>
    </aside>
  )
}
