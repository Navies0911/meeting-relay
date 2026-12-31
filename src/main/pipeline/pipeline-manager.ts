import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { basename, extname } from 'node:path'
import { AUTO_SUMMARY_TEMPLATE_ID, DEFAULT_FALLBACK_TEMPLATE_ID } from '@shared/presets'
import { getDisplayMeetingTitle, stripTitlePrefixes } from '@shared/title'
import type {
  AiModelListOptions,
  AiTestOptions,
  AsrModelListOptions,
  AsrTestOptions,
  AudioTrackType,
  ConnectionTestResult,
  MeetingDetail,
  MeetingRecord,
  MeetingStatus,
  ModelListResult,
  PipelineProgressEvent,
  PipelineStage,
  SpeakerAliasMap,
  SummarizeOptions,
  SummaryStreamChunk,
  SummaryTemplate,
  TranscribeOptions,
  TranscriptSegment
} from '@shared/types'
import { buildCorpusInjection, type CorpusService } from '../storage/corpus-service'
import type { ConfigStore } from '../storage/config-store'
import type { MeetingDatabase } from '../storage/database'
import {
  formatDurationReadable,
  formatTimestampMmSs,
  type MeetingRepo
} from '../storage/meeting-repo'
import type { SecretStore } from '../storage/secret-store'
import type { TemplateService } from '../storage/template-service'
import { AiClient, type AiChatMessage } from './ai-client'
import {
  AsrClient,
  isAbortError,
  isAsrPayloadOrDurationLimitError,
  isLocalEndpointUrl,
  isPrivateOrLanEndpointUrl,
  type AsrStatusUpdate,
  type AsyncMeetingProgress
} from './asr-client'
import { compressWavChunkToMp3, type AudioDecodeFallback } from './audio-decoder'
import {
  mergeAndPostProcessTranscript,
  type RawAsrSegment
} from './transcript-postprocess'
import {
  type AudioChunk,
  getAudioMimeType,
  prepareAudioChunksAsync
} from './wav-chunker'

export interface PipelineManagerDeps {
  configStore: ConfigStore
  secretStore: SecretStore
  meetingRepo: MeetingRepo
  corpusService: CorpusService
  templateService: TemplateService
  db?: MeetingDatabase
  asrClient?: AsrClient
  aiClient?: AiClient
  /** Optional renderer Web Audio fallback decoder for non-WAV files when ffmpeg is unavailable. */
  decodeFallback?: AudioDecodeFallback
  /** Explicit max concurrent ASR chunk uploads override (optional; when unset, uses config/AIMD). */
  asrConcurrency?: number
  /** Max concurrent Map-stage summarization requests (default 2). */
  mapConcurrency?: number
  /** Max formatted transcript length for single-pass summarization (default 48,000 chars). */
  singlePassCharBudget?: number
  /** Target chunk length in chars for Map-Reduce stage 1 (default 32,000 chars). */
  mapChunkCharSize?: number
  /** Override async meeting poll initial delay in ms (useful for deterministic unit tests). */
  asyncPollInitialDelayMs?: number
  /** Override async meeting poll max delay in ms (useful for deterministic unit tests). */
  asyncPollMaxDelayMs?: number
  /** Override ASR progress ticker interval in ms (default 1500; useful for deterministic unit tests). */
  asrTickerIntervalMs?: number
  /** Seconds without chunk completion before surfacing live elapsed-wait status (default 8). */
  asrWaitFeedbackDelaySec?: number
  /** Min ms between live elapsed-wait status emissions at progress ceiling (default 2500). */
  asrWaitEmitThrottleMs?: number
  /** Optional custom WAN WAV->MP3 compressor override (defaults to `compressWavChunkToMp3`). */
  wanChunkCompressor?: (wavBuffer: Buffer, signal?: AbortSignal) => Promise<Buffer | null>
  /** Optional explicit ffmpeg binary path override (pass `''` in tests to simulate missing ffmpeg). */
  ffmpegPath?: string
}

interface ActiveJobEntry {
  jobId: string
  type: 'transcribe' | 'summarize'
  controller: AbortController
}

const DEFAULT_MAP_CONCURRENCY = 2
const DEFAULT_SINGLE_PASS_CHAR_BUDGET = 48_000
const DEFAULT_MAP_CHUNK_CHAR_SIZE = 32_000
const MAX_SUMMARY_CONTINUATION_ROUNDS = 3
const MAX_MAP_CONTINUATION_ROUNDS = 2
const MAX_COOLDOWN_MS = 60_000
const DEFAULT_ASR_TICKER_INTERVAL_MS = 1_500
const DEFAULT_ASR_WAIT_FEEDBACK_DELAY_SEC = 6
const DEFAULT_ASR_WAIT_EMIT_THROTTLE_MS = 2_500
const WAN_MP3_COMPRESS_MIN_BYTES = 512 * 1024
const WAN_ASYNC_MP3_COMPRESS_MIN_BYTES = 2 * 1024 * 1024

const HIGH_CONCURRENCY_ASR_PROVIDERS = new Set([
  'openai-whisper',
  'openai-gpt4o-transcribe',
  'groq-whisper',
  'google-gemini',
  'siliconflow-sensevoice'
])

const KNOWN_CLOUD_ASR_HOSTS = [
  'api.openai.com',
  'api.groq.com',
  'generativelanguage.googleapis.com',
  'api.siliconflow.cn'
]

export interface AdaptiveConcurrencyController {
  getLimit(): number
  getInitialLimit(): number
  getMaxLimit(): number
  getEpoch(): number
  waitForCooldown(signal: AbortSignal): Promise<void>
  onRateLimit(retryAfterMs: number): void
  onSuccess(startedEpoch?: number): void
}

function isHighConcurrencyCloudAsr(provider: string, baseUrl: string): boolean {
  if (provider === 'custom' || provider === 'local-whisper' || isPrivateOrLanEndpointUrl(baseUrl)) {
    return false
  }
  if (!HIGH_CONCURRENCY_ASR_PROVIDERS.has(provider)) {
    return false
  }
  try {
    const host = new URL(baseUrl.trim()).hostname.toLowerCase()
    return KNOWN_CLOUD_ASR_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))
  } catch {
    return false
  }
}

function sleepAbortableLocal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export function createAdaptiveConcurrencyController(options: {
  configuredConcurrency: number
  provider: string
  baseUrl: string
  overrideConcurrency?: number
}): AdaptiveConcurrencyController {
  let initialLimit: number
  let maxLimit: number
  let lanWarmupPending = false
  let lockMaxOnRateLimit = false

  if (options.configuredConcurrency > 0) {
    const cap = Math.max(1, Math.min(6, Math.round(options.configuredConcurrency)))
    initialLimit = cap
    maxLimit = cap
    lockMaxOnRateLimit = true
  } else if (options.overrideConcurrency !== undefined) {
    const cap = Math.max(1, Math.min(6, Math.round(options.overrideConcurrency)))
    initialLimit = cap
    maxLimit = cap
    lockMaxOnRateLimit = true
  } else if (
    options.provider === 'local-whisper' ||
    isPrivateOrLanEndpointUrl(options.baseUrl)
  ) {
    // Warmup-safe LAN mode: send 1 chunk first so a cold Single-GPU Workbench swaps models cleanly,
    // then immediately open up to 3 concurrent chunks on the first success (and 4 after 3 more).
    initialLimit = 1
    maxLimit = 4
    lanWarmupPending = true
    lockMaxOnRateLimit = true
  } else if (isHighConcurrencyCloudAsr(options.provider, options.baseUrl)) {
    initialLimit = 3
    maxLimit = 4
  } else {
    // Conservative unknown/custom WAN gateway mode: never self-collide on a 1-slot GPU on chunk 1,
    // ramp to 2 only after 3 clean successes, and permanently lock maxLimit = 1 on any HTTP 429.
    initialLimit = 1
    maxLimit = 2
    lockMaxOnRateLimit = true
  }

  let currentLimit = initialLimit
  let consecutiveSuccesses = 0
  let cooldownUntil = 0
  let rateLimitEpoch = 0

  return {
    getLimit: () => currentLimit,
    getInitialLimit: () => initialLimit,
    getMaxLimit: () => maxLimit,
    getEpoch: () => rateLimitEpoch,
    waitForCooldown: async (signal: AbortSignal): Promise<void> => {
      while (true) {
        const remaining = cooldownUntil - Date.now()
        if (remaining <= 0) {
          return
        }
        await sleepAbortableLocal(remaining, signal)
      }
    },
    onRateLimit: (retryAfterMs: number): void => {
      rateLimitEpoch++
      lanWarmupPending = false
      currentLimit = 1
      if (lockMaxOnRateLimit) {
        maxLimit = 1
      }
      consecutiveSuccesses = 0
      const safeWait = Math.min(MAX_COOLDOWN_MS, Math.max(0, Math.round(retryAfterMs)))
      if (safeWait > 0) {
        cooldownUntil = Math.max(cooldownUntil, Date.now() + safeWait)
      }
    },
    onSuccess: (startedEpoch?: number): void => {
      if (startedEpoch !== undefined && startedEpoch !== rateLimitEpoch) {
        return
      }
      if (lanWarmupPending) {
        lanWarmupPending = false
        consecutiveSuccesses = 0
        currentLimit = Math.min(maxLimit, 3)
        return
      }
      consecutiveSuccesses++
      if (currentLimit < maxLimit && consecutiveSuccesses >= 3) {
        currentLimit++
        consecutiveSuccesses = 0
      }
    }
  }
}

const CONTINUATION_USER_PROMPT =
  '你刚才的输出因长度限制或流式中断未能完整结束。请严格从上一个字符中断的位置无缝接着输出剩余全部内容，切勿重复已经输出的内容，不要添加任何解释或寒暄，保持原有的 Markdown 结构与 [MM:SS] 时间戳，直至完整收尾。'

/**
 * Seamlessly stitches a continuation chunk onto an already-generated partial Markdown summary,
 * removing any duplicated suffix/prefix overlap at the boundary and fixing Markdown list/task
 * spacing (e.g. `- [ ]` + `**Action**` -> `- [ ] **Action**`).
 */
export function mergeContinuationText(existing: string, continuation: string): string {
  if (!continuation) return existing
  if (!existing) return continuation

  // 1. Check exact suffix-prefix overlap (up to 240 chars) on raw existing & trimmed-leading continuation
  const maxCheck = Math.min(240, existing.length, continuation.length)
  for (let len = maxCheck; len >= 4; len--) {
    if (existing.endsWith(continuation.slice(0, len))) {
      return existing + continuation.slice(len)
    }
  }

  // 2. Check overlap when continuation starts with whitespace/newlines before echoing the interrupted trailing line
  const trimmedCont = continuation.trimStart()
  if (trimmedCont.length > 0 && trimmedCont.length < continuation.length) {
    const maxTrimCheck = Math.min(240, existing.length, trimmedCont.length)
    for (let len = maxTrimCheck; len >= 4; len--) {
      if (existing.endsWith(trimmedCont.slice(0, len))) {
        return existing + trimmedCont.slice(len)
      }
    }
  }

  // 3. Check exact match against the last non-empty line (e.g. existing ends with "- [ ]" or "- [ ] " and continuation repeats "- [ ] ...")
  const existingTrimmedEnd = existing.trimEnd()
  const lastNewline = existingTrimmedEnd.lastIndexOf('\n')
  const lastLine = existingTrimmedEnd.slice(lastNewline + 1)
  if (lastLine.length >= 3 && trimmedCont.startsWith(lastLine)) {
    return existingTrimmedEnd + trimmedCont.slice(lastLine.length)
  }

  // 4. Preserve clean spacing when interrupted right after a Markdown checkbox/bullet ("- [ ]" + "**任务**")
  if (/(?:^|\n)\s*[-*+]\s*\[[ xX]?\]$/.test(existing) && /^[^\s\r\n]/.test(continuation)) {
    return `${existing} ${continuation}`
  }

  return existing + continuation
}

