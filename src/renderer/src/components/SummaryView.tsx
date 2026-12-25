import {
  Children,
  cloneElement,
  isValidElement,
  useCallback,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode
} from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import {
  Check,
  Clock,
  Copy,
  Key,
  Loader2,
  Plus,
  RefreshCw,
  Sparkles,
  Tag
} from 'lucide-react'
import { t } from '../../../shared/i18n'
import { AUTO_SUMMARY_TEMPLATE_ID } from '../../../shared/presets'
import type {
  LocaleCode,
  MeetingDetail,
  PipelineProgressEvent,
  SummaryTemplate
} from '../../../shared/types'
import { parseTimestampToSec } from '../lib/format'
import { getTagColor } from '../lib/tagColors'
import { ui } from '../lib/uiText'
import { TagManagerPopover } from './TagManagerPopover'
import { useToast } from './Toast'

interface SummaryViewProps {
  meeting: MeetingDetail
  locale: LocaleCode
  templates: SummaryTemplate[]
  allTags: Array<{ name: string; count: number }>
  selectedTemplateId: string
  onSelectTemplateId: (templateId: string) => void
  streamingText: string | null
  isTranscribing: boolean
  isSummarizing: boolean
  pipelineProgress: PipelineProgressEvent | null
  hasAiKeyWarning: boolean
  tagsBusy?: boolean
  onUpdateTags: (nextTags: string[]) => void
  onSummarize: (templateId: string) => void
  onJumpToTimestamp: (sec: number) => void
  onOpenAiSettings: () => void
}

const TIMESTAMP_REGEX = /(\[\d{1,2}:\d{2}(?::\d{2})?\])/g

function renderWithClickableTimestamps(
  node: ReactNode,
  locale: LocaleCode,
  onJump: (sec: number) => void
): ReactNode {
  return Children.map(node, (child, idx) => {
    if (typeof child === 'string') {
      if (!TIMESTAMP_REGEX.test(child)) return child
      TIMESTAMP_REGEX.lastIndex = 0
      const parts = child.split(TIMESTAMP_REGEX)
      return parts.map((part, pIdx) => {
        if (/^\[\d{1,2}:\d{2}(?::\d{2})?\]$/.test(part)) {
          const sec = parseTimestampToSec(part)
          if (sec !== null) {
            const label = part.slice(1, -1)
            return (
              <button
                key={`${idx}-${pIdx}`}
                type="button"
                onClick={() => onJump(sec)}
                title={ui(locale, 'summary.jumpToTime', { time: label })}
                className="mx-0.5 inline-flex items-center gap-0.5 rounded-md border border-indigo-200/80 bg-indigo-50/90 px-1.5 py-0.25 align-baseline font-mono text-[11.5px] font-medium text-[#4338CA] tabular-nums transition-colors hover:border-indigo-300 hover:bg-indigo-100 dark:border-indigo-500/30 dark:bg-indigo-500/15 dark:text-indigo-300 dark:hover:bg-indigo-500/25"
              >
                <Clock className="h-2.5 w-2.5 shrink-0" />
                <span>{label}</span>
              </button>
            )
          }
        }
        return part
      })
    }

    if (isValidElement(child)) {
      const el = child as ReactElement<{ children?: ReactNode }>
      if (el.props && el.props.children !== undefined && el.type !== 'code' && el.type !== 'pre') {
        return cloneElement(el, {
          ...el.props,
          children: renderWithClickableTimestamps(el.props.children, locale, onJump)
        })
      }
    }

    return child
  })
}

