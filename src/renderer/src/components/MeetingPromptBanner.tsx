import { Ban, Mic, Radio, X } from 'lucide-react'
import { t } from '../../../shared/i18n'
import type {
  DetectedMeetingCandidate,
  LocaleCode,
  PromptResponseAction
} from '../../../shared/types'
import { ui } from '../lib/uiText'
import { AppBadge } from './AppBadge'

interface MeetingPromptBannerProps {
  candidate: DetectedMeetingCandidate | null
  locale: LocaleCode
  busy: boolean
  onRespond: (candidateId: string, action: PromptResponseAction) => void
}

export function MeetingPromptBanner({
  candidate,
  locale,
  busy,
  onRespond
}: MeetingPromptBannerProps) {
  if (!candidate) return null

  return (
    <div
      data-testid="meeting-prompt-banner"
      className="animate-mr-fade-in relative z-20 flex flex-wrap items-center justify-between gap-3 border-b border-indigo-200/70 bg-gradient-to-r from-indigo-50/90 via-white to-white px-5 py-3 dark:border-indigo-500/25 dark:from-indigo-950/40 dark:via-[#161922] dark:to-[#161922]"
    >
      <div className="flex min-w-0 items-center gap-3">
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-indigo-100 text-[#4F46E5] dark:bg-indigo-500/20 dark:text-indigo-300">
          <Radio className="h-4.5 w-4.5" />
        </div>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[13.5px] font-semibold text-[#111827] dark:text-[#F3F4F6]">
              {t(locale, 'banner.detectedSubtitle', { appName: candidate.appName })}
            </span>
            <AppBadge appId={candidate.appId} appName={candidate.appName} locale={locale} />
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-[#6B7280] dark:text-[#9CA3AF]">
            {candidate.windowTitle && (
              <span className="max-w-md truncate">{candidate.windowTitle}</span>
            )}
            {candidate.isMutedJoin && (
              <span className="rounded bg-amber-50 px-1.5 py-0.5 text-[11px] font-medium text-amber-700 dark:bg-amber-500/15 dark:text-amber-300">
                {ui(locale, 'prompt.mutedJoinHint')}
              </span>
            )}
            {candidate.hasMicActive && candidate.hasRenderActive && (
              <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-[11px] font-medium text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300">
                {ui(locale, 'prompt.duplexHint')}
              </span>
            )}
          </div>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={() => onRespond(candidate.candidateId, 'accept')}
          className="inline-flex items-center gap-1.5 rounded-lg bg-[#4F46E5] px-3.5 py-1.5 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-[#4338CA] disabled:opacity-50 dark:bg-[#6366F1] dark:hover:bg-[#818CF8]"
        >
          <Mic className="h-3.5 w-3.5" />
          <span>{ui(locale, 'prompt.startRecording')}</span>
        </button>

        <button
          type="button"
          disabled={busy}
          onClick={() => onRespond(candidate.candidateId, 'dismiss')}
          className="inline-flex items-center gap-1 rounded-lg border border-[#E5E7EB] bg-white px-3 py-1.5 text-xs font-medium text-[#374151] transition-colors hover:bg-[#F8F9FB] disabled:opacity-50 dark:border-[#252A36] dark:bg-[#1C202B] dark:text-slate-200 dark:hover:bg-[#242938]"
        >
          <X className="h-3.5 w-3.5" />
          <span>{t(locale, 'action.dismiss')}</span>
        </button>

        <button
          type="button"
          disabled={busy}
          onClick={() => onRespond(candidate.candidateId, 'ignore-app')}
          className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-medium text-[#6B7280] transition-colors hover:bg-slate-100 hover:text-[#111827] disabled:opacity-50 dark:text-[#9CA3AF] dark:hover:bg-[#1C202B] dark:hover:text-slate-200"
        >
          <Ban className="h-3.5 w-3.5" />
          <span>{ui(locale, 'prompt.neverAskApp')}</span>
        </button>
      </div>
    </div>
  )
}