async function runWithConcurrency<T, R>(
  items: T[],
  concurrency: number | AdaptiveConcurrencyController,
  worker: (item: T, index: number, workerSignal: AbortSignal) => Promise<R>,
  signal?: AbortSignal
): Promise<R[]> {
  if (items.length === 0) {
    return []
  }
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
  }

  const innerController = new AbortController()
  const onExternalAbort = (): void => {
    innerController.abort(
      signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError')
    )
  }
  signal?.addEventListener('abort', onExternalAbort, { once: true })

  const results = new Array<R>(items.length)
  let nextIndex = 0
  let firstError: unknown = null
  let hasError = false
  const inFlightPromises = new Set<Promise<void>>()

  const getLimit = (): number => {
    const raw = typeof concurrency === 'number' ? concurrency : concurrency.getLimit()
    return Math.max(1, Math.min(raw, items.length))
  }

  try {
    while (!hasError && !innerController.signal.aborted && nextIndex < items.length) {
      if (inFlightPromises.size >= getLimit()) {
        await Promise.race(inFlightPromises)
        continue
      }

      if (typeof concurrency !== 'number') {
        try {
          await concurrency.waitForCooldown(innerController.signal)
        } catch (cooldownErr) {
          if (!hasError) {
            hasError = true
            firstError = cooldownErr
            innerController.abort(cooldownErr)
          }
          break
        }
      }

      if (hasError || innerController.signal.aborted || nextIndex >= items.length) {
        break
      }
      if (inFlightPromises.size >= getLimit()) {
        await Promise.race(inFlightPromises)
        continue
      }

      const currentIndex = nextIndex++
      const item = items[currentIndex]
      const startedEpoch = typeof concurrency !== 'number' ? concurrency.getEpoch() : undefined

      let taskPromise!: Promise<void>
      taskPromise = (async (): Promise<void> => {
        try {
          const res = await worker(item, currentIndex, innerController.signal)
          results[currentIndex] = res
          if (typeof concurrency !== 'number') {
            concurrency.onSuccess(startedEpoch)
          }
        } catch (error) {
          if (!hasError) {
            hasError = true
            firstError = error
            innerController.abort(error)
          }
        } finally {
          inFlightPromises.delete(taskPromise)
        }
      })()

      inFlightPromises.add(taskPromise)
    }

    // Wait for ALL sibling in-flight workers to settle so zero zombie callbacks or unhandled rejections escape
    if (inFlightPromises.size > 0) {
      await Promise.allSettled(Array.from(inFlightPromises))
    }

    if (hasError) {
      throw firstError
    }
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
    }
    return results
  } finally {
    signal?.removeEventListener('abort', onExternalAbort)
  }
}

function resolveAsyncUpstreamStage(info: AsyncMeetingProgress): string {
  const status = (info.status ?? '').trim().toLowerCase()
  const stage = (info.stage ?? '').trim().toLowerCase()
  if (
    status === 'completed' ||
    status === 'success' ||
    status === 'succeeded' ||
    status === 'done'
  ) {
    return 'done'
  }
  if (status === 'queued' || status === 'pending' || stage === 'queued') {
    return 'queued'
  }
  if (stage === 'converting') {
    return 'converting'
  }
  if (stage === 'diarizing') {
    return 'diarizing'
  }
  if (stage === 'transcribing') {
    return 'transcribing'
  }
  if (stage === 'restoring_llm') {
    return 'restoring_llm'
  }
  if (stage === 'done' || stage === 'completed') {
    return 'done'
  }
  return (
    stage ||
    (status === 'running' || status === 'processing' || status === 'in_progress'
      ? 'transcribing'
      : 'waiting')
  )
}

function isAsyncProgressIndeterminate(info: AsyncMeetingProgress): boolean {
  const status = (info.status ?? '').trim().toLowerCase()
  if (
    status === 'completed' ||
    status === 'success' ||
    status === 'succeeded' ||
    status === 'done'
  ) {
    return false
  }
  const hasRealProgress =
    typeof info.progress === 'number' && Number.isFinite(info.progress) && info.progress > 0
  return !hasRealProgress
}

function formatAsyncMeetingStageMessage(
  info: AsyncMeetingProgress,
  locale: string,
  elapsedSec?: number
): string {
  const isEn = locale === 'en-US'
  const upstreamStage = resolveAsyncUpstreamStage(info)
  const hasRealProgress =
    typeof info.progress === 'number' && Number.isFinite(info.progress) && info.progress > 0

  if (upstreamStage === 'done' && !isAsyncProgressIndeterminate(info)) {
    return isEn ? 'Server transcription completed.' : '服务端异步转写已完成。'
  }

  if (upstreamStage === 'transcribing' && !hasRealProgress) {
    if (elapsedSec !== undefined && elapsedSec >= 1) {
      return isEn
        ? `Server transcribing (waiting for first batch, ${elapsedSec}s elapsed)…`
        : `服务端正在转写（等待首批切片完成，已等待 ${elapsedSec}s）…`
    }
    return isEn
      ? 'Server transcribing (waiting for first batch)…'
      : '服务端正在转写（等待首批切片完成）…'
  }

  let base: string
  switch (upstreamStage) {
    case 'queued':
      base = isEn ? 'Queued on server' : '服务端排队中'
      break
    case 'converting':
      base = isEn ? 'Server decoding audio' : '服务端正在解码音频'
      break
    case 'diarizing':
      base = isEn ? 'Server separating speakers' : '服务端正在分离说话人'
      break
    case 'transcribing':
      base = isEn ? 'Server transcribing long audio' : '服务端正在异步转写长音频'
      break
    case 'restoring_llm':
      base = isEn ? 'Server restoring punctuation & semantics' : '服务端正在智能恢复标点与语义'
      break
    default: {
      const raw = info.message?.replace(/[…\.]+$/, '').trim()
      base = raw || (isEn ? 'Server transcribing audio' : '服务端正在异步转写音频')
      break
    }
  }
  if (elapsedSec !== undefined && elapsedSec >= 1) {
    return isEn ? `${base} (${elapsedSec}s elapsed)…` : `${base}（已等待 ${elapsedSec}s）…`
  }
  return `${base}…`
}

function formatSyncStatusMessage(
  rawStatusMsg: string,
  completedChunks: number,
  totalChunks: number,
  locale: string,
  elapsedSec?: number
): string {
  const isEn = locale === 'en-US'
  const base = rawStatusMsg.replace(/[…]+$/, '').replace(/\.{3}$/, '').trim()
  if (elapsedSec !== undefined && elapsedSec >= 1) {
    return isEn
      ? `${base} (${elapsedSec}s elapsed, chunk ${completedChunks}/${totalChunks})…`
      : `${base}（已等待 ${elapsedSec}s，分段 ${completedChunks}/${totalChunks}）…`
  }
  return isEn
    ? `${base} (chunk ${completedChunks}/${totalChunks})…`
    : `${base}（分段 ${completedChunks}/${totalChunks}）…`
}

function isGenericTrackSpeakerLabel(label: string): boolean {
  return label === '我' || label === '对方' || label === 'Me' || label === 'Remote'
}

function resolveSpeakerName(
  seg: TranscriptSegment,
  aliases: SpeakerAliasMap,
  defaultSpeakers: { mic: string; system: string }
): string {
  const rawSpeaker = seg.speaker?.trim()
  if (rawSpeaker) {
    const bySpeaker = aliases[rawSpeaker]?.trim()
    if (bySpeaker) return bySpeaker
    if (!isGenericTrackSpeakerLabel(rawSpeaker)) {
      return rawSpeaker
    }
  }
  const byTrack = aliases[seg.track]?.trim()
  if (byTrack) return byTrack
  if (rawSpeaker) return rawSpeaker
  return seg.track === 'mic' ? defaultSpeakers.mic : defaultSpeakers.system
}

export function formatTranscriptForLlm(
  segments: TranscriptSegment[],
  speakerAliases: SpeakerAliasMap,
  defaultSpeakers: { mic: string; system: string }
): string {
  return segments
    .map((seg) => {
      const ts = formatTimestampMmSs(seg.startSec)
      const speaker = resolveSpeakerName(seg, speakerAliases, defaultSpeakers)
      return `[${ts}] ${speaker}: ${seg.text.trim()}`
    })
    .join('\n')
}

/**
 * Splits a formatted transcript into chunks on line boundaries so Map-Reduce never splits mid-line.
 */
export function splitTranscriptForMapReduce(
  formattedTranscript: string,
  maxChunkChars: number
): string[] {
  const safeMax = Math.max(2000, maxChunkChars)
  if (formattedTranscript.length <= safeMax) {
    return [formattedTranscript]
  }

  const lines = formattedTranscript.split('\n')
  const chunks: string[] = []
  let currentLines: string[] = []
  let currentLen = 0

  for (const line of lines) {
    const lineLen = line.length + 1
    if (currentLines.length > 0 && currentLen + lineLen > safeMax) {
      chunks.push(currentLines.join('\n'))
      currentLines = [line]
      currentLen = lineLen
    } else if (lineLen > safeMax) {
      // Edge case: single huge line without newlines
      if (currentLines.length > 0) {
        chunks.push(currentLines.join('\n'))
        currentLines = []
        currentLen = 0
      }
      for (let start = 0; start < line.length; start += safeMax) {
        chunks.push(line.slice(start, start + safeMax))
      }
    } else {
      currentLines.push(line)
      currentLen += lineLen
    }
  }

  if (currentLines.length > 0) {
    chunks.push(currentLines.join('\n'))
  }

  return chunks
}

