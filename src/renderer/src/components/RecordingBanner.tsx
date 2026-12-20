import { useState } from 'react'
import { AlertTriangle, Headphones, Mic, Square } from 'lucide-react'
import type { LocaleCode, RecordingState } from '../../../shared/types'
import { formatDurationMs } from '../lib/format'
import { ui } from '../lib/uiText'
import { AppBadge } from './AppBadge'

interface RecordingBannerProps {
  recordingState: RecordingState
  liveDurationMs: number
  locale: LocaleCode
  stopping: boolean
  onStop: () => void
}

function LevelMeter({
  label,
  level,
  colorClass,
  icon
}: {
  label: string
  level: number
  colorClass: string
  icon: 'mic' | 'sys'
}) {
  // Clamp level to [0, 1] and apply perceptual sqrt boost so conversational speech reads smoothly
  const clamped = Math.max(0, Math.min(1, Number.isFinite(level) ? level : 0))
  const visualPct = Math.round(Math.min(100, Math.pow(clamped, 0.55) * 100))
  const bars = 8

  return (
    <div
      className="flex items-center gap-1.5"
      aria-label={`${label} ${visualPct}%`}
    >
      <span className="flex items-center gap-1 text-[11.5px] font-medium text-[#4B5563] dark:text-[#9CA3AF]">
        {icon === 'mic' ? (
          <Mic className="h-3 w-3 text-indigo-500 dark:text-indigo-400" />
        ) : (
          <Headphones className="h-3 w-3 text-emerald-500 dark:text-emerald-400" />
        )}
        <span>{label}</span>
      </span>
      <div className="flex h-3.5 items-end gap-[2px]">
        {Array.from({ length: bars }).map((_, idx) => {
          const threshold = ((idx + 1) / bars) * 100
          const active = visualPct >= threshold - 8 && clamped > 0.008
          const heightPct = 35 + ((idx + 1) / bars) * 65
          return (
            <span
              key={idx}
              style={{ height: `${heightPct}%` }}
              className={`w-[3px] rounded-full transition-all duration-100 ${
                active
                  ? colorClass
                  : 'bg-slate-200 dark:bg-slate-700/70'
              }`}
            />
          )
        })}
      </div>
    </div>
  )
}

export function RecordingBanner({
  recordingState,
  liveDurationMs,
  locale,
  stopping,
  onStop
}: RecordingBannerProps) {
  const [showWarnings, setShowWarnings] = useState(false)

  if (!recordingState.isRecording) return null

  const scopeLabel =
    recordingState.scope === 'app'
      ? ui(locale, 'rec.scopeAppShort')
      : ui(locale, 'rec.scopeSystemShort')

  const warnings = recordingState.warnings ?? []

  return (
    <div
      data-testid="recording-banner"
      className="animate-mr-fade-in relative z-20 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-rose-200/70 bg-gradient-to-r from-rose-50/90 via-white to-indigo-50/50 px-5 py-2.5 dark:border-rose-500/20 dark:from-rose-950/35 dark:via-[#161922] dark:to-indigo-950/25"
    >
      {/* Left: Live dot + App badge + Scope badge */}
      <div className="flex min-w-0 items-center gap-2.5">
        <span className="relative flex h-2.5 w-2.5 shrink-0">
          <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-rose-500 opacity-75" />
          <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-rose-500" />
        </span>

        <AppBadge
          appId={recordingState.appId ?? 'manual'}
          appName={recordingState.appName ?? ui(locale, 'rec.manualLabel')}
          locale={locale}
          size="sm"
        />

        <span className="hidden rounded-md border border-[#E5E7EB] bg-white/80 px-2 py-0.5 text-[11px] font-medium text-[#4B5563] sm:inline-flex dark:border-[#252A36] dark:bg-[#1C202B] dark:text-[#9CA3AF]">
          {scopeLabel}
        </span>

        {/* Elapsed timer */}
        <span className="rounded-md bg-rose-100/70 px-2 py-0.5 font-mono text-[12.5px] font-semibold text-rose-700 tabular-nums dark:bg-rose-500/15 dark:text-rose-300">
          {formatDurationMs(liveDurationMs)}
        </span>
      </div>

      {/* Center: Dual-track audio level meters */}
      <div className="flex items-center gap-4">
        <LevelMeter
          label={ui(locale, 'rec.meShort')}
          level={recordingState.micLevel}
          colorClass="bg-indigo-500 dark:bg-indigo-400"
          icon="mic"
        />
        <div className="h-3.5 w-px bg-slate-200 dark:bg-slate-700" />
        <LevelMeter
          label={ui(locale, 'rec.remoteShort')}
          level={recordingState.sysLevel}
          colorClass="bg-emerald-500 dark:bg-emerald-400"
          icon="sys"
        />
      </div>

      {/* Right: Warnings pill + Stop button */}
      <div className="flex items-center gap-2">
        {warnings.length > 0 && (
          <div className="relative">
            <button
              type="button"
              onClick={() => setShowWarnings((v) => !v)}
              className="inline-flex items-center gap-1 rounded-lg border border-amber-200 bg-amber-50 px-2 py-1 text-[11.5px] font-medium text-amber-700 transition-colors hover:bg-amber-100 dark:border-amber-500/30 dark:bg-amber-500/15 dark:text-amber-300"
            >
              <AlertTriangle className="h-3.5 w-3.5" />
              <span>{ui(locale, 'rec.warningsCount', { count: warnings.length })}</span>
            </button>
            {showWarnings && (
              <div className="absolute right-0 mt-1.5 w-72 rounded-xl border border-[#E5E7EB] bg-white p-3 shadow-lg dark:border-[#252A36] dark:bg-[#161922]">
                <div className="flex flex-col gap-1.5">
                  {warnings.map((w, i) => (
                    <div
                      key={`${w.code}-${i}`}
                      className="rounded-lg bg-amber-50/70 px-2.5 py-1.5 text-xs text-amber-800 dark:bg-amber-500/10 dark:text-amber-200"
                    >
                      {w.message}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        <button
          type="button"
          disabled={stopping}
          onClick={onStop}
          className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-rose-700 disabled:opacity-60 dark:bg-rose-600 dark:hover:bg-rose-500"
        >
          <Square className="h-3 w-3 fill-current" />
          <span>{ui(locale, 'rec.endRecording')}</span>
        </button>
      </div>
    </div>
  )
}