export function SummaryView({
  meeting,
  locale,
  templates,
  allTags,
  selectedTemplateId,
  onSelectTemplateId,
  streamingText,
  isTranscribing,
  isSummarizing,
  pipelineProgress,
  hasAiKeyWarning,
  tagsBusy = false,
  onUpdateTags,
  onSummarize,
  onJumpToTimestamp,
  onOpenAiSettings
}: SummaryViewProps) {
  const toast = useToast()
  const [copied, setCopied] = useState(false)
  const [tagPopoverOpen, setTagPopoverOpen] = useState(false)
  const [bottomTagPopoverOpen, setBottomTagPopoverOpen] = useState(false)
  const summaryTagBtnRef = useRef<HTMLButtonElement | null>(null)
  const bottomTagBtnRef = useRef<HTMLButtonElement | null>(null)
  const closeTagPopover = useCallback(() => setTagPopoverOpen(false), [])
  const closeBottomTagPopover = useCallback(() => setBottomTagPopoverOpen(false), [])
  const currentTags = meeting.tags ?? []

  const displayMarkdown = streamingText !== null ? streamingText : meeting.summaryMarkdown || ''
  const hasContent = displayMarkdown.trim().length > 0
  const activePct = Math.round(
    Math.max(
      4,
      Math.min(
        99,
        pipelineProgress?.progress ?? (isSummarizing ? 12 : isTranscribing ? 8 : 0)
      )
    )
  )

  const handleCopy = async () => {
    if (!displayMarkdown) return
    try {
      await navigator.clipboard.writeText(displayMarkdown)
      setCopied(true)
      toast.success(ui(locale, 'summary.copied'))
      window.setTimeout(() => setCopied(false), 1800)
    } catch {
      toast.error(locale === 'zh-CN' ? '复制失败' : 'Failed to copy')
    }
  }

  const markdownComponents = useMemo(
    () => ({
      a: ({ href, children }: { href?: string; children?: ReactNode }) => (
        <a
          href={href}
          onClick={(e) => {
            e.preventDefault()
            if (href && /^https?:\/\//i.test(href)) {
              window.meetingRelay?.app?.openExternal(href).catch(() => undefined)
            }
          }}
          className="font-medium text-[#4F46E5] underline decoration-indigo-300 underline-offset-2 hover:text-[#4338CA] dark:text-indigo-400 dark:decoration-indigo-500/40"
        >
          {children}
        </a>
      ),
      p: ({ children }: { children?: ReactNode }) => (
        <p>{renderWithClickableTimestamps(children, locale, onJumpToTimestamp)}</p>
      ),
      li: ({ children }: { children?: ReactNode }) => (
        <li>{renderWithClickableTimestamps(children, locale, onJumpToTimestamp)}</li>
      ),
      table: ({ children }: { children?: ReactNode }) => (
        <div className="my-3.5 w-full overflow-x-auto">
          <table>{children}</table>
        </div>
      ),
      td: ({ children }: { children?: ReactNode }) => (
        <td>{renderWithClickableTimestamps(children, locale, onJumpToTimestamp)}</td>
      ),
      blockquote: ({ children }: { children?: ReactNode }) => (
        <blockquote>{renderWithClickableTimestamps(children, locale, onJumpToTimestamp)}</blockquote>
      )
    }),
    [locale, onJumpToTimestamp]
  )

  return (
    <div className="flex flex-col gap-3">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-[#E6EAF2] bg-white/90 px-3.5 py-2.5 shadow-2xs dark:border-white/[0.07] dark:bg-[#121622]">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <label
            htmlFor="summary-template-select"
            className="text-xs font-medium text-[#6B7280] dark:text-[#9CA3AF]"
          >
            {t(locale, 'workspace.templateLabel')}
          </label>
          <select
            id="summary-template-select"
            value={selectedTemplateId}
            onChange={(e) => onSelectTemplateId(e.target.value)}
            className="max-w-[280px] truncate rounded-lg border border-[#E5E7EB] bg-white px-2.5 py-1.5 text-xs font-medium text-[#111827] focus:border-indigo-400 focus:ring-2 focus:ring-indigo-500/15 focus:outline-none dark:border-[#252A36] dark:bg-[#1C202B] dark:text-[#F3F4F6]"
          >
            <option value={AUTO_SUMMARY_TEMPLATE_ID}>
              ✨ {ui(locale, 'template.autoName')}
            </option>
            {templates.map((tpl) => (
              <option key={tpl.id} value={tpl.id}>
                {tpl.name}
              </option>
            ))}
          </select>
        </div>

        <div className="flex items-center gap-2">
          {hasContent && !isSummarizing && (
            <>
              <button
                ref={summaryTagBtnRef}
                type="button"
                onClick={() => setTagPopoverOpen((v) => !v)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[#E5E7EB] bg-white px-2.5 py-1.5 text-xs font-medium text-[#374151] transition-colors hover:bg-[#F8F9FB] dark:border-[#252A36] dark:bg-[#1C202B] dark:text-slate-200 dark:hover:bg-[#242938]"
              >
                {currentTags.length > 0 ? (
                  <>
                    <span
                      className={`h-2 w-2 rounded-full ${getTagColor(currentTags[0]).dot}`}
                    />
                    <span>
                      {currentTags[0]}
                      {currentTags.length > 1 ? ` +${currentTags.length - 1}` : ''}
                    </span>
                  </>
                ) : (
                  <>
                    <Plus className="h-3.5 w-3.5 text-[#64748B]" />
                    <span>{ui(locale, 'tags.addTag')}</span>
                  </>
                )}
              </button>
              <TagManagerPopover
                open={tagPopoverOpen}
                anchorRef={summaryTagBtnRef}
                onClose={closeTagPopover}
                align="right"
                locale={locale}
                selectedTags={currentTags}
                allTags={allTags}
                busy={tagsBusy}
                onChangeTags={onUpdateTags}
              />
            </>
          )}

          {hasContent && (
            <button
              type="button"
              onClick={handleCopy}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#E5E7EB] bg-white px-2.5 py-1.5 text-xs font-medium text-[#374151] transition-colors hover:bg-[#F8F9FB] dark:border-[#252A36] dark:bg-[#1C202B] dark:text-slate-200 dark:hover:bg-[#242938]"
            >
              {copied ? (
                <Check className="h-3.5 w-3.5 text-emerald-500" />
              ) : (
                <Copy className="h-3.5 w-3.5" />
              )}
              <span>{copied ? t(locale, 'action.copied') : ui(locale, 'summary.copyMarkdown')}</span>
            </button>
          )}

          <button
            type="button"
            disabled={isSummarizing || !meeting.hasTranscript}
            onClick={() => onSummarize(selectedTemplateId)}
            className="mr-btn-primary inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium text-white transition-all active:scale-[0.98] disabled:opacity-50"
          >
            {isSummarizing ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : hasContent ? (
              <RefreshCw className="h-3.5 w-3.5" />
            ) : (
              <Sparkles className="h-3.5 w-3.5" />
            )}
            <span>
              {hasContent ? t(locale, 'action.resummarize') : t(locale, 'action.summarize')}
            </span>
          </button>
        </div>
      </div>

      {/* Streaming live progress bar when polishing content */}
      {isSummarizing && hasContent && (
        <div className="rounded-xl border border-indigo-200/80 bg-indigo-50/75 px-3.5 py-2.5 dark:border-indigo-500/30 dark:bg-indigo-500/12">
          <div className="flex items-center justify-between gap-2 text-xs font-medium text-[#4338CA] dark:text-indigo-300">
            <div className="flex min-w-0 items-center gap-2">
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
              <span className="truncate">
                {pipelineProgress?.message || ui(locale, 'summary.streaming')}
              </span>
            </div>
            <span className="shrink-0 font-mono text-xs font-semibold tabular-nums">
              {activePct}%
            </span>
          </div>
          <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-indigo-200/70 dark:bg-indigo-950/70">
            <div
              style={{ width: `${activePct}%` }}
              className="mr-progress-bar h-full rounded-full transition-all duration-300"
            />
          </div>
        </div>
      )}

      {/* Markdown Card, Active Progress State, or Empty State */}
      {hasContent ? (
        <article className="mr-card relative overflow-hidden rounded-2xl p-6 sm:p-7">
          <div className="mr-markdown">
            <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
              {displayMarkdown}
            </ReactMarkdown>
            {isSummarizing && (
              <span className="animate-mr-caret ml-1 inline-block h-4 w-2 rounded-xs bg-[#4F46E5] align-middle dark:bg-[#6366F1]" />
            )}
          </div>
          {!isSummarizing && currentTags.length === 0 && (
            <div className="mt-6 flex items-center justify-between gap-2 border-t border-[#ECEEF2] pt-3.5 text-xs text-[#64748B] dark:border-white/[0.07] dark:text-[#94A3B8]">
              <span className="inline-flex items-center gap-1.5">
                <Tag className="h-3.5 w-3.5 opacity-70" />
                <span>{ui(locale, 'tags.prefixSyncHint')}</span>
              </span>
              <button
                ref={bottomTagBtnRef}
                type="button"
                onClick={() => setBottomTagPopoverOpen((v) => !v)}
                className="shrink-0 font-medium text-[#4F46E5] hover:underline dark:text-indigo-400"
              >
                + {ui(locale, 'tags.addTag')}
              </button>
              <TagManagerPopover
                open={bottomTagPopoverOpen}
                anchorRef={bottomTagBtnRef}
                onClose={closeBottomTagPopover}
                align="right"
                locale={locale}
                selectedTags={currentTags}
                allTags={allTags}
                busy={tagsBusy}
                onChangeTags={onUpdateTags}
              />
            </div>
          )}
        </article>
      ) : isTranscribing || isSummarizing ? (
        <div className="mr-card flex flex-col items-center justify-center rounded-2xl px-6 py-14 text-center">
          <div className="mb-3.5 flex h-12 w-12 items-center justify-center rounded-2xl bg-indigo-50 text-[#4F46E5] dark:bg-indigo-500/15 dark:text-indigo-400">
            <Loader2 className="h-5 w-5 animate-spin" />
          </div>
          <div className="flex items-center gap-2 text-[14px] font-semibold text-[#111827] dark:text-[#F3F4F6]">
            <span>
              {isSummarizing
                ? ui(locale, 'pipeline.stepSummarize')
                : ui(locale, 'pipeline.stepTranscribe')}
            </span>
            <span className="font-mono text-[#4F46E5] tabular-nums dark:text-indigo-400">
              {activePct}%
            </span>
          </div>
          <p className="mt-1.5 max-w-md text-xs text-[#6B7280] dark:text-[#9CA3AF]">
            {pipelineProgress?.message ||
              (isSummarizing
                ? ui(locale, 'summary.streaming')
                : ui(locale, 'summary.transcribingWait'))}
          </p>
          <div className="mt-5 h-2 w-full max-w-sm overflow-hidden rounded-full bg-indigo-100 dark:bg-indigo-950/70">
            <div
              style={{ width: `${activePct}%` }}
              className="mr-progress-bar h-full rounded-full transition-all duration-300"
            />
          </div>
        </div>
      ) : (
        <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-[#D1D5DB] bg-white/70 px-6 py-14 text-center dark:border-[#2A3040] dark:bg-[#161922]/60">
          <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-indigo-50 text-[#4F46E5] dark:bg-indigo-500/15 dark:text-indigo-400">
            <Sparkles className="h-5 w-5" />
          </div>
          <p className="max-w-md text-[13.5px] font-medium text-[#111827] dark:text-[#F3F4F6]">
            {meeting.hasTranscript
              ? t(locale, 'workspace.emptySummary')
              : ui(locale, 'summary.needTranscriptHint')}
          </p>

          {hasAiKeyWarning && (
            <div className="mt-3 flex items-center gap-2 rounded-xl border border-amber-200 bg-amber-50/80 px-3.5 py-2 text-xs text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300">
              <Key className="h-3.5 w-3.5 shrink-0" />
              <span>{ui(locale, 'summary.needAiKeyHint')}</span>
              <button
                type="button"
                onClick={onOpenAiSettings}
                className="font-semibold underline hover:opacity-80"
              >
                {ui(locale, 'detail.openSettingsAi')}
              </button>
            </div>
          )}

          {meeting.hasTranscript && (
            <button
              type="button"
              disabled={isSummarizing}
              onClick={() => onSummarize(selectedTemplateId)}
              className="mt-5 inline-flex items-center gap-1.5 rounded-xl bg-[#4F46E5] px-4 py-2 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-[#4338CA] disabled:opacity-50 dark:bg-[#6366F1] dark:hover:bg-[#818CF8]"
            >
              <Sparkles className="h-3.5 w-3.5" />
              <span>{ui(locale, 'summary.generateNow')}</span>
            </button>
          )}
        </div>
      )}
    </div>
  )
}