export function renderSummaryUserPrompt(
  templateStr: string,
  vars: {
    title: string
    appName: string
    startedAt: string
    duration: string
    notes: string
    transcript: string
    customPrompt?: string
  }
): string {
  const hasNotes = vars.notes.trim().length > 0
  let rendered = templateStr.replace(
    /\{\{#if\s+notes\}\}([\s\S]*?)\{\{\/if\}\}/g,
    (_match, inner: string) => (hasNotes ? inner : '')
  )

  rendered = rendered
    .replaceAll('{{title}}', vars.title)
    .replaceAll('{{appName}}', vars.appName)
    .replaceAll('{{startedAt}}', vars.startedAt)
    .replaceAll('{{duration}}', vars.duration)
    .replaceAll('{{notes}}', vars.notes.trim())
    .replaceAll('{{transcript}}', vars.transcript)

  if (vars.customPrompt?.trim()) {
    rendered = `${rendered}\n\n---\n补充指令 / Additional Instructions:\n${vars.customPrompt.trim()}`
  }

  return rendered.trim()
}

function buildLanguageInstruction(language: string): string {
  const normalized = language.trim().toLowerCase()
  if (!normalized || normalized === 'auto') {
    return '请使用与会议主要语言一致的语言输出纪要（中文为主用简体中文，英文为主用英文）。'
  }
  if (normalized.startsWith('zh')) {
    return '请统一使用清晰、专业的简体中文输出完整会议纪要（专有名词与英文术语可保留原文）。'
  }
  if (normalized.startsWith('en')) {
    return 'Write the entire meeting summary in clear, crisp professional English (preserving canonical terms from the glossary).'
  }
  return `Write the summary in target language: ${language}.`
}

const GENERIC_TOPIC_BLACKLIST = new Set([
  'ok',
  'yes',
  'done',
  'summary',
  'meeting',
  'meeting summary',
  'meeting notes',
  '会议',
  '会议纪要',
  '会议摘要',
  'ai 会议纪要',
  '核心概览',
  '核心摘要',
  '摘要',
  '未命名会议'
])

export function sanitizeGeneratedTopic(raw: string): string {
  const firstLine = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0)
  if (!firstLine) return ''

  let cleaned = firstLine
    .replace(/^#+\s*/, '')
    .replace(/^(?:会议主题|会议标题|会议名称|主题|标题|Map提取要点|分段要点|Title|Topic)\s*[:：]\s*/i, '')
    .replace(/\[\d{1,2}:\d{2}(?::\d{2})?\]/g, '')
    .replace(/[*_`~]/g, '')
    .replace(/^["'“”‘’「」『』《》()（）]+|["'“”‘’「」『』《》()（）]+$/g, '')
    .replace(/[。！？!?,，；;：:.]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()

  cleaned = stripTitlePrefixes(cleaned)
    .replace(/^["'“”‘’「」『』《》【】\[\]()（）]+|["'“”‘’「」『』《》【】\[\]()（）]+$/g, '')
    .replace(/[。！？!?,，；;：:.]+$/g, '')
    .trim()

  if (!cleaned || cleaned.length < 2) return ''
  if (GENERIC_TOPIC_BLACKLIST.has(cleaned.toLowerCase())) return ''

  const codePoints = Array.from(cleaned)
  if (codePoints.length > 28) {
    cleaned = codePoints.slice(0, 28).join('').trim()
  }
  return cleaned
}

export function extractFallbackTopicFromSummary(summaryMarkdown: string): string {
  const lines = summaryMarkdown.split(/\r?\n/).map((l) => l.trim())

  // 1. Look for a meaningful top-level H1 heading if present
  for (const line of lines) {
    const h1 = /^#\s+(.+)$/.exec(line)
    if (h1) {
      const candidate = sanitizeGeneratedTopic(h1[1])
      if (candidate) return candidate
    }
  }

  // 2. Look for first concrete body line (not a generic numbered section header)
  for (const line of lines) {
    if (!line || line.startsWith('#') || line.startsWith('|') || line.startsWith('---')) continue
    const body = line.replace(/^[-*+>\s]+/, '').trim()
    if (!body) continue
    const firstClause = body.split(/[。！？!?；;\n]/)[0] ?? body
    const candidate = sanitizeGeneratedTopic(firstClause)
    if (candidate) return candidate
  }

  return ''
}

function getShortTemplateName(name: string): string {
  const idx = name.indexOf(' / ')
  return (idx > 0 ? name.slice(0, idx) : name).trim()
}

export function parseSelectedTemplateId(
  raw: string,
  templates: readonly SummaryTemplate[]
): SummaryTemplate | null {
  if (!raw || templates.length === 0) return null
  const cleaned = raw
    .trim()
    .replace(/^```[\w-]*\s*/i, '')
    .replace(/\s*```$/i, '')
    .replace(/^(?:template(?:\s*id)?|模板\s*(?:id)?)\s*[:：]\s*/i, '')
    .replace(/^["'`「」《》【】\[\]()（）]+|["'`「」《》【】\[\]()（）.,。!！?？]+$/g, '')
    .trim()
    .toLowerCase()

  if (!cleaned) return null

  // 1. Exact ID match
  const exact = templates.find((t) => t.id.toLowerCase() === cleaned)
  if (exact) return exact

  // 2. First line exact ID match
  const firstLine = cleaned.split(/\r?\n/)[0]?.trim() ?? ''
  const firstLineExact = templates.find((t) => t.id.toLowerCase() === firstLine)
  if (firstLineExact) return firstLineExact

  // 3. Unique ID mentioned inside reply text
  const mentioned = templates.filter((t) => {
    const idLower = t.id.toLowerCase()
    const escaped = idLower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return new RegExp(`(^|[^a-z0-9_-])${escaped}([^a-z0-9_-]|$)`, 'i').test(cleaned)
  })
  if (mentioned.length === 1) {
    return mentioned[0]
  }

  return null
}

function scoreSignals(
  textLower: string,
  titleLower: string,
  strongPhrases: readonly string[],
  secondaryCues: readonly string[]
): number {
  let score = 0
  for (const phrase of strongPhrases) {
    if (titleLower.includes(phrase)) {
      score += 3
    } else if (textLower.includes(phrase)) {
      score += 2
    }
  }
  for (const cue of secondaryCues) {
    if (titleLower.includes(cue)) {
      score += 2
    } else if (textLower.includes(cue)) {
      score += 1
    }
  }
  return score
}

/**
 * Conservative heuristic template matcher:
 * Always defaults to `general-meeting` for ordinary meetings, casual chats, or ambiguous topics;
 * only picks a specialized template when strong domain signals are unmistakably present.
 */
export function selectTemplateByHeuristic(
  input: { title: string; transcriptExcerpt: string; notes?: string },
  templates: readonly SummaryTemplate[]
): SummaryTemplate {
  const fallback =
    templates.find((t) => t.id === DEFAULT_FALLBACK_TEMPLATE_ID) ?? templates[0]
  if (!fallback || templates.length <= 1) {
    return fallback
  }

  const titleLower = (input.title || '').toLowerCase()
  const bodyLower = `${input.transcriptExcerpt || ''}\n${input.notes || ''}`.toLowerCase()
  const combinedLower = `${titleLower}\n${bodyLower}`

  let bestTemplate: SummaryTemplate = fallback
  let bestScore = 0

  for (const tpl of templates) {
    if (tpl.id === DEFAULT_FALLBACK_TEMPLATE_ID) continue

    let score = 0
    if (tpl.id === 'requirements-review') {
      score = scoreSignals(
        combinedLower,
        titleLower,
        [
          '需求评审',
          '方案评审',
          '技术方案评审',
          '架构评审',
          '产品评审',
          '交付验收',
          'prd review',
          'design review',
          'architecture review',
          'rfc review'
        ],
        [
          'prd',
          '技术方案',
          '接口设计',
          'api设计',
          '原型图',
          '排期里程碑',
          '联调',
          '上线验收',
          'out of scope',
          '系统架构',
          '研发排期'
        ]
      )
    } else if (tpl.id === 'sales-followup') {
      score = scoreSignals(
        combinedLower,
        titleLower,
        [
          '销售跟进',
          '商机复盘',
          '商机推进',
          '销售线索',
          '跟进邮件',
          'bant',
          'meddic',
          'sales follow-up',
          'deal review',
          'sales pipeline'
        ],
        [
          '商机',
          '线索',
          '成单',
          '签单',
          '采购预算',
          '决策链',
          '异议处理',
          '客户异议',
          '竞品对比',
          '销售漏斗'
        ]
      )
    } else if (tpl.id === 'business-client') {
      score = scoreSignals(
        combinedLower,
        titleLower,
        [
          '商务洽谈',
          '商务沟通',
          '商务对接',
          '客户对接',
          '商务合作',
          '年度采购',
          '合作协议',
          '商务条款',
          'client business',
          'commercial negotiation'
        ],
        [
          '报价单',
          '报价方案',
          '年度报价',
          '私有化报价',
          '合同条款',
          '付款方式',
          'sla',
          '甲乙双方',
          '招投标',
          '采购合同',
          '客户诉求',
          '框架协议',
          '客户预算'
        ]
      )
    } else if (!tpl.isBuiltIn) {
      // Match user custom templates by their meaningful name stem
      const stem = getShortTemplateName(tpl.name)
        .replace(/(?:模板|纪要|总结|会议|template|notes|summary)/gi, '')
        .trim()
        .toLowerCase()
      if (stem.length >= 2) {
        if (titleLower.includes(stem)) {
          score += 3
        } else if (bodyLower.includes(stem)) {
          score += 2
        }
      }
    }

    if (score >= 2 && score > bestScore) {
      bestScore = score
      bestTemplate = tpl
    }
  }

  return bestTemplate
}

function buildSummarySystemPrompt(
  template: SummaryTemplate,
  aiGlossary: string,
  targetLanguage: string
): string {
  const sections: string[] = [template.systemPrompt.trim()]

  if (aiGlossary.trim()) {
    sections.push(
      `## 领域术语与专有名词表 (Domain Glossary)\n以下是用户维护的客户名、产品术语与常见误识别对照，请在总结中严格采用标准术语并结合其业务含义准确理解上下文：\n${aiGlossary.trim()}`
    )
  }

  sections.push(
    `## 输出规范\n- ${buildLanguageInstruction(targetLanguage)}\n- 关键结论、客户需求、承诺事项与行动项务必保留对应的 [MM:SS] 时间戳引用（如 [05:12]），便于用户点击直接跳转到原音位置。`
  )

  return sections.join('\n\n')
}

export class PipelineManager extends EventEmitter {
  private readonly configStore: ConfigStore
  private readonly secretStore: SecretStore
  private readonly meetingRepo: MeetingRepo
  private readonly corpusService: CorpusService
  private readonly templateService: TemplateService
  private readonly db?: MeetingDatabase
  private readonly asrClient: AsrClient
  private readonly aiClient: AiClient
  private readonly decodeFallback?: AudioDecodeFallback
  private readonly explicitAsrConcurrency?: number
  private readonly mapConcurrency: number
  private readonly singlePassCharBudget: number
  private readonly mapChunkCharSize: number
  private readonly asyncPollInitialDelayMs?: number
  private readonly asyncPollMaxDelayMs?: number
  private readonly asrTickerIntervalMs: number
  private readonly asrWaitFeedbackDelaySec: number
  private readonly asrWaitEmitThrottleMs: number
  private readonly wanChunkCompressor: (
    wavBuffer: Buffer,
    signal?: AbortSignal
  ) => Promise<Buffer | null>
  private readonly ffmpegPath?: string
  private readonly activeJobs = new Map<string, ActiveJobEntry>()
  private readonly lastProgressKeys = new Map<string, string>()

  constructor(deps: PipelineManagerDeps) {
    super()
    this.configStore = deps.configStore
    this.secretStore = deps.secretStore
    this.meetingRepo = deps.meetingRepo
    this.corpusService = deps.corpusService
    this.templateService = deps.templateService
    this.db = deps.db
    this.asrClient = deps.asrClient ?? new AsrClient()
    this.aiClient = deps.aiClient ?? new AiClient()
    this.decodeFallback = deps.decodeFallback
    this.explicitAsrConcurrency =
      deps.asrConcurrency !== undefined ? Math.max(1, Math.round(deps.asrConcurrency)) : undefined
    this.mapConcurrency = Math.max(1, deps.mapConcurrency ?? DEFAULT_MAP_CONCURRENCY)
    this.singlePassCharBudget = Math.max(
      4000,
      deps.singlePassCharBudget ?? DEFAULT_SINGLE_PASS_CHAR_BUDGET
    )
    this.mapChunkCharSize = Math.max(2000, deps.mapChunkCharSize ?? DEFAULT_MAP_CHUNK_CHAR_SIZE)
    this.asyncPollInitialDelayMs = deps.asyncPollInitialDelayMs
    this.asyncPollMaxDelayMs = deps.asyncPollMaxDelayMs
    this.asrTickerIntervalMs = Math.max(10, deps.asrTickerIntervalMs ?? DEFAULT_ASR_TICKER_INTERVAL_MS)
    this.asrWaitFeedbackDelaySec = Math.max(
      0,
      deps.asrWaitFeedbackDelaySec ?? DEFAULT_ASR_WAIT_FEEDBACK_DELAY_SEC
    )
    this.asrWaitEmitThrottleMs = Math.max(
      0,
      deps.asrWaitEmitThrottleMs ??
        (deps.asrTickerIntervalMs !== undefined
          ? Math.min(DEFAULT_ASR_WAIT_EMIT_THROTTLE_MS, this.asrTickerIntervalMs * 2)
          : DEFAULT_ASR_WAIT_EMIT_THROTTLE_MS)
    )
    this.ffmpegPath = deps.ffmpegPath
    this.wanChunkCompressor =
      deps.wanChunkCompressor ??
      ((wavBuffer, signal) =>
        compressWavChunkToMp3(wavBuffer, { signal, ffmpegPath: this.ffmpegPath }))
  }

  onProgress(listener: (event: PipelineProgressEvent) => void): () => void {
    this.on('progress', listener)
    return () => {
      this.off('progress', listener)
    }
  }

  onSummaryStream(listener: (chunk: SummaryStreamChunk) => void): () => void {
    this.on('summary-stream', listener)
    return () => {
      this.off('summary-stream', listener)
    }
  }

  onMeetingUpdated(listener: (meeting: MeetingRecord) => void): () => void {
    this.on('meeting-updated', listener)
    return () => {
      this.off('meeting-updated', listener)
    }
  }

  isRunning(meetingId: string): boolean {
    return this.activeJobs.has(meetingId)
  }

  hasAnyActiveJob(): boolean {
    return this.activeJobs.size > 0
  }

  clearAsrCapabilityCache(): void {
    this.asrClient.clearCapabilityCache()
  }

  cancel(meetingId: string): void {
    this.lastProgressKeys.delete(meetingId)
    const active = this.activeJobs.get(meetingId)
    if (active) {
      active.controller.abort(new DOMException('Canceled by user', 'AbortError'))
      return
    }

    // No active backend job (e.g. renderer stuck in stale state): restore stuck DB status if needed
    // and emit a terminal cleanup progress event so the renderer clears state cleanly.
    const existing = this.meetingRepo.getRecord(meetingId)
    if (existing && (existing.status === 'transcribing' || existing.status === 'summarizing')) {
      const restoredStatus: MeetingStatus = existing.hasSummary
        ? 'completed'
        : existing.hasTranscript
          ? 'transcribed'
          : 'recorded'
      const updated = this.meetingRepo.updateState(meetingId, {
        status: restoredStatus,
        errorMessage: null
      })
      this.emitMeetingUpdated(updated)
    }
    this.emit('progress', {
      jobId: `cancel-${randomUUID()}`,
      meetingId,
      stage: 'done',
      progress: 100,
      message: '已取消并清理任务状态'
    } satisfies PipelineProgressEvent)
  }

  cancelAll(): void {
    for (const active of this.activeJobs.values()) {
      active.controller.abort(new DOMException('Shutting down', 'AbortError'))
    }
  }

  async testAsr(options?: AsrTestOptions): Promise<ConnectionTestResult> {
    const cfg = this.configStore.get()
    const savedKey = this.secretStore.get('asrApiKey')
    return this.asrClient.testAsrConnection({
      protocol: options?.protocol ?? cfg.asr.protocol,
      baseUrl: options?.baseUrl?.trim() || cfg.asr.baseUrl,
      model: options?.model?.trim() || cfg.asr.model,
      apiKey: options?.apiKey !== undefined ? options.apiKey : savedKey,
      customHeaders: options?.customHeaders ?? cfg.asr.customHeaders
    })
  }

  async testAi(options?: AiTestOptions): Promise<ConnectionTestResult> {
    const cfg = this.configStore.get()
    const savedKey = this.secretStore.get('aiApiKey')
    return this.aiClient.testAiConnection({
      provider: options?.provider ?? cfg.ai.provider,
      baseUrl: options?.baseUrl?.trim() || cfg.ai.baseUrl,
      model: options?.model?.trim() || cfg.ai.model,
      apiKey: options?.apiKey !== undefined ? options.apiKey : savedKey,
      customHeaders: options?.customHeaders ?? cfg.ai.customHeaders
    })
  }

  async listAsrModels(options?: AsrModelListOptions): Promise<ModelListResult> {
    const cfg = this.configStore.get()
    const savedKey = this.secretStore.get('asrApiKey')
    return this.asrClient.listModels({
      protocol: options?.protocol ?? cfg.asr.protocol,
      baseUrl: options?.baseUrl?.trim() || cfg.asr.baseUrl,
      apiKey: options?.apiKey !== undefined ? options.apiKey : savedKey,
      customHeaders: options?.customHeaders ?? cfg.asr.customHeaders
    })
  }

  async listAiModels(options?: AiModelListOptions): Promise<ModelListResult> {
    const cfg = this.configStore.get()
    const savedKey = this.secretStore.get('aiApiKey')
    return this.aiClient.listModels({
      provider: options?.provider ?? cfg.ai.provider,
      baseUrl: options?.baseUrl?.trim() || cfg.ai.baseUrl,
      apiKey: options?.apiKey !== undefined ? options.apiKey : savedKey,
      customHeaders: options?.customHeaders ?? cfg.ai.customHeaders
    })
  }

  async transcribe(options: TranscribeOptions): Promise<MeetingDetail> {
    const { meetingId } = options
    const meeting = this.meetingRepo.get(meetingId)
    if (!meeting) {
      throw new Error(`Meeting not found: ${meetingId}`)
    }

    if (options.force === false && meeting.hasTranscript && meeting.segments.length > 0) {
      return meeting
    }

    if (this.activeJobs.has(meetingId)) {
      throw new Error(`Pipeline task is already running for meeting ${meetingId}`)
    }

    const micPath = this.meetingRepo.getAudioFilePath(meetingId, 'mic')
    const sysPath = this.meetingRepo.getAudioFilePath(meetingId, 'system')
    if (!micPath && !sysPath) {
      throw new Error('该会议没有可转写的音频文件。/ No audio files found for this meeting.')
    }

    const config = this.configStore.get()
    const asrApiKey = this.secretStore.get('asrApiKey')
    const needsAsrKey =
      config.asr.provider !== 'local-whisper' && !isLocalEndpointUrl(config.asr.baseUrl)
    if (needsAsrKey && !asrApiKey) {
      throw new Error('未配置 ASR API Key，请前往「设置 -> 转录 API」填写。/ ASR API key is not configured.')
    }

    const controller = new AbortController()
    const jobId = randomUUID()
    this.lastProgressKeys.delete(meetingId)
    this.activeJobs.set(meetingId, { jobId, type: 'transcribe', controller })
    this.db?.createPipelineJob({ id: jobId, meetingId, jobType: 'transcribe', stage: 'preparing' })

    const fallbackStatus: MeetingStatus = meeting.hasSummary
      ? 'completed'
      : meeting.hasTranscript
        ? 'transcribed'
        : 'recorded'

    let savedDetail: MeetingDetail

    try {
      this.assertMeetingStillExists(meetingId)
      const updatedRec = this.meetingRepo.updateState(meetingId, {
        status: 'transcribing',
        errorMessage: null
      })
      this.emitMeetingUpdated(updatedRec)
      this.emitProgress(meetingId, jobId, 'preparing', 5, '正在准备音频与语料快照…')

      // 1. Snapshot enabled corpus entries
      const enabledCorpus = this.corpusService.getEnabledEntries()
      const injection = buildCorpusInjection(enabledCorpus)
      this.assertMeetingStillExists(meetingId)
      this.meetingRepo.saveVocabularySnapshot(meetingId, enabledCorpus)

      if (controller.signal.aborted) {
        throw new DOMException('Canceled by user', 'AbortError')
      }

      // 2. Plan tracks: fast-lane local decode + VAD sync chunking FIRST by default (`asyncMode: 'auto'`).
      // Only route directly to `/v1/meetings/transcribe` up-front when `asyncMode === 'always'`.
      // In `auto` mode, `/v1/meetings/transcribe` serves as an automatic emergency fallback ONLY IF
      // local decoding fails to split a non-WAV file and sync `/v1/audio/transcriptions` hits HTTP 413.
      const injectedPrompt = config.asr.enableCorpusPrompt ? injection.asrPrompt : ''
      const customVocabulary = config.asr.enableCorpusPrompt
        ? enabledCorpus.map((e) => e.term.trim()).filter(Boolean)
        : []
      const hasDualTracks = Boolean(micPath && sysPath)
      const isEn = config.locale === 'en-US'
      const resolvedProtocol = this.asrClient.resolveProtocol(
        config.asr.protocol,
        config.asr.baseUrl,
        config.asr.model
      )

      const trackEntries: Array<{ track: AudioTrackType; filePath: string }> = []
      if (micPath) trackEntries.push({ track: 'mic', filePath: micPath })
      if (sysPath) trackEntries.push({ track: 'system', filePath: sysPath })

      const shouldTryAsyncForTrack = (): boolean => {
        if (resolvedProtocol !== 'openai') return false
        if (config.asr.asyncMode !== 'always') return false
        const caps = this.asrClient.getCachedCapabilities(config.asr.baseUrl, config.asr.model)
        if (caps?.supportsAsyncMeetings === false) return false
        return true
      }

      const asyncCandidateTracks: Array<{ track: AudioTrackType; filePath: string }> = []
      const syncTracks: Array<{ track: AudioTrackType; filePath: string }> = []
      for (const entry of trackEntries) {
        if (shouldTryAsyncForTrack()) {
          asyncCandidateTracks.push(entry)
        } else {
          syncTracks.push(entry)
        }
      }

      const allRawSegments: RawAsrSegment[] = []
      let currentProgress = 14
      let asyncTracksSucceeded = 0

      const waitThresholdMs = this.asrWaitFeedbackDelaySec * 1000

      const runAsyncMeetingTrack = async (
        entry: { track: AudioTrackType; filePath: string },
        asyncStartPct: number,
        asyncSpanPct: number,
        opts: { allowSyncFallback: boolean; enableDiarization: boolean }
      ) => {
        currentProgress = Math.max(currentProgress, asyncStartPct)
        const trackFileName = basename(entry.filePath)
        let lastAsyncIndeterminate = true
        let lastAsyncUpstreamStage = 'waiting'
        this.emitProgress(
          meetingId,
          jobId,
          'transcribing',
          currentProgress,
          isEn ? 'Submitting async long-audio transcription…' : '正在提交长音频异步转写任务…',
          trackFileName,
          undefined,
          { indeterminate: true, upstreamStage: 'waiting' }
        )

        const asyncStartedAt = Date.now()
        let lastAsyncInfo: AsyncMeetingProgress | null = null
        let latestAsyncStatusMsg: string | null = null
        let lastAsyncEmitAt = asyncStartedAt

        const asyncTicker = setInterval(() => {
          if (controller.signal.aborted) return
          const now = Date.now()
          if (now - lastAsyncEmitAt < this.asrWaitEmitThrottleMs) return
          const elapsedMs = now - asyncStartedAt
          const elapsedSec = Math.max(1, Math.floor(elapsedMs / 1000))

          if (latestAsyncStatusMsg) {
            lastAsyncEmitAt = now
            const baseMsg = latestAsyncStatusMsg.replace(/[…]+$/, '').replace(/\.{3}$/, '').trim()
            const msg =
              elapsedMs >= waitThresholdMs
                ? isEn
                  ? `${baseMsg} (${elapsedSec}s elapsed)…`
                  : `${baseMsg}（已等待 ${elapsedSec}s）…`
                : `${baseMsg}…`
            this.emitProgress(
              meetingId,
              jobId,
              'transcribing',
              currentProgress,
              msg,
              lastAsyncInfo?.stage || trackFileName,
              undefined,
              {
                indeterminate: lastAsyncIndeterminate,
                upstreamStage: lastAsyncUpstreamStage
              }
            )
            return
          }

          if (lastAsyncInfo) {
            if (lastAsyncUpstreamStage === 'done' && !lastAsyncIndeterminate) return
            lastAsyncEmitAt = now
            this.emitProgress(
              meetingId,
              jobId,
              'transcribing',
              currentProgress,
              formatAsyncMeetingStageMessage(lastAsyncInfo, config.locale, elapsedSec),
              lastAsyncInfo.stage || lastAsyncUpstreamStage || trackFileName,
              undefined,
              {
                indeterminate: lastAsyncIndeterminate,
                upstreamStage: lastAsyncUpstreamStage
              }
            )
            return
          }

          if (elapsedMs >= waitThresholdMs) {
            lastAsyncEmitAt = now
            this.emitProgress(
              meetingId,
              jobId,
              'transcribing',
              currentProgress,
              isEn
                ? `Submitting async long-audio transcription (${elapsedSec}s elapsed)…`
                : `正在提交长音频异步转写任务（已等待 ${elapsedSec}s）…`,
              trackFileName,
              undefined,
              { indeterminate: true, upstreamStage: 'waiting' }
            )
          }
        }, this.asrTickerIntervalMs)

        try {
          const rawFileBuffer = readFileSync(entry.filePath)
          let uploadBuffer: Buffer = rawFileBuffer
          let uploadFileName = trackFileName
          let uploadMimeType = getAudioMimeType(entry.filePath)
          const isWavFile = extname(entry.filePath).toLowerCase() === '.wav'
          const shouldCompressAsyncWan =
            config.asr.provider !== 'local-whisper' &&
            !isPrivateOrLanEndpointUrl(config.asr.baseUrl) &&
            isWavFile &&
            rawFileBuffer.length > WAN_ASYNC_MP3_COMPRESS_MIN_BYTES
          if (shouldCompressAsyncWan) {
            try {
              const compressedMp3 = await this.wanChunkCompressor(rawFileBuffer, controller.signal)
              if (
                !controller.signal.aborted &&
                compressedMp3 &&
                compressedMp3.length > 0 &&
                compressedMp3.length < rawFileBuffer.length
              ) {
                uploadBuffer = compressedMp3
                uploadFileName = /\.wav$/i.test(trackFileName)
                  ? trackFileName.replace(/\.wav$/i, '.mp3')
                  : `${trackFileName}.mp3`
                uploadMimeType = 'audio/mpeg'
              }
            } catch (compressErr) {
              if (controller.signal.aborted || isAbortError(compressErr)) {
                throw compressErr
              }
              // Fall back cleanly to original WAV when MP3 compression is unavailable
            }
          }

          return await this.asrClient.transcribeMeetingAsync({
            protocol: resolvedProtocol,
            baseUrl: config.asr.baseUrl,
            model: config.asr.model,
            apiKey: asrApiKey,
            language: config.asr.language,
            prompt: injectedPrompt,
            context: injectedPrompt,
            customHeaders: config.asr.customHeaders,
            enableDiarization: opts.enableDiarization,
            locale: config.locale,
            signal: controller.signal,
            fileBuffer: uploadBuffer,
            fileName: uploadFileName,
            mimeType: uploadMimeType,
            track: entry.track,
            pollInitialDelayMs: this.asyncPollInitialDelayMs,
            pollMaxDelayMs: this.asyncPollMaxDelayMs,
            allowSyncFallback: opts.allowSyncFallback,
            onStatus: (statusInfo: AsrStatusUpdate) => {
              if (controller.signal.aborted) return
              latestAsyncStatusMsg = statusInfo.message
              lastAsyncEmitAt = Date.now()
              this.emitProgress(
                meetingId,
                jobId,
                'transcribing',
                currentProgress,
                statusInfo.message,
                lastAsyncInfo?.stage || trackFileName,
                undefined,
                {
                  indeterminate: lastAsyncIndeterminate,
                  upstreamStage: lastAsyncUpstreamStage
                }
              )
            },
            onProgress: (info) => {
              lastAsyncInfo = info
              latestAsyncStatusMsg = null
              const upstreamStage = resolveAsyncUpstreamStage(info)
              const indeterminate = isAsyncProgressIndeterminate(info)
              lastAsyncUpstreamStage = upstreamStage
              lastAsyncIndeterminate = indeterminate

              let pct = currentProgress
              if (!indeterminate) {
                const frac =
                  typeof info.progress === 'number' &&
                  Number.isFinite(info.progress) &&
                  info.progress > 0
                    ? info.progress
                    : 1
                pct = Math.max(
                  currentProgress,
                  Math.min(82, Math.round(asyncStartPct + frac * asyncSpanPct))
                )
                currentProgress = pct
              }

              const now = Date.now()
              lastAsyncEmitAt = now
              const elapsedSec = Math.floor((now - asyncStartedAt) / 1000)
              this.emitProgress(
                meetingId,
                jobId,
                'transcribing',
                pct,
                formatAsyncMeetingStageMessage(
                  info,
                  config.locale,
                  elapsedSec >= 1 ? elapsedSec : undefined
                ),
                info.stage ? `${info.stage}` : upstreamStage || trackFileName,
                undefined,
                { indeterminate, upstreamStage }
              )
            }
          })
        } finally {
          clearInterval(asyncTicker)
        }
      }

      // 2a. Explicit full-meeting async transcription (`asyncMode === 'always'`)
      // (still falls back to local chunked sync if the server responds 404/405/501 unsupported)
      if (asyncCandidateTracks.length > 0) {
        for (let i = 0; i < asyncCandidateTracks.length; i++) {
          const entry = asyncCandidateTracks[i]
          if (controller.signal.aborted) {
            throw new DOMException('Canceled by user', 'AbortError')
          }

          // If an earlier track already learned this endpoint doesn't support async meetings, fall back immediately
          if (
            this.asrClient.getCachedCapabilities(config.asr.baseUrl, config.asr.model)
              ?.supportsAsyncMeetings === false
          ) {
            syncTracks.push(entry)
            continue
          }

          const hasRemainingSync = syncTracks.length > 0
          const asyncStartPct = hasRemainingSync
            ? Math.round(16 + (i / asyncCandidateTracks.length) * 32)
            : Math.round(16 + (i / asyncCandidateTracks.length) * 66)
          const asyncSpanPct = hasRemainingSync
            ? Math.round(32 / asyncCandidateTracks.length)
            : Math.round(66 / asyncCandidateTracks.length)

          const asyncResult = await runAsyncMeetingTrack(entry, asyncStartPct, asyncSpanPct, {
            allowSyncFallback: false,
            enableDiarization:
              config.asr.asyncMode === 'always' &&
              config.asr.enableDiarization &&
              !(hasDualTracks && entry.track === 'mic')
          })

          if (asyncResult.supported) {
            asyncTracksSucceeded++
            allRawSegments.push(...asyncResult.segments)
          } else {
            if (asyncResult.transientFallback) {
              console.warn(
                '[meeting-relay:pipeline]',
                `Async meeting submit failed (status=${asyncResult.statusCode || 'network'}: ${asyncResult.reason}); falling back to local chunked sync.`
              )
            }
            // Silently fall back to local decode + VAD chunking + sync `/v1/audio/transcriptions`
            syncTracks.push(entry)
          }
        }
      }

      // 2b. Local decode + adaptive VAD chunking for fast-lane sync tracks (or async-unsupported fallback tracks)
      const tasks: Array<{
        track: AudioTrackType
        chunk: AudioChunk
        sourceFilePath: string
        isUnsplitRawFallback: boolean
      }> = []
      if (syncTracks.length > 0) {
        const vadPct = Math.max(currentProgress, 14)
        currentProgress = vadPct
        this.emitProgress(meetingId, jobId, 'vad', vadPct, '正在执行自适应静音检测与语义分段…')

        const refreshedCaps = this.asrClient.getCachedCapabilities(config.asr.baseUrl, config.asr.model)
        const syncTargetChunkSec = refreshedCaps?.maxSyncChunkSec
          ? Math.min(config.asr.chunkSeconds, refreshedCaps.maxSyncChunkSec)
          : config.asr.chunkSeconds

        for (const entry of syncTracks) {
          if (controller.signal.aborted) {
            throw new DOMException('Canceled by user', 'AbortError')
          }
          const isWavFile = extname(entry.filePath).toLowerCase() === '.wav'
          const chunks = await prepareAudioChunksAsync(entry.filePath, {
            targetChunkSec: syncTargetChunkSec,
            fileNamePrefix: entry.track,
            decodeFallback: this.decodeFallback,
            ffmpegPath: this.ffmpegPath,
            signal: controller.signal
          })
          const isUnsplitRawFallback =
            !isWavFile && chunks.length === 1 && chunks[0].mimeType !== 'audio/wav'
          for (const chunk of chunks) {
            tasks.push({
              track: entry.track,
              chunk,
              sourceFilePath: entry.filePath,
              isUnsplitRawFallback
            })
          }
        }
      }

      if (tasks.length === 0 && asyncTracksSucceeded === 0) {
        this.assertMeetingStillExists(meetingId)
        savedDetail = this.meetingRepo.saveTranscript(meetingId, [], {
          vocabularySnapshot: enabledCorpus,
          status: 'transcribed'
        })
        this.safeUpdatePipelineJob(jobId, {
          status: 'completed',
          stage: 'done',
          progress: 100,
          finishedAt: new Date().toISOString()
        })
        this.emitMeetingUpdated(savedDetail)
        this.emitProgress(meetingId, jobId, 'done', 100, '音频未检测到有效人声，已跳过转写。')
        return savedDetail
      }

      // 3. Upload sync chunks with AIMD adaptive bounded concurrency, optional WAN MP3 compression,
      //    live elapsed/retry feedback, and automatic async fallback for unsplit non-WAV 413 in `auto` mode.
      const deferredAsyncFallbackTracks: Array<{
        track: AudioTrackType
        filePath: string
        originalError: unknown
      }> = []

      if (tasks.length > 0) {
        const adaptivePool = createAdaptiveConcurrencyController({
          configuredConcurrency: config.asr.concurrency,
          provider: config.asr.provider,
          baseUrl: config.asr.baseUrl,
          overrideConcurrency: this.explicitAsrConcurrency
        })

        const shouldCompressWanChunks =
          resolvedProtocol === 'openai' &&
          config.asr.provider !== 'local-whisper' &&
          !isPrivateOrLanEndpointUrl(config.asr.baseUrl)

        let completedChunks = 0
        let lastChunkDoneAt = Date.now()
        let latestStatusMsg: string | null = null
        let lastStatusOrWaitEmitAt = lastChunkDoneAt
        const syncStartPct = Math.max(currentProgress, 18)
        const syncSpanPct = Math.max(10, 82 - syncStartPct)
        currentProgress = syncStartPct
        this.emitProgress(
          meetingId,
          jobId,
          'transcribing',
          currentProgress,
          isEn
            ? `Transcribing audio (${tasks.length} chunks)…`
            : `正在转写音频（共 ${tasks.length} 个分段）…`,
          `0 / ${tasks.length}`,
          undefined,
          { indeterminate: true, upstreamStage: 'waiting' }
        )

        // Cold-start indeterminate UX while completedChunks === 0, switching to smooth determinate progress once >= 1 chunk finishes
        const asrTicker = setInterval(() => {
          if (controller.signal.aborted) return
          const now = Date.now()
          const elapsedMs = now - lastChunkDoneAt
          const elapsedSec = Math.max(1, Math.floor(elapsedMs / 1000))

          if (completedChunks === 0) {
            if (now - lastStatusOrWaitEmitAt < this.asrWaitEmitThrottleMs) {
              return
            }
            if (latestStatusMsg) {
              lastStatusOrWaitEmitAt = now
              const msg = formatSyncStatusMessage(
                latestStatusMsg,
                completedChunks,
                tasks.length,
                config.locale,
                elapsedMs >= waitThresholdMs ? elapsedSec : undefined
              )
              this.emitProgress(
                meetingId,
                jobId,
                'transcribing',
                currentProgress,
                msg,
                `0 / ${tasks.length}`,
                undefined,
                { indeterminate: true, upstreamStage: 'waiting' }
              )
            } else if (elapsedMs >= waitThresholdMs) {
              lastStatusOrWaitEmitAt = now
              const msg = isEn
                ? `Waiting for first server response (model loading/switching may take 20–40s, ${elapsedSec}s elapsed)…`
                : `正在等待服务端首段响应（若模型正在加载/切换，首次可能需 20–40 秒，已等待 ${elapsedSec}s）…`
              this.emitProgress(
                meetingId,
                jobId,
                'transcribing',
                currentProgress,
                msg,
                `0 / ${tasks.length}`,
                undefined,
                { indeterminate: true, upstreamStage: 'waiting' }
              )
            }
            return
          }

          const nextMilestone = Math.min(
            81,
            Math.round(syncStartPct + ((completedChunks + 0.85) / tasks.length) * syncSpanPct)
          )

          if (currentProgress < nextMilestone) {
            currentProgress++
            lastStatusOrWaitEmitAt = now
            const msg = latestStatusMsg
              ? formatSyncStatusMessage(
                  latestStatusMsg,
                  completedChunks,
                  tasks.length,
                  config.locale
                )
              : isEn
                ? `Transcribing audio chunks (${completedChunks}/${tasks.length})…`
                : `正在转写音频分段（${completedChunks}/${tasks.length}）…`
            this.emitProgress(
              meetingId,
              jobId,
              'transcribing',
              currentProgress,
              msg,
              `${completedChunks} / ${tasks.length}`,
              undefined,
              { indeterminate: false, upstreamStage: 'transcribing' }
            )
            return
          }

          if (now - lastStatusOrWaitEmitAt < this.asrWaitEmitThrottleMs) {
            return
          }

          if (latestStatusMsg) {
            lastStatusOrWaitEmitAt = now
            const msg = formatSyncStatusMessage(
              latestStatusMsg,
              completedChunks,
              tasks.length,
              config.locale,
              elapsedMs >= waitThresholdMs ? elapsedSec : undefined
            )
            this.emitProgress(
              meetingId,
              jobId,
              'transcribing',
              currentProgress,
              msg,
              `${completedChunks} / ${tasks.length}`,
              undefined,
              { indeterminate: false, upstreamStage: 'transcribing' }
            )
          } else if (elapsedMs >= waitThresholdMs) {
            lastStatusOrWaitEmitAt = now
            const msg = isEn
              ? `Waiting for server response (${elapsedSec}s elapsed, chunk ${completedChunks}/${tasks.length})…`
              : `正在等待服务端响应（已等待 ${elapsedSec}s，分段 ${completedChunks}/${tasks.length}）…`
            this.emitProgress(
              meetingId,
              jobId,
              'transcribing',
              currentProgress,
              msg,
              `${completedChunks} / ${tasks.length}`,
              undefined,
              { indeterminate: false, upstreamStage: 'transcribing' }
            )
          }
        }, this.asrTickerIntervalMs)

        let chunkSegmentLists: RawAsrSegment[][]
        try {
          chunkSegmentLists = await runWithConcurrency(
            tasks,
            adaptivePool,
            async (task, _idx, workerSignal) => {
              let effectiveChunk = task.chunk
              if (
                shouldCompressWanChunks &&
                task.chunk.mimeType === 'audio/wav' &&
                task.chunk.buffer.length > WAN_MP3_COMPRESS_MIN_BYTES
              ) {
                const compressedMp3 = await this.wanChunkCompressor(task.chunk.buffer, workerSignal)
                if (
                  !workerSignal.aborted &&
                  compressedMp3 &&
                  compressedMp3.length > 0 &&
                  compressedMp3.length < task.chunk.buffer.length
                ) {
                  effectiveChunk = {
                    ...task.chunk,
                    buffer: compressedMp3,
                    fileName: /\.wav$/i.test(task.chunk.fileName)
                      ? task.chunk.fileName.replace(/\.wav$/i, '.mp3')
                      : `${task.chunk.fileName}.mp3`,
                    mimeType: 'audio/mpeg',
                    originalWavBuffer: task.chunk.buffer
                  }
                }
              }

              let segs: RawAsrSegment[]
              try {
                segs = await this.asrClient.transcribeChunk(effectiveChunk, task.track, {
                  protocol: config.asr.protocol,
                  baseUrl: config.asr.baseUrl,
                  model: config.asr.model,
                  apiKey: asrApiKey,
                  language: config.asr.language,
                  prompt: injectedPrompt,
                  customVocabulary,
                  customHeaders: config.asr.customHeaders,
                  requestVerboseJson: config.asr.requestVerboseJson,
                  enableDiarization:
                    config.asr.enableDiarization && !(hasDualTracks && task.track === 'mic'),
                  locale: config.locale,
                  signal: workerSignal,
                  onRateLimit: (retryAfterMs) => adaptivePool.onRateLimit(retryAfterMs),
                  waitForCooldown: (sig) => adaptivePool.waitForCooldown(sig),
                  onStatus: (statusInfo) => {
                    if (workerSignal.aborted) return
                    latestStatusMsg = statusInfo.message
                    lastStatusOrWaitEmitAt = Date.now()
                    const waitingFirst = completedChunks === 0
                    this.emitProgress(
                      meetingId,
                      jobId,
                      'transcribing',
                      currentProgress,
                      formatSyncStatusMessage(
                        statusInfo.message,
                        completedChunks,
                        tasks.length,
                        config.locale
                      ),
                      `${completedChunks} / ${tasks.length}`,
                      undefined,
                      {
                        indeterminate: waitingFirst,
                        upstreamStage: waitingFirst ? 'waiting' : 'transcribing'
                      }
                    )
                  },
                  sourceFilePath: task.sourceFilePath,
                  decodeFallback: this.decodeFallback
                })
              } catch (chunkErr) {
                const canAutoFallbackToAsync =
                  !workerSignal.aborted &&
                  task.isUnsplitRawFallback &&
                  resolvedProtocol === 'openai' &&
                  config.asr.asyncMode === 'auto' &&
                  this.asrClient.getCachedCapabilities(config.asr.baseUrl, config.asr.model)
                    ?.supportsAsyncMeetings !== false &&
                  isAsrPayloadOrDurationLimitError(chunkErr)

                if (canAutoFallbackToAsync) {
                  console.warn(
                    '[meeting-relay:pipeline]',
                    `Unsplit non-WAV track (${basename(task.sourceFilePath)}) hit sync payload/duration limit; auto-falling back to /v1/meetings/transcribe.`
                  )
                  deferredAsyncFallbackTracks.push({
                    track: task.track,
                    filePath: task.sourceFilePath,
                    originalError: chunkErr
                  })
                  return []
                }
                throw chunkErr
              }

              if (!workerSignal.aborted) {
                completedChunks++
                lastChunkDoneAt = Date.now()
                latestStatusMsg = null
                lastStatusOrWaitEmitAt = lastChunkDoneAt
                const pct = Math.max(
                  currentProgress,
                  Math.round(syncStartPct + (completedChunks / tasks.length) * syncSpanPct)
                )
                currentProgress = pct
                this.emitProgress(
                  meetingId,
                  jobId,
                  'transcribing',
                  pct,
                  isEn
                    ? `Transcribing audio chunks (${completedChunks}/${tasks.length})…`
                    : `正在转写音频分段（${completedChunks}/${tasks.length}）…`,
                  effectiveChunk.fileName,
                  undefined,
                  { indeterminate: false, upstreamStage: 'transcribing' }
                )
              }
              return segs
            },
            controller.signal
          )
        } finally {
          clearInterval(asrTicker)
        }

        allRawSegments.push(...chunkSegmentLists.flat())
      }

      // 3b. Automatic async fallback for any unsplit non-WAV track that hit sync HTTP 413 in `auto` mode
      if (deferredAsyncFallbackTracks.length > 0) {
        const fbStartBase = Math.min(72, Math.max(currentProgress, 24))
        const fbSpanEach = Math.max(
          8,
          Math.floor((82 - fbStartBase) / deferredAsyncFallbackTracks.length)
        )
        for (let i = 0; i < deferredAsyncFallbackTracks.length; i++) {
          const fbEntry = deferredAsyncFallbackTracks[i]
          if (controller.signal.aborted) {
            throw new DOMException('Canceled by user', 'AbortError')
          }
          const asyncResult = await runAsyncMeetingTrack(
            fbEntry,
            fbStartBase + i * fbSpanEach,
            fbSpanEach,
            {
              allowSyncFallback: false,
              enableDiarization: false
            }
          )
          if (asyncResult.supported) {
            asyncTracksSucceeded++
            allRawSegments.push(...asyncResult.segments)
          } else {
            throw fbEntry.originalError
          }
        }
      }

      // 4. Merge, PromptEcho filter, cross-track bleed removal & corpus alias normalization
      this.emitProgress(meetingId, jobId, 'merging', 86, '正在合并双轨时间轴并抑制串音回声…')
      this.emitProgress(meetingId, jobId, 'correcting', 92, '正在执行语料术语纠偏与保存…')

      const defaultSpeakers =
        config.locale === 'en-US'
          ? { mic: 'Me', system: 'Remote' }
          : { mic: '我', system: '对方' }

      const finalSegments = mergeAndPostProcessTranscript(allRawSegments, {
        injectedPrompt,
        corpusEntries: enabledCorpus,
        enablePromptEchoFilter: config.asr.enableCorpusPrompt,
        enableCrossTrackDedup: config.asr.enableCrossTrackDedup,
        enablePostCorrection: config.asr.enablePostCorrection,
        speakerAliases: meeting.speakerAliases,
        defaultSpeakers
      })

      this.assertMeetingStillExists(meetingId)
      savedDetail = this.meetingRepo.saveTranscript(meetingId, finalSegments, {
        vocabularySnapshot: enabledCorpus,
        status: 'transcribed'
      })

      this.safeUpdatePipelineJob(jobId, {
        status: 'completed',
        stage: 'done',
        progress: 100,
        finishedAt: new Date().toISOString()
      })
      this.emitMeetingUpdated(savedDetail)
      this.emitProgress(
        meetingId,
        jobId,
        'done',
        100,
        `转写完成，共生成 ${finalSegments.length} 条对话分段。`
      )
    } catch (error) {
      const canceled = controller.signal.aborted || isAbortError(error)
      const errMsg = canceled
        ? '转写任务已取消'
        : error instanceof Error
          ? error.message
          : String(error)

      const nextStatus: MeetingStatus = canceled ? fallbackStatus : 'error'
      this.safeUpdatePipelineJob(jobId, {
        status: canceled ? 'canceled' : 'failed',
        stage: 'error',
        errorMessage: errMsg,
        finishedAt: new Date().toISOString()
      })
      if (this.meetingRepo.getRecord(meetingId)) {
        const updated = this.meetingRepo.updateState(meetingId, {
          status: nextStatus,
          errorMessage: canceled ? null : errMsg
        })
        this.emitMeetingUpdated(updated)
        this.emitProgress(meetingId, jobId, 'error', 0, errMsg, undefined, errMsg)
      }
      throw error
    } finally {
      this.activeJobs.delete(meetingId)
      this.lastProgressKeys.delete(meetingId)
    }

    // 5. Optionally trigger AI summarization when autoSummarize is enabled and AI is configured
    if (
      config.ai.autoSummarize &&
      savedDetail.segments.length > 0 &&
      this.meetingRepo.getRecord(meetingId)
    ) {
      const aiApiKey = this.secretStore.get('aiApiKey')
      const aiReady =
        Boolean(aiApiKey) ||
        config.ai.presetId === 'ollama' ||
        isLocalEndpointUrl(config.ai.baseUrl)
      if (aiReady) {
        try {
          return await this.summarize({ meetingId })
        } catch {
          // Keep the newly saved transcript intact; summarize() has already emitted error events/status
          return this.meetingRepo.get(meetingId) ?? savedDetail
        }
      }
    }

    return savedDetail
  }

  async summarize(options: SummarizeOptions): Promise<MeetingDetail> {
    const { meetingId } = options
    const meeting = this.meetingRepo.get(meetingId)
    if (!meeting) {
      throw new Error(`Meeting not found: ${meetingId}`)
    }

    if (meeting.segments.length === 0 && !meeting.notesMarkdown.trim()) {
      throw new Error('请先完成语音转写或添加会议备注后再生成 AI 纪要。/ Transcript or notes required before summarizing.')
    }

    if (this.activeJobs.has(meetingId)) {
      throw new Error(`Pipeline task is already running for meeting ${meetingId}`)
    }

    const config = this.configStore.get()
    const aiApiKey = this.secretStore.get('aiApiKey')
    const needsAiKey =
      config.ai.presetId !== 'ollama' && !isLocalEndpointUrl(config.ai.baseUrl)
    if (needsAiKey && !aiApiKey) {
      throw new Error('未配置 AI API Key，请前往「设置 -> AI 总结与模板」填写。/ AI API key is not configured.')
    }

    const requestedTemplateId =
      options.templateId?.trim() || config.ai.defaultTemplateId || AUTO_SUMMARY_TEMPLATE_ID
    const allTemplates = this.templateService.list()
    if (allTemplates.length === 0) {
      throw new Error('No summary templates available')
    }

    const isAutoTemplate = requestedTemplateId.toLowerCase() === AUTO_SUMMARY_TEMPLATE_ID
    const defaultFallbackTemplate =
      this.templateService.get(DEFAULT_FALLBACK_TEMPLATE_ID) ?? allTemplates[0]
    let template: SummaryTemplate = isAutoTemplate
      ? defaultFallbackTemplate
      : (this.templateService.get(requestedTemplateId) ?? defaultFallbackTemplate)

    const controller = new AbortController()
    const jobId = randomUUID()
    this.lastProgressKeys.delete(meetingId)
    this.activeJobs.set(meetingId, { jobId, type: 'summarize', controller })
    this.db?.createPipelineJob({ id: jobId, meetingId, jobType: 'summarize', stage: 'summarizing' })

    const fallbackStatus: MeetingStatus = meeting.hasSummary
      ? 'completed'
      : meeting.hasTranscript
        ? 'transcribed'
        : 'recorded'

    try {
      this.assertMeetingStillExists(meetingId)
      const updatedRec = this.meetingRepo.updateState(meetingId, {
        status: 'summarizing',
        errorMessage: null
      })
      this.emitMeetingUpdated(updatedRec)

      const defaultSpeakers =
        config.locale === 'en-US'
          ? { mic: 'Me', system: 'Remote' }
          : { mic: '我', system: '对方' }

      const formattedTranscript =
        meeting.segments.length > 0
          ? formatTranscriptForLlm(meeting.segments, meeting.speakerAliases, defaultSpeakers)
          : '(无语音转写文本，请结合用户备注生成纪要)'

      const cleanMeetingTitle = getDisplayMeetingTitle(
        meeting.title,
        meeting.appName,
        config.locale
      )
      let currentSummaryPct = 6
      if (isAutoTemplate) {
        this.emitProgress(
          meetingId,
          jobId,
          'summarizing',
          currentSummaryPct,
          '正在根据会议标题与转写内容智能匹配纪要模板…'
        )
        template = await this.selectAutoSummaryTemplate(
          {
            title: cleanMeetingTitle,
            transcriptExcerpt: formattedTranscript.slice(0, 2200),
            notes: meeting.notesMarkdown
          },
          allTemplates,
          config,
          aiApiKey,
          controller.signal
        )
        currentSummaryPct = 14
        this.emitProgress(
          meetingId,
          jobId,
          'summarizing',
          currentSummaryPct,
          `已智能匹配「${getShortTemplateName(template.name)}」，正在 AI 润色总结…`,
          getShortTemplateName(template.name)
        )
      } else {
        currentSummaryPct = 10
        this.emitProgress(
          meetingId,
          jobId,
          'summarizing',
          currentSummaryPct,
          `正在使用「${getShortTemplateName(template.name)}」进行 AI 润色总结…`,
          getShortTemplateName(template.name)
        )
      }

      const corpusPreview = config.ai.enableCorpusGlossary
        ? this.corpusService.previewInjection()
        : { asrPrompt: '', aiGlossary: '', enabledCount: 0, aliasMap: {} }

      const systemPrompt = buildSummarySystemPrompt(
        template,
        corpusPreview.aiGlossary,
        config.ai.language
      )

      let finalSummary = ''
      const shortTplName = getShortTemplateName(template.name)

      if (formattedTranscript.length <= this.singlePassCharBudget) {
        // Single-pass streaming summarization with automatic truncation recovery
        const userPrompt = renderSummaryUserPrompt(template.userPromptTemplate, {
          title: cleanMeetingTitle,
          appName: meeting.appName,
          startedAt: meeting.startedAt,
          duration: formatDurationReadable(meeting.durationSec),
          notes: meeting.notesMarkdown,
          transcript: formattedTranscript,
          customPrompt: options.customPrompt
        })

        let lastProgressEmit = 0
        let receivedFirstToken = false
        const expectedChars = Math.max(900, Math.min(3600, Math.round(formattedTranscript.length * 0.35)))
        const waitTicker = setInterval(() => {
          if (receivedFirstToken || controller.signal.aborted) return
          if (currentSummaryPct < 32) {
            currentSummaryPct++
            this.emitProgress(
              meetingId,
              jobId,
              'summarizing',
              currentSummaryPct,
              `正在 AI 润色总结（${shortTplName}）…`,
              shortTplName
            )
          }
        }, 650)

        try {
          finalSummary = await this.streamSummaryWithAutoContinue({
            meetingId,
            jobId,
            templateId: template.id,
            shortTplName,
            config,
            aiApiKey,
            systemPrompt,
            userPrompt,
            signal: controller.signal,
            onProgressUpdate: (accumulated, continuationRound) => {
              receivedFirstToken = true
              const now = Date.now()
              if (now - lastProgressEmit >= 160 || continuationRound > 0) {
                lastProgressEmit = now
                const ratio = Math.min(1, accumulated.length / expectedChars)
                const estProgress =
                  continuationRound > 0
                    ? Math.min(95, Math.max(88, currentSummaryPct + 1))
                    : Math.min(93, Math.round(20 + ratio * 73))
                currentSummaryPct = Math.max(currentSummaryPct, estProgress)
                this.emitProgress(
                  meetingId,
                  jobId,
                  'summarizing',
                  currentSummaryPct,
                  continuationRound > 0
                    ? `正在续写剩余纪要内容（防截断 #${continuationRound}）…`
                    : `正在 AI 润色总结（${shortTplName}）…`,
                  shortTplName
                )
              }
            }
          })
        } finally {
          clearInterval(waitTicker)
        }
      } else {
        // 2-Stage Map-Reduce for long meetings (> 48,000 chars)
        const chunks = splitTranscriptForMapReduce(formattedTranscript, this.mapChunkCharSize)
        currentSummaryPct = Math.max(currentSummaryPct, 16)
        this.emitProgress(
          meetingId,
          jobId,
          'summarizing',
          currentSummaryPct,
          `检测到超长会议，正在分段提炼（共 ${chunks.length} 段）…`,
          `Map 0 / ${chunks.length}`
        )

        const mapSystemPrompt = [
          '你是一位严谨的会议分析师。你正在执行超长会议纪要的第一阶段（分段提炼）。',
          '请从当前转写片段中完整、客观地提取：核心议题、主要观点与诉求、关键数字与排期细节、已达成的共识与决策、风险阻塞项、以及带负责人的行动项。',
          '务必保留所有关键事实对应的 [MM:SS] 时间戳引用，切勿遗漏或编造事实。',
          corpusPreview.aiGlossary
            ? `## 领域术语表\n${corpusPreview.aiGlossary}`
            : ''
        ]
          .filter(Boolean)
          .join('\n\n')

        const mapMaxTokens = Math.min(8192, Math.max(4096, config.ai.maxTokens))
        let completedMaps = 0
        const partialSummaries = await runWithConcurrency(
          chunks,
          this.mapConcurrency,
          async (chunkText, idx, workerSignal) => {
            const partPrompt = `会议标题：${cleanMeetingTitle}\n当前片段：第 ${idx + 1} / ${chunks.length} 段\n\n请提炼本段的结构化会议要点（保留所有 [MM:SS] 时间戳）：\n\n${chunkText}`
            const extracted = await this.completeMapChunkWithAutoContinue({
              config,
              aiApiKey,
              systemPrompt: mapSystemPrompt,
              userPrompt: partPrompt,
              maxTokens: mapMaxTokens,
              signal: workerSignal
            })
            if (!workerSignal.aborted) {
              completedMaps++
              const pct = Math.max(
                currentSummaryPct,
                Math.round(16 + (completedMaps / chunks.length) * 48)
              )
              currentSummaryPct = pct
              this.emitProgress(
                meetingId,
                jobId,
                'summarizing',
                pct,
                `正在分段提炼超长会议（${completedMaps}/${chunks.length}）…`,
                `Map ${completedMaps} / ${chunks.length}`
              )
            }
            return `### 分段提炼 ${idx + 1} / ${chunks.length}\n${extracted.trim()}`
          },
          controller.signal
        )

        currentSummaryPct = Math.max(currentSummaryPct, 66)
        this.emitProgress(
          meetingId,
          jobId,
          'summarizing',
          currentSummaryPct,
          `正在汇总并 AI 润色最终纪要（${shortTplName}）…`,
          shortTplName
        )

        let combinedExtracts = partialSummaries.join('\n\n')
        // Hierarchical consolidation if ultra-long meeting extracts still exceed single-pass budget
        if (combinedExtracts.length > this.singlePassCharBudget) {
          const extractGroups = splitTranscriptForMapReduce(
            combinedExtracts,
            this.mapChunkCharSize
          )
          const consolidated = await runWithConcurrency(
            extractGroups,
            this.mapConcurrency,
            async (groupText, gIdx, workerSignal) => {
              const consolidatePrompt = `会议标题：${cleanMeetingTitle}\n请将以下第 ${gIdx + 1} / ${extractGroups.length} 组分段提炼要点进行去重合并，完整保留所有关键决议、数据、待办及 [MM:SS] 时间戳：\n\n${groupText}`
              return this.completeMapChunkWithAutoContinue({
                config,
                aiApiKey,
                systemPrompt: mapSystemPrompt,
                userPrompt: consolidatePrompt,
                maxTokens: mapMaxTokens,
                signal: workerSignal
              })
            },
            controller.signal
          )
          combinedExtracts = consolidated
            .map((c, idx) => `### 合并提炼 ${idx + 1} / ${consolidated.length}\n${c.trim()}`)
            .join('\n\n')
        }

        const reduceUserPrompt = renderSummaryUserPrompt(template.userPromptTemplate, {
          title: cleanMeetingTitle,
          appName: meeting.appName,
          startedAt: meeting.startedAt,
          duration: formatDurationReadable(meeting.durationSec),
          notes: meeting.notesMarkdown,
          transcript: combinedExtracts,
          customPrompt: options.customPrompt
        })

        let lastProgressEmit = 0
        finalSummary = await this.streamSummaryWithAutoContinue({
          meetingId,
          jobId,
          templateId: template.id,
          shortTplName,
          config,
          aiApiKey,
          systemPrompt,
          userPrompt: reduceUserPrompt,
          signal: controller.signal,
          onProgressUpdate: (accumulated, continuationRound) => {
            const now = Date.now()
            if (now - lastProgressEmit >= 160 || continuationRound > 0) {
              lastProgressEmit = now
              const estProgress =
                continuationRound > 0
                  ? Math.min(95, Math.max(90, currentSummaryPct + 1))
                  : Math.min(93, 68 + Math.floor(accumulated.length / 75))
              currentSummaryPct = Math.max(currentSummaryPct, estProgress)
              this.emitProgress(
                meetingId,
                jobId,
                'summarizing',
                currentSummaryPct,
                continuationRound > 0
                  ? `正在续写剩余最终纪要（防截断 #${continuationRound}）…`
                  : `正在 AI 润色汇总最终纪要（${shortTplName}）…`,
                shortTplName
              )
            }
          }
        })
      }

      const trimmedSummary = finalSummary.trim()
      this.assertMeetingStillExists(meetingId)
      let savedDetail = this.meetingRepo.saveSummary(meetingId, trimmedSummary, {
        templateId: template.id,
        status: 'completed'
      })

      // Auto-generate concise meeting topic: store clean topic in DB and synchronize timestamped/tagged files on disk
      if (config.ai.autoRenameTitle !== false && trimmedSummary.length > 0 && !controller.signal.aborted) {
        try {
          this.emitProgress(meetingId, jobId, 'summarizing', 97, '正在根据纪要自动更新会议主题与录音文件名…')
          const topic = await this.generateMeetingTopic(
            trimmedSummary,
            config,
            aiApiKey,
            controller.signal
          )
          const cleanTopic = stripTitlePrefixes(topic)
          if (cleanTopic && this.meetingRepo.getRecord(meetingId)) {
            savedDetail = this.meetingRepo.renameMeetingWithFiles(meetingId, cleanTopic)
          }
        } catch {
          // Never fail or discard the generated summary if topic auto-naming fails
        }
      }

      this.safeUpdatePipelineJob(jobId, {
        status: 'completed',
        stage: 'done',
        progress: 100,
        finishedAt: new Date().toISOString()
      })

      this.emitSummaryStream({
        meetingId,
        templateId: template.id,
        delta: '',
        accumulated: trimmedSummary,
        done: true
      })
      this.emitMeetingUpdated(savedDetail)
      this.emitProgress(meetingId, jobId, 'done', 100, 'AI 会议纪要生成完成。')
      return savedDetail
    } catch (error) {
      const canceled = controller.signal.aborted || isAbortError(error)
      const errMsg = canceled
        ? 'AI 总结任务已取消'
        : error instanceof Error
          ? error.message
          : String(error)

      const nextStatus: MeetingStatus = canceled ? fallbackStatus : 'error'
      this.safeUpdatePipelineJob(jobId, {
        status: canceled ? 'canceled' : 'failed',
        stage: 'error',
        errorMessage: errMsg,
        finishedAt: new Date().toISOString()
      })
      if (this.meetingRepo.getRecord(meetingId)) {
        const updated = this.meetingRepo.updateState(meetingId, {
          status: nextStatus,
          errorMessage: canceled ? null : errMsg
        })
        this.emitSummaryStream({
          meetingId,
          templateId: template.id,
          delta: '',
          accumulated: '',
          done: true,
          error: errMsg
        })
        this.emitMeetingUpdated(updated)
        this.emitProgress(meetingId, jobId, 'error', 0, errMsg, undefined, errMsg)
      }
      throw error
    } finally {
      this.activeJobs.delete(meetingId)
      this.lastProgressKeys.delete(meetingId)
    }
  }

  private async streamSummaryWithAutoContinue(params: {
    meetingId: string
    jobId: string
    templateId: string
    shortTplName: string
    config: ReturnType<ConfigStore['get']>
    aiApiKey: string | null
    systemPrompt: string
    userPrompt: string
    signal: AbortSignal
    onProgressUpdate: (accumulated: string, continuationRound: number) => void
  }): Promise<string> {
    const {
      meetingId,
      templateId,
      config,
      aiApiKey,
      systemPrompt,
      userPrompt,
      signal,
      onProgressUpdate
    } = params

    // For Gemini 2.5/3.x thinking models, `maxOutputTokens` includes internal thoughts;
    // ensure a generous minimum floor for full summaries so output is never prematurely cut off.
    const effectiveMaxTokens =
      config.ai.provider === 'gemini'
        ? Math.max(16384, config.ai.maxTokens)
        : Math.max(4096, config.ai.maxTokens)

    const initialResult = await this.aiClient.streamChatWithResult(
      {
        provider: config.ai.provider,
        baseUrl: config.ai.baseUrl,
        model: config.ai.model,
        apiKey: aiApiKey,
        systemPrompt,
        userPrompt,
        maxTokens: effectiveMaxTokens,
        customHeaders: config.ai.customHeaders,
        signal
      },
      {
        onDelta: (delta, accumulated) => {
          this.emitSummaryStream({
            meetingId,
            templateId,
            delta,
            accumulated,
            done: false
          })
          onProgressUpdate(accumulated, 0)
        }
      }
    )

    let totalSummary = initialResult.text
    let needsContinue = initialResult.truncated

    for (
      let round = 1;
      needsContinue &&
      round <= MAX_SUMMARY_CONTINUATION_ROUNDS &&
      totalSummary.trim().length > 0 &&
      !signal.aborted;
      round++
    ) {
      onProgressUpdate(totalSummary, round)

      const baseBeforeRound = totalSummary
      let seamResolved = false
      let seamBuffer = ''
      let liveMerged = baseBeforeRound

      const messages: AiChatMessage[] = [
        { role: 'user', content: userPrompt },
        { role: 'assistant', content: baseBeforeRound },
        { role: 'user', content: CONTINUATION_USER_PROMPT }
      ]

      const contResult = await this.aiClient.streamChatWithResult(
        {
          provider: config.ai.provider,
          baseUrl: config.ai.baseUrl,
          model: config.ai.model,
          apiKey: aiApiKey,
          systemPrompt,
          userPrompt: CONTINUATION_USER_PROMPT,
          messages,
          maxTokens: effectiveMaxTokens,
          customHeaders: config.ai.customHeaders,
          signal
        },
        {
          onDelta: (delta) => {
            if (!seamResolved) {
              seamBuffer += delta
              if (seamBuffer.length < 48 && !seamBuffer.includes('\n')) {
                return
              }
              seamResolved = true
              const merged = mergeContinuationText(baseBeforeRound, seamBuffer)
              const netDelta = merged.slice(liveMerged.length)
              liveMerged = merged
              if (netDelta) {
                this.emitSummaryStream({
                  meetingId,
                  templateId,
                  delta: netDelta,
                  accumulated: liveMerged,
                  done: false
                })
                onProgressUpdate(liveMerged, round)
              }
              return
            }

            liveMerged += delta
            this.emitSummaryStream({
              meetingId,
              templateId,
              delta,
              accumulated: liveMerged,
              done: false
            })
            onProgressUpdate(liveMerged, round)
          }
        }
      )

      if (!contResult.text.trim()) {
        break
      }

      const finalMerged = mergeContinuationText(baseBeforeRound, contResult.text)
      if (finalMerged.length <= baseBeforeRound.length) {
        break
      }

      if (finalMerged !== liveMerged) {
        const tailDelta = finalMerged.startsWith(liveMerged)
          ? finalMerged.slice(liveMerged.length)
          : ''
        this.emitSummaryStream({
          meetingId,
          templateId,
          delta: tailDelta,
          accumulated: finalMerged,
          done: false
        })
      }

      totalSummary = finalMerged
      needsContinue = contResult.truncated
    }

    return totalSummary
  }

  private async completeMapChunkWithAutoContinue(params: {
    config: ReturnType<ConfigStore['get']>
    aiApiKey: string | null
    systemPrompt: string
    userPrompt: string
    maxTokens: number
    signal: AbortSignal
  }): Promise<string> {
    const { config, aiApiKey, systemPrompt, userPrompt, maxTokens, signal } = params
    const effectiveMaxTokens =
      config.ai.provider === 'gemini' ? Math.max(8192, maxTokens) : maxTokens

    const initial = await this.aiClient.completeChatWithResult({
      provider: config.ai.provider,
      baseUrl: config.ai.baseUrl,
      model: config.ai.model,
      apiKey: aiApiKey,
      systemPrompt,
      userPrompt,
      maxTokens: effectiveMaxTokens,
      customHeaders: config.ai.customHeaders,
      signal
    })

    let combined = initial.text
    let truncated = initial.truncated

    for (
      let round = 1;
      truncated && round <= MAX_MAP_CONTINUATION_ROUNDS && combined.trim().length > 0 && !signal.aborted;
      round++
    ) {
      const next = await this.aiClient.completeChatWithResult({
        provider: config.ai.provider,
        baseUrl: config.ai.baseUrl,
        model: config.ai.model,
        apiKey: aiApiKey,
        systemPrompt,
        userPrompt: CONTINUATION_USER_PROMPT,
        messages: [
          { role: 'user', content: userPrompt },
          { role: 'assistant', content: combined },
          { role: 'user', content: CONTINUATION_USER_PROMPT }
        ],
        maxTokens: effectiveMaxTokens,
        customHeaders: config.ai.customHeaders,
        signal
      })

      if (!next.text.trim()) break
      const merged = mergeContinuationText(combined, next.text)
      if (merged.length <= combined.length) break
      combined = merged
      truncated = next.truncated
    }

    return combined
  }

  private async selectAutoSummaryTemplate(
    input: { title: string; transcriptExcerpt: string; notes: string },
    templates: SummaryTemplate[],
    config: ReturnType<ConfigStore['get']>,
    aiApiKey: string | null,
    signal?: AbortSignal
  ): Promise<SummaryTemplate> {
    const fallback =
      templates.find((t) => t.id === DEFAULT_FALLBACK_TEMPLATE_ID) ?? templates[0]
    if (templates.length <= 1) {
      return fallback
    }

    const templateCatalog = templates
      .map((tpl) => `- ${tpl.id}: ${tpl.name} — ${tpl.description.slice(0, 120)}`)
      .join('\n')

    const systemPrompt = [
      '你是会议纪要模板路由助手。请根据会议标题、备注与转写内容片段，从候选模板列表中挑选最合适的一个模板 ID。',
      `核心原则：默认优先选择 "${fallback.id}"（通用会议纪要）。仅当会议内容非常明确属于商务客户报价/合同洽谈、B2B 销售商机跟进、产品/技术需求方案评审，或明确契合某个用户自定义模板时，才选择对应的专属模板；日常讨论、普通会议、闲聊、个人备忘或不确定的情况，一律返回 "${fallback.id}"。`,
      '严格要求：只输出一个候选模板的 id 本身（例如 general-meeting），不要输出解释、标点或 Markdown。'
    ].join('\n')

    const userPrompt = [
      '候选模板列表：',
      templateCatalog,
      '',
      `会议标题：${input.title}`,
      input.notes.trim() ? `补充备注：${input.notes.trim().slice(0, 400)}` : '',
      '转写内容节选：',
      input.transcriptExcerpt || '(无)'
    ]
      .filter(Boolean)
      .join('\n')

    try {
      const raw = await this.aiClient.completeChat({
        provider: config.ai.provider,
        baseUrl: config.ai.baseUrl,
        model: config.ai.model,
        apiKey: aiApiKey,
        systemPrompt,
        userPrompt,
        maxTokens: config.ai.provider === 'gemini' ? 512 : 48,
        customHeaders: config.ai.customHeaders,
        timeoutMs: 12_000,
        maxRetries: 0,
        signal
      })
      const parsed = parseSelectedTemplateId(raw, templates)
      if (parsed) {
        return parsed
      }
    } catch {
      // Fall back to deterministic heuristic matching when offline/timeout/error
    }

    return selectTemplateByHeuristic(input, templates)
  }

  private async generateMeetingTopic(
    summaryMarkdown: string,
    config: ReturnType<ConfigStore['get']>,
    aiApiKey: string | null,
    signal?: AbortSignal
  ): Promise<string> {
    const excerpt = summaryMarkdown.slice(0, 2400)
    const isEnglishTarget = config.ai.language.trim().toLowerCase().startsWith('en')
    const systemPrompt = isEnglishTarget
      ? 'Extract one concise meeting topic title (3-8 words) from the meeting summary. Return ONLY the plain topic phrase — no date, no time, no quotes, no markdown, no punctuation.'
      : '你是会议主题提炼专家。请根据会议纪要提炼一个简短、精准的会议核心主题。严格要求：只输出主题文本本身，不要包含日期、时间、书名号、引号、序号、Markdown 符号或句末标点，中文控制在 6-18 字，英文控制在 3-8 词。'

    try {
      const raw = await this.aiClient.completeChat({
        provider: config.ai.provider,
        baseUrl: config.ai.baseUrl,
        model: config.ai.model,
        apiKey: aiApiKey,
        systemPrompt,
        userPrompt: `请为以下会议纪要提炼会议主题：\n\n${excerpt}`,
        maxTokens: config.ai.provider === 'gemini' ? 512 : 64,
        customHeaders: config.ai.customHeaders,
        timeoutMs: 15_000,
        maxRetries: 1,
        signal
      })
      const cleaned = sanitizeGeneratedTopic(raw)
      if (cleaned) {
        return cleaned
      }
    } catch {
      // Fall back to deterministic extraction from the summary Markdown
    }

    return extractFallbackTopicFromSummary(summaryMarkdown)
  }

  private assertMeetingStillExists(meetingId: string): void {
    if (!this.meetingRepo.getRecord(meetingId)) {
      throw new DOMException('Meeting was deleted during pipeline execution', 'AbortError')
    }
  }

  private safeUpdatePipelineJob(
    jobId: string,
    patch: {
      status?: 'running' | 'completed' | 'failed' | 'canceled'
      stage?: PipelineStage
      progress?: number
      errorMessage?: string | null
      finishedAt?: string | null
    }
  ): void {
    try {
      this.db?.updatePipelineJob(jobId, patch)
    } catch {
      // Ignore if meeting/job row was cascade-deleted mid-pipeline
    }
  }

  private emitProgress(
    meetingId: string,
    jobId: string,
    stage: PipelineStage,
    progress: number,
    message: string,
    detail?: string,
    error?: string,
    extra?: { indeterminate?: boolean; upstreamStage?: string }
  ): void {
    const active = this.activeJobs.get(meetingId)
    if (stage !== 'done' && stage !== 'error') {
      if (!active || active.jobId !== jobId || active.controller.signal.aborted) {
        return
      }
    }
    const safeProgress = Math.min(100, Math.max(0, Math.round(progress)))
    const indeterminate = extra?.indeterminate
    const upstreamStage = extra?.upstreamStage
    if (stage !== 'done' && stage !== 'error') {
      const dedupKey = `${jobId}|${stage}|${safeProgress}|${indeterminate ? '1' : '0'}|${upstreamStage ?? ''}|${message}|${detail ?? ''}|${error ?? ''}`
      if (this.lastProgressKeys.get(meetingId) === dedupKey) {
        return
      }
      this.lastProgressKeys.set(meetingId, dedupKey)
      this.safeUpdatePipelineJob(jobId, { stage, progress: safeProgress })
    } else {
      this.lastProgressKeys.delete(meetingId)
    }
    const event: PipelineProgressEvent = {
      jobId,
      meetingId,
      stage,
      progress: safeProgress,
      message,
      detail,
      error,
      ...(indeterminate !== undefined ? { indeterminate } : {}),
      ...(upstreamStage !== undefined ? { upstreamStage } : {})
    }
    this.emit('progress', event)
  }

  private emitSummaryStream(chunk: SummaryStreamChunk): void {
    if (!chunk.done) {
      const active = this.activeJobs.get(chunk.meetingId)
      if (!active || active.controller.signal.aborted) {
        return
      }
    }
    this.emit('summary-stream', chunk)
  }

  private emitMeetingUpdated(meeting: MeetingRecord): void {
    this.emit('meeting-updated', meeting)
  }
}
