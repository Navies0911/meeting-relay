import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import type {
  AsrCapabilities,
  AsrProtocolType,
  AudioTrackType,
  ConnectionTestResult,
  LocaleCode,
  ModelListResult,
  ModelOption
} from '@shared/types'
import {
  compressWavChunkToMp3,
  decodeAudioFileToWavBuffer,
  type AudioDecodeFallback
} from './audio-decoder'
import type { RawAsrSegment } from './transcript-postprocess'
import {
  type AudioChunk,
  chunkWavBuffer,
  encodeWavPcm16,
  resplitAudioChunk
} from './wav-chunker'

export type FetchLike = typeof fetch

export interface EndpointCapabilities {
  resolvedProtocol?: 'openai' | 'gemini'
  supportsAsyncMeetings?: boolean
  supportsVerboseJson?: boolean
  supportsResponseFormatParam?: boolean
  supportsDiarizeParam?: boolean
  supportsPromptParam?: boolean
  supportsTemperatureParam?: boolean
  maxSyncChunkSec?: number
}

export type AsrStatusPhase = 'retrying' | 'downgrading' | 'resplitting' | 'waiting'

export interface AsrStatusUpdate {
  phase: AsrStatusPhase
  message: string
  statusCode?: number
  attempt?: number
  maxAttempts?: number
  requestId?: string
}

export class AsrHttpError extends Error {
  readonly statusCode: number
  readonly detail: string
  readonly isPayloadOrDurationLimit: boolean
  readonly requestId?: string

  constructor(
    statusCode: number,
    detail: string,
    message: string,
    isPayloadOrDurationLimit = false,
    requestId?: string
  ) {
    super(message)
    this.name = 'AsrHttpError'
    this.statusCode = statusCode
    this.detail = detail
    this.isPayloadOrDurationLimit = isPayloadOrDurationLimit
    this.requestId = requestId
  }
}

export function isAsrPayloadOrDurationLimitError(error: unknown): boolean {
  return error instanceof AsrHttpError && error.isPayloadOrDurationLimit
}

export interface AsrRequestConfig {
  protocol?: AsrProtocolType
  baseUrl: string
  model: string
  apiKey?: string | null
  language?: string
  prompt?: string
  /** Up to 1,000 domain terms for models supporting custom vocabulary biasing (e.g. gemini-transcribe-1). */
  customVocabulary?: string[]
  customHeaders?: Record<string, string>
  requestVerboseJson?: boolean
  /** Request speaker diarization when supported by the model (e.g. gemini-transcribe-1, explicit async meetings). */
  enableDiarization?: boolean
  locale?: LocaleCode
  timeoutMs?: number
  maxRetries?: number
  signal?: AbortSignal
  /** Invoked immediately on HTTP 429 so adaptive concurrency pools can throttle cleanly. */
  onRateLimit?: (retryAfterMs: number) => void
  /** Optional shared cooldown waiter (e.g. from adaptive concurrency pool) to serialize retries after HTTP 429. */
  waitForCooldown?: (signal: AbortSignal) => Promise<void>
  /** Invoked on retryable HTTP errors, timeout retries, 400/422 param downgrades, or 413 resplits. */
  onStatus?: (info: AsrStatusUpdate) => void
  /** Optional source file path for non-WAV 413 decode+resplit recovery. */
  sourceFilePath?: string
  /** Optional renderer Web Audio fallback decoder for non-WAV 413 recovery when ffmpeg is missing. */
  decodeFallback?: AudioDecodeFallback
}

export interface AsyncMeetingProgress {
  jobId: string
  status: string
  stage?: string
  /** Normalized progress in 0..1 when reported by upstream. */
  progress?: number
  message?: string
}

export interface AsyncMeetingTranscribeRequest extends AsrRequestConfig {
  fileBuffer: Buffer
  fileName: string
  mimeType: string
  track: AudioTrackType
  /** Optional context string (defaults to `prompt` when omitted). */
  context?: string
  /** Initial polling delay in ms (default 10000). */
  pollInitialDelayMs?: number
  /** Max polling delay in ms (default 15000). */
  pollMaxDelayMs?: number
  /** Max total async wait time in ms (default 60 minutes). */
  maxTotalWaitMs?: number
  /** Max stall time without status/stage/progress change in ms (default 15 minutes; 30 minutes during preprocessing). */
  maxStallWaitMs?: number
  /**
   * When true (e.g. `asyncMode === 'auto'`), submit-stage 413/400/422/5xx/network failures
   * return `{ supported: false, transientFallback: true }` so callers can transparently fall back
   * to local VAD-chunked sync without poisoning `capabilityCache.supportsAsyncMeetings`.
   */
  allowSyncFallback?: boolean
  onProgress?: (info: AsyncMeetingProgress) => void
}

export type AsyncMeetingTranscribeResult =
  | { supported: true; jobId: string; segments: RawAsrSegment[] }
  | { supported: false; statusCode: number; reason: string; transientFallback?: boolean }

export interface AsrClientOptions {
  fetchImpl?: FetchLike
  /** Override base retry delay in ms (useful for fast deterministic unit tests). */
  baseRetryDelayMs?: number
  /** Override 429 retry base delay in ms (default 2000 in prod, or `baseRetryDelayMs` when explicitly supplied). */
  rateLimitBaseDelayMs?: number
}

export interface AsrTestClientOptions {
  protocol?: AsrProtocolType
  baseUrl: string
  model: string
  apiKey?: string | null
  customHeaders?: Record<string, string>
  timeoutMs?: number
  signal?: AbortSignal
}

export interface AsrModelListClientOptions {
  protocol?: AsrProtocolType
  baseUrl: string
  apiKey?: string | null
  customHeaders?: Record<string, string>
  timeoutMs?: number
  signal?: AbortSignal
}

interface HttpTextResponse {
  ok: boolean
  status: number
  headers: Headers
  bodyText: string
}

interface WhisperVerboseSegment {
  start?: number | string
  end?: number | string
  start_sec?: number | string
  end_sec?: number | string
  startSec?: number | string
  endSec?: number | string
  start_time?: number | string
  end_time?: number | string
  text?: string
  speaker?: unknown
  speaker_id?: unknown
  speaker_label?: unknown
  speaker_tag?: unknown
  avg_logprob?: number
  no_speech_prob?: number
}

interface WhisperWordItem {
  word?: string
  text?: string
  start?: number | string
  end?: number | string
  speaker?: unknown
  speaker_id?: unknown
  speaker_label?: unknown
  speaker_tag?: unknown
}

interface WhisperResponseJson {
  text?: string
  markdown?: string
  segments?: WhisperVerboseSegment[]
  words?: WhisperWordItem[]
}

interface WordAnnotation {
  startSec: number
  endSec: number
  text: string
  speaker?: string
}

interface OpenAiFormParams {
  format: 'verbose_json' | 'json' | 'none'
  includeDiarize: boolean
  includePrompt: boolean
  includeTemperature: boolean
}

const RETRYABLE_HTTP_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504])
const DEFAULT_BASE_RETRY_DELAY_MS = 800
const DEFAULT_TIMEOUT_MS = 120_000
const DEFAULT_ASYNC_SUBMIT_TIMEOUT_MS = 120_000
const DEFAULT_ASYNC_SUBMIT_MAX_RETRIES = 2
const DEFAULT_TEST_TIMEOUT_MS = 60_000
const DEFAULT_MODELS_TIMEOUT_MS = 20_000
const DEFAULT_POLL_TIMEOUT_MS = 30_000
const DEFAULT_MAX_RETRIES = 3
const MAX_TIMEOUT_RETRIES = 2
const MAX_TRANSIENT_429_RETRIES = 8
const TRANSIENT_429_BACKOFF_SCHEDULE_MS = [3_000, 5_000, 8_000, 12_000, 15_000, 15_000, 15_000, 15_000]
const MAX_RETRY_AFTER_MS = 60_000
export const DEFAULT_ASYNC_POLL_INITIAL_MS = 10_000
export const DEFAULT_ASYNC_POLL_MAX_MS = 15_000
export const DEFAULT_ASYNC_MAX_TOTAL_WAIT_MS = 60 * 60_000
export const DEFAULT_ASYNC_MAX_STALL_WAIT_MS = 15 * 60_000
export const DEFAULT_ASYNC_MAX_PREPROCESSING_STALL_WAIT_MS = 30 * 60_000
const MAX_CONSECUTIVE_ASYNC_POLL_ERRORS = 8
const MAX_RESPLIT_DEPTH = 3

const TERMINAL_ASYNC_SUCCESS_STATUSES = new Set(['completed', 'success', 'succeeded', 'done'])
const TERMINAL_ASYNC_FAILURE_STATUSES = new Set(['failed', 'error', 'canceled', 'cancelled'])

/**
 * Computes an adaptive per-chunk timeout (120s..180s) for OpenAI sync `/v1/audio/transcriptions`
 * so Single-GPU cold swaps (20-35s) and slow V100 chunks complete reliably without premature aborts.
 */
export function computeAdaptiveSyncTimeoutMs(durationSec: number): number {
  const safeDur = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 60
  return Math.max(120_000, Math.min(180_000, Math.round(Math.max(60, safeDur) * 1_500)))
}

function isWhisperCppInferenceUrl(baseUrl: string): boolean {
  return baseUrl.trim().replace(/\/+$/, '').toLowerCase().endsWith('/inference')
}

/**
 * Normalizes an OpenAI-compatible ASR Base URL into its API base (e.g. `https://api.io-ai.tech/v1`).
 * Seamlessly accepts bare hosts (`https://api.io-ai.tech`), `/v1`, `/v1/audio/transcriptions`,
 * `/v1/meetings/transcribe`, `/v1/chat/completions`, or `/v1/models`.
 */
export function resolveOpenAiApiBase(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '')
  if (!trimmed) {
    throw new Error('ASR Base URL is required')
  }
  const stripped = trimmed
    .replace(/\/audio\/transcriptions$/i, '')
    .replace(/\/meetings\/transcribe$/i, '')
    .replace(/\/meetings$/i, '')
    .replace(/\/chat\/completions$/i, '')
    .replace(/\/models$/i, '')
    .replace(/\/inference$/i, '')
    .replace(/\/+$/, '')

  try {
    const parsed = new URL(stripped)
    if (!parsed.pathname || parsed.pathname === '/') {
      return `${stripped}/v1`
    }
  } catch {
    // Non-standard URL string; preserve stripped form as-is
  }
  return stripped
}

/**
 * Resolves the OpenAI-compatible transcription endpoint.
 * Preserves whisper.cpp `/inference`; otherwise normalizes bare host / `/v1` / endpoint paths
 * into `<apiBase>/audio/transcriptions`.
 */
export function resolveAsrEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '')
  if (!trimmed) {
    throw new Error('ASR Base URL is required')
  }
  if (trimmed.toLowerCase().endsWith('/inference')) {
    return trimmed
  }
  return `${resolveOpenAiApiBase(trimmed)}/audio/transcriptions`
}

export function resolveAsyncMeetingsTranscribeEndpoint(baseUrl: string): string {
  return `${resolveOpenAiApiBase(baseUrl)}/meetings/transcribe`
}

export function resolveAsyncMeetingStatusEndpoint(baseUrl: string, jobId: string): string {
  return `${resolveOpenAiApiBase(baseUrl)}/meetings/${encodeURIComponent(jobId)}?include_text=true`
}

export function resolveAsyncMeetingsListEndpoint(baseUrl: string): string {
  return `${resolveOpenAiApiBase(baseUrl)}/meetings`
}

export function resolveOpenAiModelsEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '')
  if (!trimmed) {
    throw new Error('Base URL is required')
  }
  return `${resolveOpenAiApiBase(trimmed)}/models`
}

export function resolveGeminiApiBase(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '')
  if (!trimmed) {
    throw new Error('Gemini Base URL is required')
  }
  const stripped = trimmed
    .replace(/\/openai$/i, '')
    .replace(/\/audio\/transcriptions$/i, '')
    .replace(/\/meetings\/transcribe$/i, '')
    .replace(/\/meetings$/i, '')
    .replace(/\/interactions$/i, '')
    .replace(/\/models$/i, '')
    .replace(/\/models\/[^/]+:(?:streamGenerateContent|generateContent)$/i, '')
  if (/\/v1(?:alpha|beta)?$/i.test(stripped)) {
    return stripped
  }
  return `${stripped}/v1beta`
}

export function resolveGeminiInteractionsEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '')
  if (!trimmed) {
    throw new Error('Gemini Base URL is required')
  }
  if (trimmed.toLowerCase().endsWith('/interactions')) {
    return trimmed
  }
  return `${resolveGeminiApiBase(trimmed)}/interactions`
}

export function resolveGeminiGenerateContentEndpoint(baseUrl: string, model: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '')
  if (!trimmed) {
    throw new Error('Gemini Base URL is required')
  }
  if (/:generateContent$/i.test(trimmed)) {
    return trimmed
  }
  const cleanModel = normalizeGeminiModelId(model)
  if (!cleanModel) {
    throw new Error('Gemini model name is required')
  }
  return `${resolveGeminiApiBase(trimmed)}/models/${encodeURIComponent(cleanModel)}:generateContent`
}

export function resolveGeminiModelsEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '')
  if (!trimmed) {
    throw new Error('Gemini Base URL is required')
  }
  if (trimmed.toLowerCase().endsWith('/models')) {
    return trimmed
  }
  return `${resolveGeminiApiBase(trimmed)}/models`
}

export function normalizeGeminiModelId(model: string): string {
  return model.trim().replace(/^models\//i, '')
}

export function isGeminiTranscribeModel(model: string): boolean {
  return normalizeGeminiModelId(model).toLowerCase().includes('transcribe')
}

export function isGeminiModelName(model?: string): boolean {
  if (!model) return false
  return normalizeGeminiModelId(model).toLowerCase().startsWith('gemini-')
}

/**
 * Infers concrete ASR protocol (`'openai'` or `'gemini'`) from `protocol`, `baseUrl`, and `model`.
 */
export function inferAsrProtocol(
  protocol: AsrProtocolType | undefined,
  baseUrl: string,
  model?: string
): 'openai' | 'gemini' {
  if (protocol === 'openai' || protocol === 'gemini') {
    return protocol
  }
  const lowerUrl = baseUrl.trim().toLowerCase()
  if (
    lowerUrl.includes('generativelanguage.googleapis.com') ||
    lowerUrl.includes(':generatecontent') ||
    lowerUrl.includes(':streamgeneratecontent') ||
    /\/interactions(?:\/|$|\?)/.test(lowerUrl)
  ) {
    return 'gemini'
  }
  if (isGeminiModelName(model)) {
    return 'gemini'
  }
  return 'openai'
}

export function mapLanguageToBcp47(language?: string): string | null {
  const raw = language?.trim()
  if (!raw || raw.toLowerCase() === 'auto') {
    return null
  }
  const lower = raw.toLowerCase()
  switch (lower) {
    case 'zh':
    case 'zh-cn':
    case 'zh-hans':
      return 'zh-CN'
    case 'zh-tw':
    case 'zh-hant':
      return 'zh-TW'
    case 'en':
    case 'en-us':
      return 'en-US'
    case 'en-gb':
      return 'en-GB'
    case 'ja':
    case 'ja-jp':
      return 'ja-JP'
    case 'ko':
    case 'ko-kr':
      return 'ko-KR'
    default:
      return raw
  }
}

export function isLocalEndpointUrl(url: string): boolean {
  try {
    const parsed = new URL(url.trim())
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '0.0.0.0'
  } catch {
    return false
  }
}

/**
 * Returns true for loopback, mDNS `.local`, and RFC1918 private LAN endpoints
 * (`localhost`, `127.x.x.x`, `::1`, `0.0.0.0`, `*.local`, `10.x.x.x`, `192.168.x.x`, `172.16.x.x`–`172.31.x.x`).
 */
export function isPrivateOrLanEndpointUrl(url: string): boolean {
  try {
    const parsed = new URL(url.trim())
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
    if (!host) return false
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host === '0.0.0.0' ||
      host.endsWith('.local') ||
      host.endsWith('.localhost')
    ) {
      return true
    }
    const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
    if (ipv4Match) {
      const a = Number(ipv4Match[1])
      const b = Number(ipv4Match[2])
      const c = Number(ipv4Match[3])
      const d = Number(ipv4Match[4])
      if (a <= 255 && b <= 255 && c <= 255 && d <= 255) {
        if (a === 127) return true
        if (a === 10) return true
        if (a === 192 && b === 168) return true
        if (a === 172 && b >= 16 && b <= 31) return true
      }
    }
    return false
  } catch {
    return false
  }
}

function extractRequestId(headers: Headers | null | undefined): string | undefined {
  if (!headers) return undefined
  const raw = headers.get('x-oneapi-request-id') ?? headers.get('x-request-id')
  const trimmed = raw?.trim()
  return trimmed || undefined
}

function formatSafeEndpointForLog(endpoint: string): string {
  try {
    const parsed = new URL(endpoint)
    return `${parsed.origin}${parsed.pathname}`
  } catch {
    const withoutQuery = endpoint.split(/[?#]/)[0] ?? endpoint
    return withoutQuery.replace(/\/\/[^/@]+@/, '//')
  }
}

export function extractNetworkErrorCauseDetail(error: unknown): string {
  let code = ''
  let causeMsg = ''
  let topMsg = ''
  const seen = new Set<unknown>()
  let cur: unknown = error

  for (let depth = 0; depth < 5 && cur !== undefined && cur !== null; depth++) {
    if (seen.has(cur)) break
    seen.add(cur)

    if (typeof cur === 'object') {
      const rec = cur as {
        code?: unknown
        message?: unknown
        cause?: unknown
        errors?: unknown[]
      }
      if (!code && typeof rec.code === 'string' && rec.code.trim()) {
        code = rec.code.trim()
      }
      if (typeof rec.message === 'string' && rec.message.trim()) {
        const msg = rec.message.trim()
        if (depth === 0) {
          topMsg = msg
        } else if (msg.toLowerCase() !== 'fetch failed') {
          causeMsg = msg
        }
      }
      if (!code && Array.isArray(rec.errors)) {
        for (const sub of rec.errors) {
          if (sub && typeof sub === 'object') {
            const subRec = sub as { code?: unknown; message?: unknown }
            if (!code && typeof subRec.code === 'string' && subRec.code.trim()) {
              code = subRec.code.trim()
            }
            if (!causeMsg && typeof subRec.message === 'string' && subRec.message.trim()) {
              causeMsg = subRec.message.trim()
            }
            if (code && causeMsg) break
          }
        }
      }
      if (rec.cause !== undefined && rec.cause !== null) {
        cur = rec.cause
        continue
      }
      if (Array.isArray(rec.errors) && rec.errors.length > 0) {
        cur = rec.errors[0]
        continue
      }
      break
    }

    if (typeof cur === 'string' && cur.trim()) {
      if (depth === 0) {
        topMsg = cur.trim()
      } else {
        causeMsg = cur.trim()
      }
    }
    break
  }

  const effectiveMsg =
    causeMsg || (topMsg && topMsg.toLowerCase() !== 'fetch failed' ? topMsg : '')

  if (code && effectiveMsg) {
    if (effectiveMsg.toLowerCase().includes(code.toLowerCase())) {
      return effectiveMsg
    }
    return `${code}: ${effectiveMsg}`
  }
  if (code) {
    return code
  }
  if (effectiveMsg) {
    return effectiveMsg
  }
  return topMsg || String(error || 'Unknown network error')
}

export function formatAsrNetworkError(error: unknown, endpoint: string): string {
  const safeEndpoint = formatSafeEndpointForLog(endpoint)
  const detail = extractNetworkErrorCauseDetail(error)
  return `网络请求失败：无法连接到 ${safeEndpoint} (${detail}) / Network error: ${detail}`
}

function createAsrNetworkError(error: unknown, endpoint: string): Error {
  return new Error(formatAsrNetworkError(error, endpoint), { cause: error })
}

export function isTimeoutError(error: unknown): boolean {
  if (!error) return false
  if (error instanceof DOMException && error.name === 'TimeoutError') return true
  if (error instanceof Error && error.name === 'TimeoutError') return true
  if (error instanceof Error && error.message.toLowerCase().includes('timed out')) return true
  return false
}

export function isAbortError(error: unknown): boolean {
  if (!error) return false
  if (error instanceof DOMException && error.name === 'AbortError') return true
  if (error instanceof Error && error.name === 'AbortError') return true
  return false
}

function buildCapabilityKey(baseUrl: string, model: string): string {
  let normalizedBase = baseUrl.trim().replace(/\/+$/, '').toLowerCase()
  if (normalizedBase) {
    try {
      normalizedBase = resolveOpenAiApiBase(baseUrl).toLowerCase()
    } catch {
      // Keep trimmed lowercase fallback
    }
  }
  return `${normalizedBase}|${model.trim().toLowerCase()}`
}

function parseRetryAfterMs(headerValue: string | null): number | null {
  if (!headerValue) return null
  const trimmed = headerValue.trim()
  const numericSec = Number(trimmed)
  if (Number.isFinite(numericSec) && numericSec >= 0) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.round(numericSec * 1000))
  }
  const dateMs = Date.parse(trimmed)
  if (!Number.isNaN(dateMs)) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, dateMs - Date.now()))
  }
  return null
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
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

function createCombinedSignal(
  externalSignal: AbortSignal | undefined,
  timeoutMs: number
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController()
  const timer = setTimeout(() => {
    controller.abort(new DOMException(`Request timed out after ${timeoutMs}ms`, 'TimeoutError'))
  }, timeoutMs)

  const onExternalAbort = (): void => {
    controller.abort(externalSignal?.reason ?? new DOMException('Aborted', 'AbortError'))
  }

  if (externalSignal) {
    if (externalSignal.aborted) {
      clearTimeout(timer)
      controller.abort(externalSignal.reason ?? new DOMException('Aborted', 'AbortError'))
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true })
    }
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer)
      externalSignal?.removeEventListener('abort', onExternalAbort)
    }
  }
}

/**
 * Reads `response.text()` while respecting `signal` even for slow/stalled streams or mock Responses.
 */
async function readResponseTextAbortable(response: Response, signal: AbortSignal): Promise<string> {
  if (signal.aborted) {
    void response.body?.cancel().catch(() => undefined)
    throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
  }
  return new Promise<string>((resolve, reject) => {
    let settled = false
    const onAbort = (): void => {
      if (settled) return
      settled = true
      void response.body?.cancel().catch(() => undefined)
      reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    response.text().then(
      (text) => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        resolve(text)
      },
      (err) => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        reject(err)
      }
    )
  })
}

function buildAuthHeaders(
  apiKey: string | null | undefined,
  customHeaders?: Record<string, string>,
  includeJsonContentType = false
): Record<string, string> {
  const headers: Record<string, string> = {}
  if (includeJsonContentType) {
    headers['Content-Type'] = 'application/json'
  }
  let hasAuthHeader = false

  if (customHeaders) {
    for (const [k, v] of Object.entries(customHeaders)) {
      const key = k.trim()
      const val = v.trim()
      if (!key || !val) continue
      if (!includeJsonContentType && key.toLowerCase() === 'content-type') continue
      if (key.toLowerCase() === 'authorization') {
        hasAuthHeader = true
      }
      headers[key] = val
    }
  }

  const trimmedKey = apiKey?.trim()
  if (trimmedKey && !hasAuthHeader) {
    headers.Authorization = `Bearer ${trimmedKey}`
  }

  return headers
}

function buildGeminiHeaders(
  apiKey: string | null | undefined,
  customHeaders?: Record<string, string>,
  includeJsonContentType = true
): Record<string, string> {
  const headers: Record<string, string> = {}
  if (includeJsonContentType) {
    headers['Content-Type'] = 'application/json'
  }
  let hasGeminiKey = false
  let hasAuthHeader = false

  if (customHeaders) {
    for (const [k, v] of Object.entries(customHeaders)) {
      const key = k.trim()
      const val = v.trim()
      if (!key || !val) continue
      const lower = key.toLowerCase()
      if (!includeJsonContentType && lower === 'content-type') continue
      if (lower === 'x-goog-api-key') hasGeminiKey = true
      if (lower === 'authorization') hasAuthHeader = true
      headers[key] = val
    }
  }

  const trimmedKey = apiKey?.trim()
  if (trimmedKey && !hasGeminiKey && !hasAuthHeader) {
    headers['x-goog-api-key'] = trimmedKey
  }

  return headers
}

function extractApiErrorMessage(rawBody: string, status: number): string {
  const trimmed = rawBody.trim()
  if (!trimmed) {
    return `HTTP ${status}`
  }
  try {
    const parsed = JSON.parse(trimmed) as {
      error?: { message?: string; detail?: string } | string
      message?: string
      detail?: string
    }
    if (typeof parsed.error === 'string' && parsed.error.trim()) {
      return parsed.error.trim()
    }
    if (parsed.error && typeof parsed.error === 'object') {
      if (typeof parsed.error.message === 'string' && parsed.error.message.trim()) {
        return parsed.error.message.trim()
      }
      if (typeof parsed.error.detail === 'string' && parsed.error.detail.trim()) {
        return parsed.error.detail.trim()
      }
    }
    if (typeof parsed.message === 'string' && parsed.message.trim()) {
      return parsed.message.trim()
    }
    if (typeof parsed.detail === 'string' && parsed.detail.trim()) {
      return parsed.detail.trim()
    }
  } catch {
    // Plain text error body
  }
  return trimmed.length > 300 ? `${trimmed.slice(0, 300)}…` : trimmed
}

function sanitizeDiagnosticDetail(detail: string, status: number): string {
  const cleaned = detail.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
  if (!cleaned || cleaned.toLowerCase() === `http ${status}`) {
    return ''
  }
  return cleaned.length > 280 ? `${cleaned.slice(0, 280)}…` : cleaned
}

/**
 * Distinguishes fatal billing/quota-exhaustion HTTP 429 errors (fail fast immediately)
 * from transient busy/rate-limit HTTP 429 responses (e.g. `ASR is busy; retry later`).
 */
export function isFatalQuota429(detail: string): boolean {
  const text = detail.trim()
  if (!text) return false

  // Explicit billing / balance exhaustion is always fatal
  if (
    /insufficient[\s_-]*quota|exceeded\s+your\s+current\s+quota|\bbilling\b|余额不足|额度不足|配额已用尽|账户欠费/i.test(
      text
    )
  ) {
    return true
  }

  // Explicit busy / rate-limit / retry-later wording is transient
  if (
    /\b(?:asr\s+is\s+busy|retry\s+later|try\s+again\s+later|rate[\s_-]*limit|too\s+many\s+requests|busy|overloaded)\b|繁忙|限流|稍后重试/i.test(
      text
    )
  ) {
    return false
  }

  return /quota[\s_-]*exceeded|配额不足/i.test(text)
}

function formatAsrHttpDiagnostic(
  status: number,
  detail: string,
  protocol: 'openai' | 'gemini' = 'openai'
): string {
  const cleanDetail = sanitizeDiagnosticDetail(detail, status)
  if (status === 401 || status === 403) {
    return cleanDetail
      ? `认证失败 (HTTP ${status})：${cleanDetail}（请检查 ASR API Key 或请求头）/ Auth failed.`
      : `认证失败 (HTTP ${status})：请检查 ASR API Key 或请求头是否正确。/ Auth failed: check ASR API key.`
  }
  if (status === 404) {
    if (protocol === 'gemini') {
      return cleanDetail
        ? `接口或模型不存在 (HTTP 404)：${cleanDetail}（请检查 Gemini Base URL 与模型名称）/ Gemini endpoint or model not found.`
        : `接口或模型不存在 (HTTP 404)：请检查 Gemini Base URL（如 https://generativelanguage.googleapis.com/v1beta 或自定义代理地址）与模型名称（如 gemini-transcribe-1）。/ Gemini endpoint or model not found.`
    }
    return cleanDetail
      ? `接口或模型不存在 (HTTP 404)：${cleanDetail}（请检查 Base URL 与 Model 名称）/ Endpoint or model not found.`
      : `接口或模型不存在 (HTTP 404)：请检查 Base URL（应兼容 /audio/transcriptions）与 Model 名称。/ Endpoint or model not found.`
  }
  if (status === 429) {
    if (isFatalQuota429(detail)) {
      return cleanDetail
        ? `账户配额或余额不足 (HTTP 429)：${cleanDetail} / Quota exceeded or insufficient balance.`
        : `账户配额或余额不足 (HTTP 429)：请检查账户余额或套餐配额。/ Quota exceeded or insufficient balance.`
    }
    return cleanDetail
      ? `请求限流或服务端繁忙 (HTTP 429)：${cleanDetail} / Rate limited or server busy.`
      : `请求限流或服务端繁忙 (HTTP 429)：服务端当前繁忙，请稍后重试。/ Rate limited or server busy.`
  }
  if (status >= 500) {
    return `服务端异常 (HTTP ${status})：${cleanDetail || detail}`
  }
  return `请求失败 (HTTP ${status})：${cleanDetail || detail}`
}

function isPayloadOrDurationLimitError(status: number, detail: string): boolean {
  if (status === 413) {
    return true
  }
  if (status === 400 || status === 422) {
    return /120[\s-]*sec|exceeds?.*(?:limit|max|duration|length|size|second)|too\s+(?:large|long)|maximum\s+(?:duration|length|size|file)|audio\s+(?:is\s+)?(?:too\s+long|exceeds|duration\s+exceeds)|duration\s+limit|payload\s+too\s+large|content\s+too\s+large/i.test(
      detail
    )
  }
  return false
}

function computeResplitTargetSec(detail: string, currentDurationSec: number): number {
  const secMatch = /(\d{2,4})\s*[-]?\s*(?:seconds?|secs?|s\b)/i.exec(detail)
  let target: number
  if (secMatch) {
    const serverLimit = Number(secMatch[1])
    if (Number.isFinite(serverLimit) && serverLimit >= 20 && serverLimit <= 600) {
      target = Math.floor(serverLimit * 0.75)
      if (currentDurationSec > 0 && target >= currentDurationSec * 0.95) {
        target = Math.floor(currentDurationSec * 0.5)
      }
    } else {
      target = Math.floor((currentDurationSec > 0 ? currentDurationSec : 60) * 0.5)
    }
  } else {
    target = Math.floor((currentDurationSec > 0 ? currentDurationSec : 60) * 0.5)
  }
  return Math.max(15, target)
}

function createTestWavBuffer(): Buffer {
  // 0.5s 16kHz mono quiet sine tone (-36 dBFS) — valid, tiny (16 KB) WAV accepted by Whisper & Gemini endpoints
  const sampleRate = 16000
  const numSamples = Math.floor(sampleRate * 0.5)
  const samples = new Float32Array(numSamples)
  for (let i = 0; i < numSamples; i++) {
    samples[i] = Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 0.015
  }
  return encodeWavPcm16(samples, sampleRate, 1)
}

function parseSecondsValue(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val)) {
    return Math.max(0, val)
  }
  if (typeof val === 'string') {
    const trimmed = val.trim()
    if (!trimmed) return null
    if (/^\d+(?:\.\d+)?s$/i.test(trimmed)) {
      const n = Number(trimmed.slice(0, -1))
      return Number.isFinite(n) ? Math.max(0, n) : null
    }
    const mmss = /^(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.(\d+))?$/.exec(trimmed)
    if (mmss) {
      const a = Number(mmss[1])
      const b = Number(mmss[2])
      const c = mmss[3] !== undefined ? Number(mmss[3]) : null
      const frac = mmss[4] ? Number(`0.${mmss[4]}`) : 0
      return c !== null ? a * 3600 + b * 60 + c + frac : a * 60 + b + frac
    }
    const num = Number(trimmed)
    if (Number.isFinite(num)) {
      return Math.max(0, num)
    }
  }
  return null
}

function isExplicitZeroBasedSpeakerLabel(raw: unknown): boolean {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.trunc(raw) === 0
  }
  if (typeof raw !== 'string') return false
  const trimmed = raw.trim()
  if (!trimmed) return false
  if (/^(?:(?:spk|speaker|说话人|发言人)[\s:_-]*)?0+$/i.test(trimmed)) {
    return true
  }
  if (/^spk[\s:_-]*\d+$/i.test(trimmed)) {
    return true
  }
  if (/^speaker_\d+$/i.test(trimmed)) {
    return true
  }
  if (/^(?:speaker[\s:_-]*)?0\d+$/i.test(trimmed)) {
    return true
  }
  return false
}

function detectZeroBasedSpeakers(rawSpeakers: readonly unknown[]): boolean | undefined {
  for (const s of rawSpeakers) {
    if (isExplicitZeroBasedSpeakerLabel(s)) {
      return true
    }
  }
  return undefined
}

/**
 * Normalizes diarized speaker labels without 0-based/1-based collisions:
 * - 0-based labels (`SPEAKER_00`, `SPEAKER_01`, `spk_0`, `spk_1`, `0`) shift +1 (`说话人 1`, `说话人 2`)
 * - 1-based labels (`Speaker 1`, `Speaker 2`, numeric `1`, `2`) stay 1-based unless `zeroBased === true`
 */
export function formatDiarizedSpeaker(
  raw: unknown,
  locale: LocaleCode = 'zh-CN',
  zeroBased?: boolean
): string | undefined {
  if (raw === undefined || raw === null) return undefined
  const isEn = locale === 'en-US'
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const intVal = Math.trunc(raw)
    if (intVal < 0) return undefined
    const displayNum = zeroBased === true || intVal === 0 ? intVal + 1 : intVal
    return isEn ? `Speaker ${displayNum}` : `说话人 ${displayNum}`
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return undefined

    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed)
      const isZeroBased = zeroBased ?? (n === 0 || /^0\d+$/.test(trimmed))
      const displayNum = isZeroBased ? n + 1 : Math.max(1, n)
      return isEn ? `Speaker ${displayNum}` : `说话人 ${displayNum}`
    }

    const spkMatch = /^(spk|speaker|说话人|发言人)([\s:_-]*)(\d+)$/i.exec(trimmed)
    if (spkMatch) {
      const prefix = spkMatch[1].toLowerCase()
      const sep = spkMatch[2]
      const digits = spkMatch[3]
      const n = Number(digits)
      const isZeroBased =
        zeroBased ??
        (prefix === 'spk' ||
          (prefix === 'speaker' && sep === '_') ||
          n === 0 ||
          /^0\d+$/.test(digits))
      const displayNum = isZeroBased ? n + 1 : Math.max(1, n)
      return isEn ? `Speaker ${displayNum}` : `说话人 ${displayNum}`
    }
    return trimmed
  }
  return undefined
}

function joinTranscriptTokens(tokens: string[]): string {
  let out = ''
  for (const raw of tokens) {
    const tok = raw.trim()
    if (!tok) continue
    if (!out) {
      out = tok
      continue
    }
    const prevChar = out[out.length - 1]
    const nextChar = tok[0]
    const isPrevCjk = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af，。！？、；：（）【】《》“”‘’]/.test(
      prevChar
    )
    const isNextCjkOrPunct =
      /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af,.;:!?，。！？、；：)\]}'"）】》”’]/.test(nextChar)
    out += isPrevCjk || isNextCjkOrPunct ? tok : ` ${tok}`
  }
  return out.trim()
}

function groupWordAnnotations(
  words: WordAnnotation[],
  offsetSec: number,
  track: AudioTrackType,
  rms?: number
): RawAsrSegment[] {
  if (words.length === 0) return []
  const segments: RawAsrSegment[] = []
  let curTokens: string[] = []
  let curStart = words[0].startSec
  let curEnd = words[0].endSec
  let curSpeaker = words[0].speaker

  const flush = (): void => {
    const text = joinTranscriptTokens(curTokens)
    if (!text) return
    segments.push({
      startSec: Number((offsetSec + Math.max(0, curStart)).toFixed(3)),
      endSec: Number((offsetSec + Math.max(curStart, curEnd)).toFixed(3)),
      track,
      speaker: curSpeaker,
      text,
      rms
    })
    curTokens = []
  }

  for (let i = 0; i < words.length; i++) {
    const w = words[i]
    const speakerChanged = Boolean(curTokens.length > 0 && w.speaker !== curSpeaker)
    const longPause = curTokens.length > 0 && w.startSec - curEnd > 1.25
    const segmentTooLong = curTokens.length > 0 && w.endSec - curStart > 24

    if (speakerChanged || longPause || segmentTooLong) {
      flush()
      curStart = w.startSec
      curSpeaker = w.speaker
    }

    if (curTokens.length === 0) {
      curStart = w.startSec
      curSpeaker = w.speaker
    }
    curTokens.push(w.text)
    curEnd = Math.max(curEnd, w.endSec)

    const trimmedWord = w.text.trim()
    const endsSentence = /[.!?。！？]$/.test(trimmedWord)
    if (endsSentence && curTokens.length >= 4 && curEnd - curStart >= 2.5) {
      flush()
    }
  }

  flush()
  return segments
}

function extractGeminiWordAnnotations(
  parsed: Record<string, unknown>,
  locale: LocaleCode
): WordAnnotation[] {
  const rawArrays: unknown[][] = []
  if (Array.isArray(parsed.annotations)) {
    rawArrays.push(parsed.annotations)
  }
  if (Array.isArray(parsed.word_info)) {
    rawArrays.push(parsed.word_info)
  }
  if (Array.isArray(parsed.wordInfo)) {
    rawArrays.push(parsed.wordInfo)
  }
  if (Array.isArray(parsed.outputs)) {
    for (const output of parsed.outputs) {
      if (!output || typeof output !== 'object') continue
      const obj = output as Record<string, unknown>
      if (Array.isArray(obj.annotations)) rawArrays.push(obj.annotations)
      if (Array.isArray(obj.word_info)) rawArrays.push(obj.word_info)
      if (Array.isArray(obj.wordInfo)) rawArrays.push(obj.wordInfo)
    }
  }
  if (Array.isArray(parsed.candidates)) {
    for (const cand of parsed.candidates) {
      if (!cand || typeof cand !== 'object') continue
      const obj = cand as Record<string, unknown>
      if (Array.isArray(obj.annotations)) rawArrays.push(obj.annotations)
      if (Array.isArray(obj.word_info)) rawArrays.push(obj.word_info)
      if (Array.isArray(obj.wordInfo)) rawArrays.push(obj.wordInfo)
    }
  }

  const out: WordAnnotation[] = []
  for (const arr of rawArrays) {
    const rawSpeakers = arr.map((item) => {
      if (!item || typeof item !== 'object') return undefined
      const rec = item as Record<string, unknown>
      return rec.speaker_tag ?? rec.speakerTag ?? rec.speaker_label ?? rec.speakerLabel ?? rec.speaker
    })
    const zeroBased = detectZeroBasedSpeakers(rawSpeakers)

    for (const item of arr) {
      if (!item || typeof item !== 'object') continue
      const rec = item as Record<string, unknown>
      const textRaw = rec.text ?? rec.word ?? rec.transcript
      const text = typeof textRaw === 'string' ? textRaw.trim() : ''
      if (!text) continue
      const startSec =
        parseSecondsValue(
          rec.start_offset_sec ??
            rec.startOffsetSec ??
            rec.start_offset ??
            rec.startOffset ??
            rec.start_time ??
            rec.startTime ??
            rec.start
        ) ?? 0
      const endSec =
        parseSecondsValue(
          rec.end_offset_sec ??
            rec.endOffsetSec ??
            rec.end_offset ??
            rec.endOffset ??
            rec.end_time ??
            rec.endTime ??
            rec.end
        ) ?? startSec
      const speaker = formatDiarizedSpeaker(
        rec.speaker_tag ?? rec.speakerTag ?? rec.speaker_label ?? rec.speakerLabel ?? rec.speaker,
        locale,
        zeroBased
      )
      out.push({ startSec, endSec: Math.max(startSec, endSec), text, speaker })
    }
    if (out.length > 0) break
  }

  return out
}

function extractGeminiResponseText(parsed: Record<string, unknown>): string {
  if (typeof parsed.output_text === 'string' && parsed.output_text.trim()) {
    return parsed.output_text.trim()
  }
  if (typeof parsed.outputText === 'string' && parsed.outputText.trim()) {
    return parsed.outputText.trim()
  }
  if (typeof parsed.text === 'string' && parsed.text.trim()) {
    return parsed.text.trim()
  }

  if (Array.isArray(parsed.outputs)) {
    const texts: string[] = []
    for (const output of parsed.outputs) {
      if (!output || typeof output !== 'object') continue
      const obj = output as Record<string, unknown>
      if (typeof obj.text === 'string' && obj.text.trim()) {
        texts.push(obj.text.trim())
        continue
      }
      const content = obj.content as { parts?: Array<{ text?: string; thought?: boolean }> } | undefined
      if (Array.isArray(content?.parts)) {
        const joined = content.parts
          .filter((p) => !p?.thought && typeof p?.text === 'string')
          .map((p) => p.text ?? '')
          .join('')
          .trim()
        if (joined) texts.push(joined)
      }
    }
    if (texts.length > 0) return texts.join('\n')
  }

  if (Array.isArray(parsed.candidates)) {
    const first = parsed.candidates[0] as
      | { content?: { parts?: Array<{ text?: string; thought?: boolean }> } }
      | undefined
    if (Array.isArray(first?.content?.parts)) {
      return first.content.parts
        .filter((p) => !p?.thought && typeof p?.text === 'string')
        .map((p) => p.text ?? '')
        .join('')
        .trim()
    }
  }

  return ''
}

function parseDiarizedOrPlainTextLines(
  rawText: string,
  offsetSec: number,
  durationSec: number,
  track: AudioTrackType,
  locale: LocaleCode,
  rms?: number
): RawAsrSegment[] {
  const cleaned = rawText.trim()
  if (!cleaned) return []

  const lines = cleaned
    .split(/\r?\n+/)
    .map((l) => l.trim())
    .filter(Boolean)

  const rawMatches: Array<{ startSec?: number; rawSpeaker?: string; text: string }> = []
  let hasStructuredLine = false

  for (const line of lines) {
    // Match optional leading [MM:SS] or [HH:MM:SS], optional speaker label (Speaker 1:, SPEAKER_00:, spk:0:, 说话人 1：)
    const match =
      /^(?:\[(\d{1,2}:\d{2}(?::\d{2})?)\]\s*)?(?:((?:speaker|spk|说话人|发言人)[\s:_-]*\d+)\s*[:：]\s*)?(.+)$/i.exec(
        line
      )
    if (!match) continue
    const ts = match[1] ? parseSecondsValue(match[1]) : null
    const rawSpk = match[2] ? match[2].trim() : undefined
    const body = match[3].trim()
    if (!body) continue
    if (ts !== null || rawSpk !== undefined) {
      hasStructuredLine = true
    }
    rawMatches.push({
      startSec: ts ?? undefined,
      rawSpeaker: rawSpk,
      text: body
    })
  }

  const zeroBased = detectZeroBasedSpeakers(rawMatches.map((m) => m.rawSpeaker))
  const parsedLines = rawMatches.map((m) => ({
    startSec: m.startSec,
    speaker: m.rawSpeaker ? formatDiarizedSpeaker(m.rawSpeaker, locale, zeroBased) : undefined,
    text: m.text
  }))

  const safeDuration = Math.max(0, durationSec)

  if (!hasStructuredLine || parsedLines.length <= 1) {
    const first = parsedLines[0]
    return [
      {
        startSec: offsetSec,
        endSec: Number((offsetSec + safeDuration).toFixed(3)),
        track,
        speaker: first?.speaker,
        text: first ? first.text : cleaned,
        rms
      }
    ]
  }

  // Distribute timestamps proportionally when inline timestamps are absent
  const totalChars = parsedLines.reduce((acc, l) => acc + Math.max(1, l.text.length), 0)
  let charCursor = 0
  return parsedLines.map((line, idx) => {
    const fallbackStart = (charCursor / Math.max(1, totalChars)) * safeDuration
    charCursor += Math.max(1, line.text.length)
    const fallbackEnd = (charCursor / Math.max(1, totalChars)) * safeDuration
    const localStart = line.startSec !== undefined ? line.startSec : fallbackStart
    const nextLineStart = parsedLines[idx + 1]?.startSec
    const localEnd =
      nextLineStart !== undefined && nextLineStart > localStart
        ? nextLineStart
        : Math.max(localStart + 0.5, fallbackEnd)

    const boundedStart = safeDuration > 0 ? Math.min(safeDuration, localStart) : localStart
    const boundedEnd =
      safeDuration > 0 ? Math.min(safeDuration, Math.max(boundedStart, localEnd)) : Math.max(boundedStart, localEnd)

    return {
      startSec: Number((offsetSec + boundedStart).toFixed(3)),
      endSec: Number((offsetSec + boundedEnd).toFixed(3)),
      track,
      speaker: line.speaker,
      text: line.text,
      rms
    }
  })
}

function buildGeminiMultimodalTranscriptionPrompt(config: AsrRequestConfig): string {
  const bcp47 = mapLanguageToBcp47(config.language)
  const vocab = (config.customVocabulary ?? []).map((v) => v.trim()).filter(Boolean).slice(0, 200)
  const lines = [
    'Transcribe the provided audio accurately and verbatim into a JSON array of segments.',
    'Each item must be an object: {"start": <start seconds number>, "end": <end seconds number>, "speaker": "<speaker label>", "text": "<transcribed utterance>"}.',
    'Output ONLY valid JSON (no markdown fences, no commentary). If there is no intelligible speech, output [].'
  ]
  if (bcp47) {
    lines.push(`Primary language hint: ${bcp47} (preserve mixed-language technical terms verbatim).`)
  } else {
    lines.push('Auto-detect the spoken language(s) and preserve code-switching accurately.')
  }
  if (config.enableDiarization !== false) {
    const labelExample = config.locale === 'en-US' ? 'Speaker 1, Speaker 2' : '说话人 1, 说话人 2'
    lines.push(`Distinguish different speakers consistently using labels like ${labelExample}.`)
  }
  if (vocab.length > 0) {
    lines.push(`Domain vocabulary / proper nouns for accurate spelling: ${vocab.join(', ')}.`)
  } else if (config.prompt?.trim()) {
    lines.push(`Context vocabulary hint: ${config.prompt.trim()}`)
  }
  return lines.join('\n')
}

function parseSegmentsArray(
  rawSegments: WhisperVerboseSegment[],
  offsetSec: number,
  fallbackDurationSec: number,
  track: AudioTrackType,
  locale: LocaleCode,
  rms?: number
): RawAsrSegment[] {
  const rawSpeakers = rawSegments.map(
    (s) => s.speaker ?? s.speaker_id ?? s.speaker_label ?? s.speaker_tag
  )
  const zeroBased = detectZeroBasedSpeakers(rawSpeakers)

  const results: RawAsrSegment[] = []
  for (const seg of rawSegments) {
    const text = typeof seg.text === 'string' ? seg.text.trim() : ''
    if (!text) continue
    if (typeof seg.no_speech_prob === 'number' && seg.no_speech_prob > 0.92 && text.length < 6) {
      continue
    }
    const localStart =
      parseSecondsValue(seg.start ?? seg.startSec ?? seg.start_sec ?? seg.start_time) ?? 0
    const parsedEnd = parseSecondsValue(seg.end ?? seg.endSec ?? seg.end_sec ?? seg.end_time)
    const localEnd =
      parsedEnd !== null
        ? Math.max(localStart, parsedEnd)
        : Math.max(localStart, fallbackDurationSec)

    const confidence =
      typeof seg.avg_logprob === 'number' && Number.isFinite(seg.avg_logprob)
        ? Math.max(0, Math.min(1, Math.exp(seg.avg_logprob)))
        : undefined

    const speaker = formatDiarizedSpeaker(
      seg.speaker ?? seg.speaker_id ?? seg.speaker_label ?? seg.speaker_tag,
      locale,
      zeroBased
    )

    results.push({
      startSec: Number((offsetSec + localStart).toFixed(3)),
      endSec: Number((offsetSec + localEnd).toFixed(3)),
      track,
      speaker,
      text,
      confidence,
      rms
    })
  }
  return results
}

function parseWordsArray(
  rawWords: WhisperWordItem[],
  offsetSec: number,
  track: AudioTrackType,
  locale: LocaleCode,
  rms?: number
): RawAsrSegment[] {
  const rawSpeakers = rawWords.map(
    (w) => w.speaker ?? w.speaker_id ?? w.speaker_label ?? w.speaker_tag
  )
  const zeroBased = detectZeroBasedSpeakers(rawSpeakers)

  const annotations: WordAnnotation[] = []
  for (const item of rawWords) {
    const text = typeof item.word === 'string'
      ? item.word.trim()
      : typeof item.text === 'string'
        ? item.text.trim()
        : ''
    if (!text) continue
    const startSec = parseSecondsValue(item.start) ?? 0
    const endSec = Math.max(startSec, parseSecondsValue(item.end) ?? startSec)
    const speaker = formatDiarizedSpeaker(
      item.speaker ?? item.speaker_id ?? item.speaker_label ?? item.speaker_tag,
      locale,
      zeroBased
    )
    annotations.push({ startSec, endSec, text, speaker })
  }
  return groupWordAnnotations(annotations, offsetSec, track, rms)
}

export class AsrClient {
  private readonly fetchImpl: FetchLike
  private readonly baseRetryDelayMs: number
  private readonly rateLimitBaseDelayMs: number
  private readonly hasExplicitRateLimitBaseDelay: boolean
  private readonly capabilityCache = new Map<string, EndpointCapabilities>()

  constructor(options?: AsrClientOptions) {
    this.fetchImpl = options?.fetchImpl ?? globalThis.fetch
    this.baseRetryDelayMs = options?.baseRetryDelayMs ?? DEFAULT_BASE_RETRY_DELAY_MS
    this.hasExplicitRateLimitBaseDelay = options?.rateLimitBaseDelayMs !== undefined
    this.rateLimitBaseDelayMs =
      options?.rateLimitBaseDelayMs ??
      (options?.baseRetryDelayMs !== undefined ? options.baseRetryDelayMs : 3_000)
  }

  getCachedCapabilities(baseUrl: string, model: string): EndpointCapabilities | undefined {
    const key = buildCapabilityKey(baseUrl, model)
    const caps = this.capabilityCache.get(key)
    return caps ? { ...caps } : undefined
  }

  updateCachedCapabilities(
    baseUrl: string,
    model: string,
    patch: Partial<EndpointCapabilities>
  ): EndpointCapabilities {
    const key = buildCapabilityKey(baseUrl, model)
    const prev = this.capabilityCache.get(key) ?? {}
    const next: EndpointCapabilities = { ...prev, ...patch }
    this.capabilityCache.set(key, next)
    return { ...next }
  }

  clearCapabilityCache(): void {
    this.capabilityCache.clear()
  }

  resolveProtocol(
    protocol: AsrProtocolType | undefined,
    baseUrl: string,
    model?: string
  ): 'openai' | 'gemini' {
    if (protocol === 'gemini') {
      return 'gemini'
    }
    if (model) {
      const cached = this.getCachedCapabilities(baseUrl, model)?.resolvedProtocol
      if (
        cached &&
        (protocol === 'auto' ||
          protocol === undefined ||
          (protocol === 'openai' && isGeminiModelName(model)))
      ) {
        return cached
      }
    }
    if (protocol === 'openai') {
      return 'openai'
    }
    return inferAsrProtocol(protocol, baseUrl, model)
  }

  async transcribeChunk(
    chunk: AudioChunk,
    track: AudioTrackType,
    config: AsrRequestConfig
  ): Promise<RawAsrSegment[]> {
    return this.transcribeChunkInternal(chunk, track, config, 0)
  }

  private async transcribeChunkInternal(
    chunk: AudioChunk,
    track: AudioTrackType,
    config: AsrRequestConfig,
    resplitDepth: number
  ): Promise<RawAsrSegment[]> {
    const resolvedProtocol = this.resolveProtocol(config.protocol, config.baseUrl, config.model)
    if (resolvedProtocol === 'gemini') {
      return this.transcribeGeminiChunk(chunk, track, config)
    }

    const endpoint = resolveAsrEndpoint(config.baseUrl)
    const locale = config.locale ?? 'zh-CN'
    const isEn = locale === 'en-US'
    const caps = this.getCachedCapabilities(config.baseUrl, config.model) ?? {}

    const params: OpenAiFormParams = {
      format:
        caps.supportsResponseFormatParam === false
          ? 'none'
          : config.requestVerboseJson !== false && caps.supportsVerboseJson !== false
            ? 'verbose_json'
            : 'json',
      // OpenAI sync per-chunk `/v1/audio/transcriptions` intentionally omits `diarize=true`
      // so legacy configs with `enableDiarization: true` do not trigger slow per-chunk CPU
      // diarization or inconsistent cross-chunk speaker IDs. Native Gemini and explicit async
      // full-meeting mode (`asyncMode: 'always'`) still honor `enableDiarization`.
      includeDiarize: false,
      includePrompt: Boolean(config.prompt?.trim()) && caps.supportsPromptParam !== false,
      includeTemperature: caps.supportsTemperatureParam !== false
    }

    while (true) {
      const resp = await this.postMultipartWithRetry(endpoint, chunk, config, params)

      if (resp.ok) {
        this.updateCachedCapabilities(config.baseUrl, config.model, {
          resolvedProtocol: 'openai'
        })
        return this.parseTranscriptionPayload(
          resp.bodyText,
          params.format === 'verbose_json' ? 'verbose_json' : 'json',
          chunk,
          track,
          locale
        )
      }

      const detail = extractApiErrorMessage(resp.bodyText, resp.status)
      const requestId = extractRequestId(resp.headers)
      const isPayloadLimit = isPayloadOrDurationLimitError(resp.status, detail)

      // 1. Custom proxy with `gemini-*` model returned 404 on OpenAI `/audio/transcriptions` -> auto-fallback to Gemini protocol
      if (resp.status === 404 && isGeminiModelName(config.model)) {
        this.updateCachedCapabilities(config.baseUrl, config.model, {
          resolvedProtocol: 'gemini'
        })
        return this.transcribeGeminiChunk(chunk, track, { ...config, protocol: 'gemini' })
      }

      // 2. HTTP 413 or duration/size limit -> auto-resplit & cache maxSyncChunkSec
      if (isPayloadLimit && resplitDepth < MAX_RESPLIT_DEPTH) {
        const targetSec = computeResplitTargetSec(detail, chunk.durationSec)
        this.updateCachedCapabilities(config.baseUrl, config.model, {
          maxSyncChunkSec: targetSec
        })

        const subChunks = await this.splitOversizedChunk(chunk, targetSec, config)
        const didSplitOrShrink =
          subChunks.length > 1 ||
          (subChunks.length === 1 &&
            (subChunks[0].buffer.length < chunk.buffer.length ||
              subChunks[0].mimeType !== chunk.mimeType ||
              (chunk.durationSec > 0 && subChunks[0].durationSec < chunk.durationSec * 0.95)))

        if (didSplitOrShrink) {
          console.warn(
            '[meeting-relay:asr]',
            `HTTP ${resp.status} payload/duration limit on ${chunk.fileName}; resplitting into ${subChunks.length} chunk(s) <= ${targetSec}s${requestId ? ` (reqId=${requestId})` : ''}`
          )
          config.onStatus?.({
            phase: 'resplitting',
            statusCode: resp.status,
            requestId,
            message: isEn
              ? `Chunk exceeded server limit (HTTP ${resp.status}), splitting into ${subChunks.length} smaller chunks…`
              : `分段超出服务端限制 (HTTP ${resp.status})，正在自动拆分为 ${subChunks.length} 段重试…`
          })
          const merged: RawAsrSegment[] = []
          for (const sub of subChunks) {
            if (config.signal?.aborted) {
              throw config.signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
            }
            const segs = await this.transcribeChunkInternal(sub, track, config, resplitDepth + 1)
            merged.push(...segs)
          }
          return merged
        }
      }

      // 3. HTTP 400 / 422 -> progressive parameter downgrade & cache
      if (resp.status === 400 || resp.status === 422) {
        const notifyDowngrade = (actionTag: string, labelZh: string, labelEn: string): void => {
          console.warn(
            '[meeting-relay:asr]',
            `HTTP ${resp.status} param downgrade (${actionTag}) on ${chunk.fileName}${requestId ? ` (reqId=${requestId})` : ''}: ${sanitizeDiagnosticDetail(detail, resp.status) || detail}`
          )
          config.onStatus?.({
            phase: 'downgrading',
            statusCode: resp.status,
            requestId,
            message: isEn
              ? `Server returned HTTP ${resp.status}, downgrading parameters (${labelEn})…`
              : `服务端返回 HTTP ${resp.status}，正在兼容降级参数（${labelZh}）…`
          })
        }

        const mentionsFormatError =
          /verbose_json|response_format|timestamp_granularit/i.test(detail)
        if (params.format === 'verbose_json' && mentionsFormatError) {
          params.format = 'json'
          this.updateCachedCapabilities(config.baseUrl, config.model, {
            supportsVerboseJson: false
          })
          notifyDowngrade('verbose_json->json', '切换 JSON 格式', 'switch to json')
          continue
        }
        if (params.includeDiarize) {
          params.includeDiarize = false
          this.updateCachedCapabilities(config.baseUrl, config.model, {
            supportsDiarizeParam: false
          })
          notifyDowngrade('drop-diarize', '移除 diarize', 'drop diarize')
          continue
        }
        if (params.format === 'verbose_json') {
          params.format = 'json'
          this.updateCachedCapabilities(config.baseUrl, config.model, {
            supportsVerboseJson: false
          })
          notifyDowngrade('verbose_json->json', '切换 JSON 格式', 'switch to json')
          continue
        }
        if (params.includePrompt || params.includeTemperature || params.format !== 'none') {
          const patch: Partial<EndpointCapabilities> = {}
          if (params.includePrompt) {
            params.includePrompt = false
            patch.supportsPromptParam = false
          }
          if (params.includeTemperature) {
            params.includeTemperature = false
            patch.supportsTemperatureParam = false
          }
          if (params.format !== 'none') {
            params.format = 'none'
            patch.supportsResponseFormatParam = false
          }
          if (Object.keys(patch).length > 0) {
            this.updateCachedCapabilities(config.baseUrl, config.model, patch)
          }
          notifyDowngrade('minimal-params', '使用精简参数', 'minimal params')
          continue
        }
      }

      throw new AsrHttpError(
        resp.status,
        detail,
        formatAsrHttpDiagnostic(resp.status, detail, 'openai'),
        isPayloadLimit,
        requestId
      )
    }
  }

  private async splitOversizedChunk(
    chunk: AudioChunk,
    targetSec: number,
    config: AsrRequestConfig
  ): Promise<AudioChunk[]> {
    if (chunk.mimeType === 'audio/wav' || chunk.originalWavBuffer) {
      const splitSubs = resplitAudioChunk(chunk, targetSec)
      // If the oversized chunk was WAN-compressed to MP3 (retaining originalWavBuffer),
      // re-compress large resplit sub-chunks when ffmpeg is available so byte-capped gateways stay happy.
      if (
        chunk.originalWavBuffer &&
        splitSubs.length > 0 &&
        !isPrivateOrLanEndpointUrl(config.baseUrl)
      ) {
        const recompressed: AudioChunk[] = []
        for (const sub of splitSubs) {
          if (config.signal?.aborted) {
            throw config.signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
          }
          if (sub.mimeType === 'audio/wav' && sub.buffer.length > 256 * 1024) {
            const mp3Buf = await compressWavChunkToMp3(sub.buffer, { signal: config.signal })
            if (mp3Buf && mp3Buf.length > 0 && mp3Buf.length < sub.buffer.length) {
              recompressed.push({
                ...sub,
                buffer: mp3Buf,
                fileName: /\.wav$/i.test(sub.fileName)
                  ? sub.fileName.replace(/\.wav$/i, '.mp3')
                  : `${sub.fileName}.mp3`,
                mimeType: 'audio/mpeg',
                originalWavBuffer: sub.buffer
              })
              continue
            }
          }
          recompressed.push(sub)
        }
        return recompressed
      }
      return splitSubs
    }

    let wavBuf: Buffer | null = null
    if (config.sourceFilePath) {
      wavBuf = await decodeAudioFileToWavBuffer(config.sourceFilePath, {
        decodeFallback: config.decodeFallback,
        signal: config.signal
      })
    } else {
      let tempDir: string | null = null
      try {
        tempDir = mkdtempSync(join(tmpdir(), 'meeting-relay-resplit-'))
        const ext = extname(chunk.fileName) || '.audio'
        const tempFile = join(tempDir, `input${ext}`)
        writeFileSync(tempFile, chunk.buffer)
        wavBuf = await decodeAudioFileToWavBuffer(tempFile, {
          decodeFallback: config.decodeFallback,
          signal: config.signal
        })
      } catch {
        wavBuf = null
      } finally {
        if (tempDir) {
          try {
            rmSync(tempDir, { recursive: true, force: true })
          } catch {
            // Ignore temp cleanup failure
          }
        }
      }
    }

    if (!wavBuf) {
      return [chunk]
    }

    const prefix = chunk.fileName.replace(/\.[^.]+$/, '') || 'audio'
    const subChunks = chunkWavBuffer(wavBuf, {
      targetChunkSec: Math.max(15, Math.floor(targetSec)),
      fileNamePrefix: prefix
    })
    if (subChunks.length === 0) {
      return [chunk]
    }
    return subChunks.map((sub, idx) => ({
      ...sub,
      index: idx,
      offsetSec: Number((chunk.offsetSec + sub.offsetSec).toFixed(3))
    }))
  }

  /**
   * Native async long-audio transcription via `POST /v1/meetings/transcribe`
   * and polling `GET /v1/meetings/{job_id}?include_text=true`.
   *
   * Returns `{ supported: false }` on 404/405/501 (caching `supportsAsyncMeetings = false`)
   * so callers can transparently fall back to local VAD-chunked sync `/v1/audio/transcriptions`.
   */
  async transcribeMeetingAsync(
    req: AsyncMeetingTranscribeRequest
  ): Promise<AsyncMeetingTranscribeResult> {
    const caps = this.getCachedCapabilities(req.baseUrl, req.model)
    if (caps?.supportsAsyncMeetings === false) {
      return { supported: false, statusCode: 404, reason: 'Cached async meetings unsupported' }
    }
    if (isWhisperCppInferenceUrl(req.baseUrl)) {
      this.updateCachedCapabilities(req.baseUrl, req.model, { supportsAsyncMeetings: false })
      return { supported: false, statusCode: 404, reason: 'whisper.cpp /inference endpoint' }
    }

    const endpoint = resolveAsyncMeetingsTranscribeEndpoint(req.baseUrl)
    const headers = buildAuthHeaders(req.apiKey, req.customHeaders)
    const timeoutMs = req.timeoutMs ?? DEFAULT_ASYNC_SUBMIT_TIMEOUT_MS
    const maxRetries = Math.max(1, req.maxRetries ?? DEFAULT_ASYNC_SUBMIT_MAX_RETRIES)
    const locale = req.locale ?? 'zh-CN'
    const isEn = locale === 'en-US'

    const buildSubmitForm = (minimal = false): FormData => {
      const form = new FormData()
      form.append(
        'file',
        new Blob([new Uint8Array(req.fileBuffer)], { type: req.mimeType }),
        req.fileName
      )
      form.append('model', req.model.trim())

      const lang = req.language?.trim()
      if (lang && lang.toLowerCase() !== 'auto') {
        form.append('language', lang)
      }

      if (!minimal) {
        const promptText = req.prompt?.trim()
        const contextText = (req.context ?? req.prompt)?.trim()
        if (promptText) {
          form.append('prompt', promptText)
        }
        if (contextText) {
          form.append('context', contextText)
        }

        form.append('diarize', req.enableDiarization ? 'true' : 'false')
        form.append('summarize', 'false')
      }
      return form
    }

    const submitAttempt = async (minimal: boolean): Promise<HttpTextResponse> =>
      this.postFormDataWithRetry(
        endpoint,
        headers,
        () => buildSubmitForm(minimal),
        timeoutMs,
        maxRetries,
        req.signal,
        req.onRateLimit,
        req.onStatus,
        locale,
        req.fileName,
        'ASR async submit',
        req.waitForCooldown
      )

    let submitResp: HttpTextResponse
    try {
      submitResp = await submitAttempt(false)
      // When optional params (prompt/context/diarize/summarize) are rejected with 400/422,
      // retry once with a minimal FormData (`file` + `model` + optional `language`) before giving up.
      if (submitResp.status === 400 || submitResp.status === 422) {
        const reqId = extractRequestId(submitResp.headers)
        console.warn(
          '[meeting-relay:asr]',
          `Async submit HTTP ${submitResp.status} on ${req.fileName}${reqId ? ` (reqId=${reqId})` : ''}; retrying with minimal parameters`
        )
        req.onStatus?.({
          phase: 'downgrading',
          statusCode: submitResp.status,
          requestId: reqId,
          message: isEn
            ? `Server returned HTTP ${submitResp.status}, retrying async submit with minimal parameters…`
            : `服务端返回 HTTP ${submitResp.status}，正在使用精简参数重新提交异步任务…`
        })
        submitResp = await submitAttempt(true)
      }
    } catch (err) {
      if (req.signal?.aborted || isAbortError(err)) {
        throw err
      }
      if (req.allowSyncFallback) {
        const reason = err instanceof Error ? err.message : String(err)
        return {
          supported: false,
          statusCode: 0,
          reason,
          transientFallback: true
        }
      }
      throw err
    }

    if (submitResp.status === 404 || submitResp.status === 405 || submitResp.status === 501) {
      this.updateCachedCapabilities(req.baseUrl, req.model, { supportsAsyncMeetings: false })
      const reason = extractApiErrorMessage(submitResp.bodyText, submitResp.status)
      return { supported: false, statusCode: submitResp.status, reason }
    }

    if (!submitResp.ok) {
      const detail = extractApiErrorMessage(submitResp.bodyText, submitResp.status)
      const isAutoFallbackStatus =
        submitResp.status === 413 ||
        submitResp.status === 400 ||
        submitResp.status === 422 ||
        submitResp.status === 408 ||
        submitResp.status === 500 ||
        submitResp.status === 502 ||
        submitResp.status === 503 ||
        submitResp.status === 504
      if (req.allowSyncFallback && isAutoFallbackStatus) {
        // Do NOT poison capabilityCache.supportsAsyncMeetings on transient/payload/param failures.
        return {
          supported: false,
          statusCode: submitResp.status,
          reason: detail,
          transientFallback: true
        }
      }
      throw new Error(formatAsrHttpDiagnostic(submitResp.status, detail, 'openai'))
    }

    let submitJson: Record<string, unknown> | null = null
    try {
      const parsed: unknown = JSON.parse(submitResp.bodyText.trim())
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        submitJson = parsed as Record<string, unknown>
      }
    } catch {
      submitJson = null
    }

    if (!submitJson) {
      this.updateCachedCapabilities(req.baseUrl, req.model, { supportsAsyncMeetings: false })
      return {
        supported: false,
        statusCode: submitResp.status,
        reason: 'Non-JSON response from /meetings/transcribe'
      }
    }

    const dataObj = extractNestedDataObject(submitJson)
    const jobIdRaw =
      submitJson.job_id ??
      submitJson.jobId ??
      submitJson.id ??
      dataObj?.job_id ??
      dataObj?.jobId ??
      dataObj?.id
    const jobId = typeof jobIdRaw === 'string' && jobIdRaw.trim() ? jobIdRaw.trim() : ''

    const submitStatus = normalizeAsyncStatus(submitJson)

    if (TERMINAL_ASYNC_FAILURE_STATUSES.has(submitStatus)) {
      const upstreamErr = extractAsyncJobError(submitJson)
      throw new Error(`服务端异步转写失败 (${jobId || 'submit'})：${upstreamErr}`)
    }

    // Some servers return immediate completed result without needing polling
    if (
      TERMINAL_ASYNC_SUCCESS_STATUSES.has(submitStatus) ||
      (!jobId &&
        (submitJson.result !== undefined ||
          submitJson.segments !== undefined ||
          submitJson.text !== undefined ||
          dataObj?.result !== undefined ||
          dataObj?.segments !== undefined ||
          dataObj?.text !== undefined))
    ) {
      this.updateCachedCapabilities(req.baseUrl, req.model, {
        resolvedProtocol: 'openai',
        supportsAsyncMeetings: true
      })
      const segments = this.parseAsyncMeetingPayload(submitJson, req.track, locale)
      return { supported: true, jobId: jobId || 'immediate', segments }
    }

    if (!jobId) {
      this.updateCachedCapabilities(req.baseUrl, req.model, { supportsAsyncMeetings: false })
      return {
        supported: false,
        statusCode: submitResp.status,
        reason: 'Missing job_id in async transcription response'
      }
    }

    this.updateCachedCapabilities(req.baseUrl, req.model, {
      resolvedProtocol: 'openai',
      supportsAsyncMeetings: true
    })

    const statusUrl = resolveAsyncMeetingStatusEndpoint(req.baseUrl, jobId)
    const pollInitialMs = Math.max(1, req.pollInitialDelayMs ?? DEFAULT_ASYNC_POLL_INITIAL_MS)
    const pollMaxMs = Math.max(pollInitialMs, req.pollMaxDelayMs ?? DEFAULT_ASYNC_POLL_MAX_MS)
    const maxTotalWaitMs = Math.max(1_000, req.maxTotalWaitMs ?? DEFAULT_ASYNC_MAX_TOTAL_WAIT_MS)
    const hasExplicitStallWait = req.maxStallWaitMs !== undefined
    const maxStallWaitMs = Math.max(1_000, req.maxStallWaitMs ?? DEFAULT_ASYNC_MAX_STALL_WAIT_MS)

    const startedAt = Date.now()
    let lastChangeAt = startedAt
    let lastFingerprint = ''
    let pollCount = 0
    let consecutivePollErrors = 0

    const initialStage = normalizeAsyncStage(submitJson, submitStatus) ?? 'queued'
    const initialProgress = extractAsyncProgress(submitJson)
    req.onProgress?.({
      jobId,
      status: submitStatus || 'queued',
      stage: initialStage,
      progress: initialProgress
    })

    while (true) {
      if (req.signal?.aborted) {
        throw req.signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
      }

      if (Date.now() - startedAt > maxTotalWaitMs) {
        throw new Error(
          `异步转写任务超时（超过 ${Math.max(1, Math.round(maxTotalWaitMs / 60_000))} 分钟，Job: ${jobId}）。/ Async transcription timed out.`
        )
      }

      const delayMs = Math.min(
        pollMaxMs,
        pollCount === 0
          ? pollInitialMs
          : pollInitialMs + Math.round(((pollMaxMs - pollInitialMs) * Math.min(pollCount, 4)) / 4)
      )
      await sleepAbortable(delayMs, req.signal)
      pollCount++

      let pollResp: HttpTextResponse
      try {
        pollResp = await this.getTextWithRetry(
          statusUrl,
          headers,
          Math.min(timeoutMs, DEFAULT_POLL_TIMEOUT_MS),
          2,
          req.signal,
          req.onRateLimit,
          req.onStatus,
          locale,
          req.fileName,
          req.waitForCooldown
        )
      } catch (err) {
        if (req.signal?.aborted || isAbortError(err)) {
          throw err
        }
        consecutivePollErrors++
        if (consecutivePollErrors >= MAX_CONSECUTIVE_ASYNC_POLL_ERRORS) {
          throw err
        }
        continue
      }

      if (!pollResp.ok) {
        const detail = extractApiErrorMessage(pollResp.bodyText, pollResp.status)
        if (pollResp.status === 429 && isFatalQuota429(detail)) {
          throw new Error(formatAsrHttpDiagnostic(pollResp.status, detail, 'openai'))
        }
        if (RETRYABLE_HTTP_STATUSES.has(pollResp.status)) {
          consecutivePollErrors++
          if (consecutivePollErrors >= MAX_CONSECUTIVE_ASYNC_POLL_ERRORS) {
            throw new Error(formatAsrHttpDiagnostic(pollResp.status, detail, 'openai'))
          }
          continue
        }
        throw new Error(formatAsrHttpDiagnostic(pollResp.status, detail, 'openai'))
      }

      consecutivePollErrors = 0

      let pollBody: Record<string, unknown>
      try {
        const parsed: unknown = JSON.parse(pollResp.bodyText.trim())
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('Unexpected non-object poll payload')
        }
        pollBody = parsed as Record<string, unknown>
      } catch (err) {
        consecutivePollErrors++
        if (consecutivePollErrors >= MAX_CONSECUTIVE_ASYNC_POLL_ERRORS) {
          throw new Error(
            `解析异步转写状态响应失败 (${jobId})：${err instanceof Error ? err.message : String(err)}`
          )
        }
        continue
      }

      const status = normalizeAsyncStatus(pollBody)
      const stage = normalizeAsyncStage(pollBody, status)
      const progress01 = extractAsyncProgress(pollBody)
      const message = extractAsyncMessage(pollBody)

      const isActiveInProgressStatus =
        status === 'queued' ||
        status === 'pending' ||
        status === 'processing' ||
        status === 'running' ||
        status === 'in_progress'

      const isPreprocessingState =
        status === 'queued' ||
        status === 'pending' ||
        stage === 'queued' ||
        stage === 'converting' ||
        stage === 'diarizing' ||
        (isActiveInProgressStatus && (progress01 === undefined || progress01 === 0))

      const effectiveStallLimitMs = hasExplicitStallWait
        ? maxStallWaitMs
        : isPreprocessingState
          ? Math.max(maxStallWaitMs, DEFAULT_ASYNC_MAX_PREPROCESSING_STALL_WAIT_MS)
          : maxStallWaitMs

      const fingerprint = `${status}|${stage ?? ''}|${progress01 ?? ''}`
      if (fingerprint !== lastFingerprint) {
        lastFingerprint = fingerprint
        lastChangeAt = Date.now()
      } else if (Date.now() - lastChangeAt > effectiveStallLimitMs) {
        throw new Error(
          `异步转写任务长时间无进度更新（状态停滞在 ${stage || status || 'unknown'}，Job: ${jobId}）。/ Async transcription stalled.`
        )
      }

      req.onProgress?.({
        jobId,
        status,
        stage,
        progress: progress01,
        message
      })

      if (TERMINAL_ASYNC_FAILURE_STATUSES.has(status)) {
        const upstreamErr = extractAsyncJobError(pollBody)
        throw new Error(`服务端异步转写失败 (${jobId})：${upstreamErr}`)
      }

      const pollDataObj = extractNestedDataObject(pollBody)
      const hasResultPayload = Boolean(
        pollBody.result !== undefined ||
          pollBody.segments !== undefined ||
          pollBody.utterances !== undefined ||
          pollBody.words !== undefined ||
          pollBody.text !== undefined ||
          pollBody.markdown !== undefined ||
          pollDataObj?.result !== undefined ||
          pollDataObj?.segments !== undefined ||
          pollDataObj?.utterances !== undefined ||
          pollDataObj?.words !== undefined ||
          pollDataObj?.text !== undefined ||
          pollDataObj?.markdown !== undefined
      )
      const isCompleted =
        TERMINAL_ASYNC_SUCCESS_STATUSES.has(status) ||
        (stage === 'done' && !isActiveInProgressStatus && (!status || hasResultPayload))

      if (isCompleted) {
        const segments = this.parseAsyncMeetingPayload(pollBody, req.track, locale)
        return { supported: true, jobId, segments }
      }
    }
  }

  private parseAsyncMeetingPayload(
    body: Record<string, unknown>,
    track: AudioTrackType,
    locale: LocaleCode
  ): RawAsrSegment[] {
    const resultObj =
      body.result && typeof body.result === 'object' && !Array.isArray(body.result)
        ? (body.result as Record<string, unknown>)
        : undefined
    const dataObj = extractNestedDataObject(body)
    const nestedDataResultObj =
      dataObj?.result && typeof dataObj.result === 'object' && !Array.isArray(dataObj.result)
        ? (dataObj.result as Record<string, unknown>)
        : undefined

    const durationSec =
      parseSecondsValue(
        resultObj?.duration ??
          resultObj?.duration_sec ??
          nestedDataResultObj?.duration ??
          nestedDataResultObj?.duration_sec ??
          body.duration ??
          body.duration_sec ??
          dataObj?.duration ??
          dataObj?.duration_sec
      ) ?? 0

    const segCandidates = [
      resultObj?.segments,
      resultObj?.utterances,
      nestedDataResultObj?.segments,
      nestedDataResultObj?.utterances,
      body.segments,
      body.utterances,
      dataObj?.segments,
      dataObj?.utterances
    ]
    for (const cand of segCandidates) {
      if (Array.isArray(cand) && cand.length > 0) {
        const parsed = parseSegmentsArray(
          cand as WhisperVerboseSegment[],
          0,
          durationSec,
          track,
          locale
        )
        if (parsed.length > 0) {
          return parsed
        }
      }
    }

    const wordCandidates = [
      resultObj?.words,
      nestedDataResultObj?.words,
      body.words,
      dataObj?.words
    ]
    for (const cand of wordCandidates) {
      if (Array.isArray(cand) && cand.length > 0) {
        const parsed = parseWordsArray(cand as WhisperWordItem[], 0, track, locale)
        if (parsed.length > 0) {
          return parsed
        }
      }
    }

    const textCandidates = [
      resultObj?.text,
      nestedDataResultObj?.text,
      body.text,
      dataObj?.text,
      resultObj?.markdown,
      nestedDataResultObj?.markdown,
      body.markdown,
      dataObj?.markdown
    ]
    for (const cand of textCandidates) {
      if (typeof cand === 'string' && cand.trim()) {
        return parseDiarizedOrPlainTextLines(cand, 0, durationSec, track, locale)
      }
    }

    return []
  }

  async listModels(options: AsrModelListClientOptions): Promise<ModelListResult> {
    const protocol = this.resolveProtocol(options.protocol, options.baseUrl)
    let endpoint: string
    try {
      endpoint =
        protocol === 'gemini'
          ? `${resolveGeminiModelsEndpoint(options.baseUrl)}?pageSize=200`
          : resolveOpenAiModelsEndpoint(options.baseUrl)
    } catch (error) {
      return {
        ok: false,
        models: [],
        message: error instanceof Error ? error.message : String(error)
      }
    }

    const headers =
      protocol === 'gemini'
        ? buildGeminiHeaders(options.apiKey, options.customHeaders, false)
        : buildAuthHeaders(options.apiKey, options.customHeaders, false)

    const { signal, cleanup } = createCombinedSignal(
      options.signal,
      options.timeoutMs ?? DEFAULT_MODELS_TIMEOUT_MS
    )

    try {
      const response = await this.fetchImpl(endpoint, {
        method: 'GET',
        headers,
        signal
      })
      const bodyText = await readResponseTextAbortable(response, signal)
      if (!response.ok) {
        const detail = extractApiErrorMessage(bodyText, response.status)
        return {
          ok: false,
          models: [],
          statusCode: response.status,
          message: formatAsrHttpDiagnostic(response.status, detail, protocol)
        }
      }

      const models = parseAsrModelListResponse(bodyText, protocol)
      return {
        ok: true,
        models,
        statusCode: response.status
      }
    } catch (error) {
      const safeEndpoint = formatSafeEndpointForLog(endpoint)
      const detail = extractNetworkErrorCauseDetail(error)
      const isTimeout = isTimeoutError(error)
      return {
        ok: false,
        models: [],
        message: isTimeout
          ? `拉取模型列表超时：${safeEndpoint}（${detail}）`
          : `拉取模型列表失败：${formatAsrNetworkError(error, endpoint)}`
      }
    } finally {
      cleanup()
    }
  }

  async testAsrConnection(options: AsrTestClientOptions): Promise<ConnectionTestResult> {
    const start = Date.now()
    const model = options.model.trim()
    if (!model) {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        message: '请填写 ASR 模型名称。/ ASR model name is required.'
      }
    }

    const resolvedProtocol = this.resolveProtocol(options.protocol, options.baseUrl, model)
    if (resolvedProtocol === 'gemini') {
      return this.testGeminiAsrConnection(options, start)
    }

    let endpoint: string
    try {
      endpoint = resolveAsrEndpoint(options.baseUrl)
    } catch (error) {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        message: error instanceof Error ? error.message : String(error)
      }
    }

    const testWav = createTestWavBuffer()
    const form = new FormData()
    form.append('file', new Blob([new Uint8Array(testWav)], { type: 'audio/wav' }), 'test.wav')
    form.append('model', model)
    form.append('temperature', '0')
    form.append('response_format', 'json')

    const headers = buildAuthHeaders(options.apiKey, options.customHeaders)
    const { signal, cleanup } = createCombinedSignal(
      options.signal,
      options.timeoutMs ?? DEFAULT_TEST_TIMEOUT_MS
    )

    try {
      const response = await this.fetchImpl(endpoint, {
        method: 'POST',
        headers,
        body: form,
        signal
      })

      const bodyText = await readResponseTextAbortable(response, signal)
      const latencyMs = Date.now() - start

      if (response.ok) {
        this.updateCachedCapabilities(options.baseUrl, model, {
          resolvedProtocol: 'openai'
        })

        // Lightweight non-destructive probe for `/v1/meetings` async support
        const asyncSupported = await this.probeAsyncMeetingsEndpoint(
          options.baseUrl,
          model,
          headers,
          options.signal,
          Math.min(4_000, options.timeoutMs ?? 4_000)
        )
        const cached = this.getCachedCapabilities(options.baseUrl, model)
        const capabilities: AsrCapabilities = {
          protocol: 'openai',
          supportsAsyncMeetings: asyncSupported ?? cached?.supportsAsyncMeetings,
          supportsVerboseJson: cached?.supportsVerboseJson ?? true,
          supportsDiarization:
            cached?.supportsDiarizeParam ?? (asyncSupported ? true : undefined),
          maxSyncChunkSec: cached?.maxSyncChunkSec
        }

        return {
          ok: true,
          latencyMs,
          statusCode: response.status,
          message: `连接成功 (${latencyMs} ms) · 模型 ${model} 可正常响应。/ Connected (${latencyMs} ms).`,
          capabilities
        }
      }

      // Auto-fallback to Gemini if custom proxy returned 404 on OpenAI endpoint for a gemini-* model
      if (response.status === 404 && isGeminiModelName(model)) {
        cleanup()
        this.updateCachedCapabilities(options.baseUrl, model, {
          resolvedProtocol: 'gemini'
        })
        return this.testGeminiAsrConnection({ ...options, protocol: 'gemini' }, start)
      }

      const detail = extractApiErrorMessage(bodyText, response.status)
      return {
        ok: false,
        latencyMs,
        statusCode: response.status,
        message: formatAsrHttpDiagnostic(response.status, detail, 'openai'),
        detail
      }
    } catch (error) {
      const latencyMs = Date.now() - start
      if (options.signal?.aborted) {
        return {
          ok: false,
          latencyMs,
          message: '测试已取消。/ Connection test canceled.'
        }
      }
      const detail = extractNetworkErrorCauseDetail(error)
      const isTimeout = isTimeoutError(error)
      const safeEndpoint = formatSafeEndpointForLog(endpoint)
      return {
        ok: false,
        latencyMs,
        message: isTimeout
          ? `连接超时 (${latencyMs} ms)：${safeEndpoint}，请检查网络代理、模型加载状态或目标服务地址。/ Request timed out.`
          : formatAsrNetworkError(error, endpoint),
        detail
      }
    } finally {
      cleanup()
    }
  }

  private async probeAsyncMeetingsEndpoint(
    baseUrl: string,
    model: string,
    headers: Record<string, string>,
    externalSignal?: AbortSignal,
    timeoutMs = 4_000
  ): Promise<boolean | undefined> {
    if (isWhisperCppInferenceUrl(baseUrl)) {
      return false
    }
    if (externalSignal?.aborted) {
      return undefined
    }
    let listUrl: string
    let transcribeUrl: string
    try {
      listUrl = resolveAsyncMeetingsListEndpoint(baseUrl)
      transcribeUrl = resolveAsyncMeetingsTranscribeEndpoint(baseUrl)
    } catch {
      return undefined
    }

    const { signal, cleanup } = createCombinedSignal(externalSignal, timeoutMs)
    try {
      const resp = await this.fetchImpl(listUrl, {
        method: 'GET',
        headers,
        signal
      })
      const bodyText = await readResponseTextAbortable(resp, signal).catch(() => '')
      if (resp.ok) {
        const contentType = (resp.headers.get('content-type') ?? '').toLowerCase()
        const trimmed = bodyText.trim()
        let isValidJsonContainer = false
        if (!contentType.includes('text/html') && trimmed.length > 0) {
          try {
            const parsed: unknown = JSON.parse(trimmed)
            isValidJsonContainer = parsed !== null && typeof parsed === 'object'
          } catch {
            isValidJsonContainer = false
          }
        }
        this.updateCachedCapabilities(baseUrl, model, {
          supportsAsyncMeetings: isValidJsonContainer
        })
        return isValidJsonContainer
      }

      // Gateways such as NewAPI register `POST /v1/meetings/transcribe` and `GET /v1/meetings/{id}`
      // without `GET /v1/meetings` (returning 404). Probe `OPTIONS /v1/meetings/transcribe` before
      // concluding async meetings are unsupported so we never poison `capabilityCache`.
      if (resp.status === 404 || resp.status === 405 || resp.status === 501) {
        if (signal.aborted) {
          return undefined
        }
        const optResp = await this.fetchImpl(transcribeUrl, {
          method: 'OPTIONS',
          headers,
          signal
        })
        await readResponseTextAbortable(optResp, signal).catch(() => '')

        if (optResp.status === 404 || optResp.status === 501) {
          this.updateCachedCapabilities(baseUrl, model, { supportsAsyncMeetings: false })
          return false
        }
        if (
          optResp.status === 200 ||
          optResp.status === 204 ||
          optResp.status === 405 ||
          optResp.status === 401 ||
          optResp.status === 403
        ) {
          const optContentType = (optResp.headers.get('content-type') ?? '').toLowerCase()
          if (optResp.status === 200 && optContentType.includes('text/html')) {
            return undefined
          }
          this.updateCachedCapabilities(baseUrl, model, { supportsAsyncMeetings: true })
          return true
        }
        return undefined
      }

      return undefined
    } catch {
      // Inconclusive (network error / timeout / abort): leave capability undefined so real POST decides
      return undefined
    } finally {
      cleanup()
    }
  }

  private async testGeminiAsrConnection(
    options: AsrTestClientOptions,
    start: number
  ): Promise<ConnectionTestResult> {
    const cleanModel = normalizeGeminiModelId(options.model)
    const testWav = createTestWavBuffer()
    const testChunk: AudioChunk = {
      index: 0,
      buffer: testWav,
      fileName: 'test.wav',
      mimeType: 'audio/wav',
      offsetSec: 0,
      durationSec: 0.5,
      rms: 0.01
    }

    try {
      await this.transcribeGeminiChunk(testChunk, 'mic', {
        protocol: 'gemini',
        baseUrl: options.baseUrl,
        model: cleanModel,
        apiKey: options.apiKey,
        customHeaders: options.customHeaders,
        requestVerboseJson: false,
        enableDiarization: false,
        timeoutMs: options.timeoutMs ?? DEFAULT_TEST_TIMEOUT_MS,
        maxRetries: 1,
        signal: options.signal
      })

      this.updateCachedCapabilities(options.baseUrl, options.model, {
        resolvedProtocol: 'gemini',
        supportsAsyncMeetings: false
      })

      const latencyMs = Date.now() - start
      return {
        ok: true,
        latencyMs,
        statusCode: 200,
        message: `连接成功 (${latencyMs} ms) · Gemini 模型 ${cleanModel} 可正常响应。/ Connected (${latencyMs} ms).`,
        capabilities: {
          protocol: 'gemini',
          supportsAsyncMeetings: false,
          supportsVerboseJson: true,
          supportsDiarization: true
        }
      }
    } catch (error) {
      const latencyMs = Date.now() - start
      if (options.signal?.aborted || isAbortError(error)) {
        return {
          ok: false,
          latencyMs,
          message: '测试已取消。/ Connection test canceled.'
        }
      }
      const errMsg = error instanceof Error ? error.message : String(error)
      const statusMatch = /HTTP\s+(\d{3})/.exec(errMsg)
      const statusCode = statusMatch ? Number(statusMatch[1]) : undefined
      return {
        ok: false,
        latencyMs,
        statusCode,
        message: errMsg,
        detail: errMsg
      }
    }
  }

  private async transcribeGeminiChunk(
    chunk: AudioChunk,
    track: AudioTrackType,
    config: AsrRequestConfig
  ): Promise<RawAsrSegment[]> {
    const cleanModel = normalizeGeminiModelId(config.model)
    if (!cleanModel) {
      throw new Error('ASR model name is required')
    }

    const locale = config.locale ?? 'zh-CN'
    const audioBase64 = chunk.buffer.toString('base64')
    const mimeType = chunk.mimeType || 'audio/wav'
    const headers = buildGeminiHeaders(config.apiKey, config.customHeaders, true)
    const maxRetries = Math.max(1, config.maxRetries ?? DEFAULT_MAX_RETRIES)
    const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS

    if (isGeminiTranscribeModel(cleanModel)) {
      const interactionsEndpoint = resolveGeminiInteractionsEndpoint(config.baseUrl)
      const bcp47 = mapLanguageToBcp47(config.language)
      const vocab = (config.customVocabulary ?? [])
        .map((t) => t.trim())
        .filter(Boolean)
        .slice(0, 1000)
      const wantWordTimestamps = config.requestVerboseJson !== false
      const wantDiarization = config.enableDiarization !== false && chunk.durationSec <= 900

      const buildInteractionsPayload = (
        includeConfig: boolean,
        includeVocab: boolean,
        includeModeExtras: boolean
      ): string => {
        const payload: Record<string, unknown> = {
          model: cleanModel,
          input: [
            {
              type: 'audio',
              data: audioBase64,
              mime_type: mimeType
            }
          ]
        }

        if (includeConfig) {
          const transcriptionConfig: Record<string, unknown> = {}
          if (bcp47) {
            transcriptionConfig.language_codes = [bcp47]
          }
          if (includeModeExtras && (wantWordTimestamps || wantDiarization)) {
            const mode: Record<string, unknown> = { type: 'verbatim' }
            if (wantWordTimestamps) {
              mode.timestamp_granularities = ['word']
            }
            if (wantDiarization) {
              mode.diarization_mode = 'speaker'
            }
            transcriptionConfig.mode = mode
          }
          if (includeVocab && vocab.length > 0) {
            transcriptionConfig.custom_vocabulary = vocab
          }
          if (Object.keys(transcriptionConfig).length > 0) {
            payload.generation_config = {
              transcription_config: transcriptionConfig
            }
          }
        }

        return JSON.stringify(payload)
      }

      const attempts: string[] = []
      const hasExtras = wantWordTimestamps || wantDiarization
      attempts.push(buildInteractionsPayload(true, vocab.length > 0, hasExtras))
      if (vocab.length > 0 && hasExtras) {
        attempts.push(buildInteractionsPayload(true, false, true))
      }
      const barePayload = buildInteractionsPayload(false, false, false)
      if (attempts[attempts.length - 1] !== barePayload) {
        attempts.push(barePayload)
      }

      let lastStatus = 0
      let lastErrText = ''
      let fallbackToGenerateContent = false

      for (let i = 0; i < attempts.length; i++) {
        const resp = await this.postJsonWithRetry(
          interactionsEndpoint,
          headers,
          attempts[i],
          timeoutMs,
          maxRetries,
          config.signal,
          config.onRateLimit,
          config.onStatus,
          locale,
          chunk.fileName,
          config.waitForCooldown
        )
        if (resp.ok) {
          this.updateCachedCapabilities(config.baseUrl, config.model, {
            resolvedProtocol: 'gemini'
          })
          return this.parseGeminiTranscriptionPayload(resp.bodyText, chunk, track, locale)
        }

        lastStatus = resp.status
        lastErrText = resp.bodyText

        if (resp.status === 404 || resp.status === 405 || resp.status === 501) {
          fallbackToGenerateContent = true
          break
        }
        if (resp.status !== 400 && resp.status !== 422) {
          break
        }
      }

      if (!fallbackToGenerateContent) {
        const detail = extractApiErrorMessage(lastErrText, lastStatus)
        throw new Error(formatAsrHttpDiagnostic(lastStatus, detail, 'gemini'))
      }
    }

    const generateEndpoint = resolveGeminiGenerateContentEndpoint(config.baseUrl, cleanModel)
    const prompt = buildGeminiMultimodalTranscriptionPrompt(config)

    const primaryBody = JSON.stringify({
      contents: [
        {
          role: 'user',
          parts: [
            {
              inlineData: {
                mimeType,
                data: audioBase64
              }
            },
            {
              text: prompt
            }
          ]
        }
      ],
      generationConfig: {
        responseMimeType: 'application/json'
      }
    })

    const response = await this.postJsonWithRetry(
      generateEndpoint,
      headers,
      primaryBody,
      timeoutMs,
      maxRetries,
      config.signal,
      config.onRateLimit,
      config.onStatus,
      locale,
      chunk.fileName,
      config.waitForCooldown
    )

    if (response.ok) {
      this.updateCachedCapabilities(config.baseUrl, config.model, {
        resolvedProtocol: 'gemini'
      })
      return this.parseGeminiTranscriptionPayload(response.bodyText, chunk, track, locale)
    }

    if (response.status === 400 || response.status === 422) {
      const fallbackBody = JSON.stringify({
        contents: [
          {
            role: 'user',
            parts: [
              {
                inlineData: {
                  mimeType,
                  data: audioBase64
                }
              },
              {
                text: prompt
              }
            ]
          }
        ]
      })
      const fallbackResp = await this.postJsonWithRetry(
        generateEndpoint,
        headers,
        fallbackBody,
        timeoutMs,
        maxRetries,
        config.signal,
        config.onRateLimit,
        config.onStatus,
        locale,
        chunk.fileName,
        config.waitForCooldown
      )
      if (fallbackResp.ok) {
        this.updateCachedCapabilities(config.baseUrl, config.model, {
          resolvedProtocol: 'gemini'
        })
        return this.parseGeminiTranscriptionPayload(fallbackResp.bodyText, chunk, track, locale)
      }
      const fbDetail = extractApiErrorMessage(fallbackResp.bodyText, fallbackResp.status)
      throw new Error(formatAsrHttpDiagnostic(fallbackResp.status, fbDetail, 'gemini'))
    }

    const detail = extractApiErrorMessage(response.bodyText, response.status)
    throw new Error(formatAsrHttpDiagnostic(response.status, detail, 'gemini'))
  }

  private parseGeminiTranscriptionPayload(
    rawBody: string,
    chunk: AudioChunk,
    track: AudioTrackType,
    locale: LocaleCode
  ): RawAsrSegment[] {
    const trimmed = rawBody.trim()
    if (!trimmed) {
      return []
    }

    let parsed: Record<string, unknown> | null = null
    try {
      const rawParsed: unknown = JSON.parse(trimmed)
      if (rawParsed && typeof rawParsed === 'object' && !Array.isArray(rawParsed)) {
        parsed = rawParsed as Record<string, unknown>
      }
    } catch {
      return parseDiarizedOrPlainTextLines(
        trimmed,
        chunk.offsetSec,
        chunk.durationSec,
        track,
        locale,
        chunk.rms
      )
    }

    if (!parsed) {
      return []
    }

    const wordAnnotations = extractGeminiWordAnnotations(parsed, locale)
    if (wordAnnotations.length > 0) {
      return groupWordAnnotations(wordAnnotations, chunk.offsetSec, track, chunk.rms)
    }

    if (Array.isArray(parsed.segments) && parsed.segments.length > 0) {
      return this.parseTranscriptionPayload(trimmed, 'verbose_json', chunk, track, locale)
    }

    const text = extractGeminiResponseText(parsed)
    if (!text) {
      return []
    }

    const strippedFences = text
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim()

    if (strippedFences.startsWith('[') || strippedFences.startsWith('{')) {
      try {
        const inner: unknown = JSON.parse(strippedFences)
        const arr = Array.isArray(inner)
          ? inner
          : inner &&
              typeof inner === 'object' &&
              Array.isArray((inner as { segments?: unknown[] }).segments)
            ? (inner as { segments: unknown[] }).segments
            : null

        if (arr) {
          return parseSegmentsArray(
            arr as WhisperVerboseSegment[],
            chunk.offsetSec,
            chunk.durationSec,
            track,
            locale,
            chunk.rms
          )
        }

        if (
          inner &&
          typeof inner === 'object' &&
          typeof (inner as { text?: unknown }).text === 'string'
        ) {
          return parseDiarizedOrPlainTextLines(
            (inner as { text: string }).text,
            chunk.offsetSec,
            chunk.durationSec,
            track,
            locale,
            chunk.rms
          )
        }
      } catch {
        // Not valid JSON; parse as plain/diarized text below
      }
    }

    return parseDiarizedOrPlainTextLines(
      text,
      chunk.offsetSec,
      chunk.durationSec,
      track,
      locale,
      chunk.rms
    )
  }

  private buildFormData(
    chunk: AudioChunk,
    config: AsrRequestConfig,
    params: OpenAiFormParams
  ): FormData {
    const form = new FormData()
    form.append(
      'file',
      new Blob([new Uint8Array(chunk.buffer)], { type: chunk.mimeType }),
      chunk.fileName
    )
    form.append('model', config.model.trim())

    if (params.includeTemperature) {
      form.append('temperature', '0')
    }

    if (params.format === 'verbose_json' || params.format === 'json') {
      form.append('response_format', params.format)
      if (params.format === 'verbose_json') {
        form.append('timestamp_granularities[]', 'segment')
      }
    }

    if (params.includeDiarize) {
      form.append('diarize', 'true')
    }

    const lang = config.language?.trim()
    if (lang && lang.toLowerCase() !== 'auto') {
      form.append('language', lang)
    }

    if (params.includePrompt) {
      const prompt = config.prompt?.trim()
      if (prompt) {
        form.append('prompt', prompt)
      }
    }

    return form
  }

  private computeRetryWaitMs(status: number, attempt: number, retryAfterHeader: string | null): number {
    const retryAfterMs = parseRetryAfterMs(retryAfterHeader)
    if (retryAfterMs !== null) {
      return retryAfterMs
    }
    const base = status === 429 ? this.rateLimitBaseDelayMs : this.baseRetryDelayMs
    const backoffMs = base * Math.pow(2, attempt - 1)
    const jitterMs = Math.round(Math.random() * Math.min(250, backoffMs * 0.25))
    return backoffMs + jitterMs
  }

  private computeTransient429WaitMs(retryIndex: number, retryAfterHeader: string | null): number {
    const retryAfterMs = parseRetryAfterMs(retryAfterHeader)
    if (retryAfterMs !== null) {
      return retryAfterMs
    }
    const rawScheduleMs =
      TRANSIENT_429_BACKOFF_SCHEDULE_MS[
        Math.min(retryIndex, TRANSIENT_429_BACKOFF_SCHEDULE_MS.length - 1)
      ]
    const scale = this.hasExplicitRateLimitBaseDelay
      ? this.rateLimitBaseDelayMs / 3_000
      : this.baseRetryDelayMs / DEFAULT_BASE_RETRY_DELAY_MS
    const scaledMs = Math.max(0, Math.round(rawScheduleMs * scale))
    if (scaledMs <= 0) {
      return 0
    }
    const jitterMs = Math.round(Math.random() * Math.min(250, scaledMs * 0.1))
    return scaledMs + jitterMs
  }

  private async requestWithRetry(options: {
    endpoint: string
    method: 'GET' | 'POST'
    headers: Record<string, string>
    buildBody?: () => FormData | string
    timeoutMs: number
    maxRetries: number
    externalSignal?: AbortSignal
    onRateLimit?: (retryAfterMs: number) => void
    waitForCooldown?: (signal: AbortSignal) => Promise<void>
    onStatus?: (info: AsrStatusUpdate) => void
    locale?: LocaleCode
    chunkName?: string
    errorLabel: string
  }): Promise<HttpTextResponse> {
    const {
      endpoint,
      method,
      headers,
      buildBody,
      timeoutMs,
      maxRetries,
      externalSignal,
      onRateLimit,
      waitForCooldown,
      onStatus,
      locale,
      chunkName,
      errorLabel
    } = options

    const isEn = locale === 'en-US'
    const safeEndpoint = formatSafeEndpointForLog(endpoint)
    const targetTag = chunkName ? `${chunkName} -> ${safeEndpoint}` : safeEndpoint
    const requestStartedAt = Date.now()
    const maxTimeoutRetries = Math.min(Math.max(0, maxRetries - 1), MAX_TIMEOUT_RETRIES)
    const max429Retries = maxRetries <= 1 ? 0 : Math.max(maxRetries - 1, MAX_TRANSIENT_429_RETRIES)
    const maxTotalAttempts = maxRetries + max429Retries + 2

    let lastError: unknown = null
    let regularFailures = 0
    let timeoutRetriesUsed = 0
    let transient429RetriesUsed = 0
    let totalAttempts = 0

    while (totalAttempts < maxTotalAttempts) {
      if (externalSignal?.aborted) {
        throw externalSignal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
      }
      totalAttempts++

      const attemptStartedAt = Date.now()
      const { signal, cleanup } = createCombinedSignal(externalSignal, timeoutMs)
      let responseStatus = 0
      let responseHeaders: Headers | null = null
      let responseOk = false
      let bodyText = ''

      try {
        const response = await this.fetchImpl(endpoint, {
          method,
          headers,
          body: buildBody ? buildBody() : undefined,
          signal
        })

        // CRITICAL: read body INSIDE the try block BEFORE cleanup() so slow/stalled body reads
        // are fully protected by the timeout timer and abort signal!
        bodyText = await readResponseTextAbortable(response, signal)
        responseStatus = response.status
        responseHeaders = response.headers
        responseOk = response.ok
      } catch (error) {
        const timedOut = !externalSignal?.aborted && (isTimeoutError(error) || isTimeoutError(signal.reason))
        if (externalSignal?.aborted || (isAbortError(error) && !timedOut)) {
          throw error
        }

        const effectiveErr = timedOut && isTimeoutError(signal.reason) ? signal.reason : error
        lastError = effectiveErr

        if (timedOut) {
          const attemptElapsedSec = Math.max(1, Math.round((Date.now() - attemptStartedAt) / 1000))
          const maxTimeoutAttempts = maxTimeoutRetries + 1
          if (timeoutRetriesUsed >= maxTimeoutRetries) {
            const totalElapsedSec = Math.max(1, Math.round((Date.now() - requestStartedAt) / 1000))
            const timeoutSec = Math.max(1, Math.round(timeoutMs / 1000))
            console.warn(
              '[meeting-relay:asr]',
              `${errorLabel} timed out (${targetTag}, total=${totalElapsedSec}s, timeout=${timeoutSec}s, retries=${timeoutRetriesUsed})`
            )
            const chunkSuffix = chunkName ? ` (${chunkName})` : ''
            const timeoutErr = new Error(
              `ASR 请求超时${chunkSuffix}：等待服务端响应已达 ${totalElapsedSec}s（单次超时 ${timeoutSec}s，已重试 ${timeoutRetriesUsed} 次），请检查服务端负载或网络连接。/ ASR request timed out after ${totalElapsedSec}s${chunkSuffix}.`
            )
            timeoutErr.name = 'TimeoutError'
            throw timeoutErr
          }
          timeoutRetriesUsed++
          const backoffMs = this.baseRetryDelayMs * Math.pow(2, timeoutRetriesUsed - 1)
          console.warn(
            '[meeting-relay:asr]',
            `${errorLabel} timed out after ${attemptElapsedSec}s (${targetTag}, attempt ${timeoutRetriesUsed}/${maxTimeoutAttempts}, retrying in ${backoffMs}ms)`
          )
          onStatus?.({
            phase: 'retrying',
            attempt: timeoutRetriesUsed + 1,
            maxAttempts: maxTimeoutAttempts,
            message: isEn
              ? `Request timed out after ${attemptElapsedSec}s, retrying (${timeoutRetriesUsed + 1}/${maxTimeoutAttempts})…`
              : `服务端响应超时（${attemptElapsedSec}s），正在第 ${timeoutRetriesUsed + 1}/${maxTimeoutAttempts} 次重试…`
          })
          await sleepAbortable(backoffMs, externalSignal)
          continue
        }

        regularFailures++
        const causeDetail = extractNetworkErrorCauseDetail(effectiveErr)
        if (regularFailures >= maxRetries) {
          console.warn(
            '[meeting-relay:asr]',
            `${errorLabel} network error exhausted retries (${targetTag}, attempt ${regularFailures}/${maxRetries}): ${causeDetail}`
          )
          throw createAsrNetworkError(effectiveErr, endpoint)
        }

        const backoffMs = this.baseRetryDelayMs * Math.pow(2, regularFailures - 1)
        console.warn(
          '[meeting-relay:asr]',
          `${errorLabel} network error (${targetTag}, attempt ${regularFailures}/${maxRetries}, retrying in ${backoffMs}ms): ${causeDetail}`
        )
        onStatus?.({
          phase: 'retrying',
          attempt: regularFailures + 1,
          maxAttempts: maxRetries,
          message: isEn
            ? `Network error (${causeDetail}), retrying (${regularFailures + 1}/${maxRetries})…`
            : `网络请求异常（${causeDetail}），正在第 ${regularFailures + 1}/${maxRetries} 次重试…`
        })
        await sleepAbortable(backoffMs, externalSignal)
        continue
      } finally {
        cleanup()
      }

      const requestId = extractRequestId(responseHeaders)

      if (responseStatus === 429) {
        const detail = extractApiErrorMessage(bodyText, 429)
        if (isFatalQuota429(detail)) {
          console.warn(
            '[meeting-relay:asr]',
            `${errorLabel} fatal quota/billing HTTP 429 (${targetTag}${requestId ? `, reqId=${requestId}` : ''}): ${sanitizeDiagnosticDetail(detail, 429) || detail}`
          )
          return {
            ok: responseOk,
            status: responseStatus,
            headers: responseHeaders ?? new Headers(),
            bodyText
          }
        }

        const waitMs = this.computeTransient429WaitMs(
          transient429RetriesUsed,
          responseHeaders?.get('retry-after') ?? null
        )
        onRateLimit?.(waitMs)
        if (transient429RetriesUsed >= max429Retries) {
          console.warn(
            '[meeting-relay:asr]',
            `${errorLabel} HTTP 429 exhausted retries (${targetTag}, retries=${transient429RetriesUsed}/${max429Retries}${requestId ? `, reqId=${requestId}` : ''})`
          )
          return {
            ok: responseOk,
            status: responseStatus,
            headers: responseHeaders ?? new Headers(),
            bodyText
          }
        }

        transient429RetriesUsed++
        const waitSec = Math.max(1, Math.round(waitMs / 1000))
        console.warn(
          '[meeting-relay:asr]',
          `${errorLabel} transient HTTP 429 (${targetTag}, retry ${transient429RetriesUsed}/${max429Retries}, wait ${waitMs}ms${requestId ? `, reqId=${requestId}` : ''})`
        )
        onStatus?.({
          phase: 'retrying',
          statusCode: 429,
          attempt: transient429RetriesUsed,
          maxAttempts: max429Retries,
          requestId,
          message: isEn
            ? `Server busy (HTTP 429), retry ${transient429RetriesUsed}/${max429Retries} in ~${waitSec}s…`
            : `服务端繁忙 (HTTP 429)，正在第 ${transient429RetriesUsed}/${max429Retries} 次重试（约 ${waitSec}s 后）…`
        })
        await sleepAbortable(waitMs, externalSignal)
        if (waitForCooldown) {
          await waitForCooldown(externalSignal ?? new AbortController().signal)
        }
        continue
      }

      if (!RETRYABLE_HTTP_STATUSES.has(responseStatus)) {
        return {
          ok: responseOk,
          status: responseStatus,
          headers: responseHeaders ?? new Headers(),
          bodyText
        }
      }

      const attemptElapsedMs = Date.now() - attemptStartedAt
      const rawServerDetail = extractApiErrorMessage(bodyText, responseStatus)
      const cleanServerDetail = sanitizeDiagnosticDetail(rawServerDetail, responseStatus)
      const shortServerDetail =
        cleanServerDetail.length > 48
          ? `${cleanServerDetail.slice(0, 48).trimEnd()}…`
          : cleanServerDetail

      // Fast-fail deterministic or slow (>= 20s) HTTP 500 internal crashes (e.g. 45s GPU VRAM
      // timeout, CUDA OOM, model RuntimeError) so the real server diagnostic surfaces immediately
      // instead of hanging 3 × 45s in silent retry loops.
      const isNonTransient500 =
        responseStatus === 500 &&
        (attemptElapsedMs >= 20_000 ||
          /timed out|runtimeerror|out of memory|cuda error|vram|model not found|not loaded/i.test(
            cleanServerDetail
          ))

      regularFailures++
      if (isNonTransient500 || regularFailures >= maxRetries) {
        console.warn(
          '[meeting-relay:asr]',
          `${errorLabel} HTTP ${responseStatus} ${isNonTransient500 ? 'fast-failed' : 'exhausted retries'} (${targetTag}, attempt ${regularFailures}/${maxRetries}, elapsed=${Math.round(attemptElapsedMs / 1000)}s${requestId ? `, reqId=${requestId}` : ''})${cleanServerDetail ? `: ${cleanServerDetail}` : ''}`
        )
        return {
          ok: responseOk,
          status: responseStatus,
          headers: responseHeaders ?? new Headers(),
          bodyText
        }
      }

      const waitMs = this.computeRetryWaitMs(
        responseStatus,
        regularFailures,
        responseHeaders?.get('retry-after') ?? null
      )
      console.warn(
        '[meeting-relay:asr]',
        `${errorLabel} HTTP ${responseStatus} (${targetTag}, attempt ${regularFailures}/${maxRetries}, retry in ${waitMs}ms${requestId ? `, reqId=${requestId}` : ''})${cleanServerDetail ? `: ${cleanServerDetail}` : ''}`
      )
      const detailSuffixEn = shortServerDetail ? ` (${shortServerDetail})` : ''
      const detailSuffixZh = shortServerDetail ? `：${shortServerDetail}` : ''
      onStatus?.({
        phase: 'retrying',
        statusCode: responseStatus,
        attempt: regularFailures + 1,
        maxAttempts: maxRetries,
        requestId,
        message: isEn
          ? `Server returned HTTP ${responseStatus}${detailSuffixEn}, retrying (${regularFailures + 1}/${maxRetries})…`
          : `服务端返回 HTTP ${responseStatus}${detailSuffixZh}，正在第 ${regularFailures + 1}/${maxRetries} 次重试…`
      })
      await sleepAbortable(waitMs, externalSignal)
    }

    throw lastError instanceof Error
      ? createAsrNetworkError(lastError, endpoint)
      : new Error(`${errorLabel} failed after retries`)
  }

  private async getTextWithRetry(
    endpoint: string,
    headers: Record<string, string>,
    timeoutMs: number,
    maxRetries: number,
    externalSignal?: AbortSignal,
    onRateLimit?: (retryAfterMs: number) => void,
    onStatus?: (info: AsrStatusUpdate) => void,
    locale?: LocaleCode,
    chunkName?: string,
    waitForCooldown?: (signal: AbortSignal) => Promise<void>
  ): Promise<HttpTextResponse> {
    return this.requestWithRetry({
      endpoint,
      method: 'GET',
      headers,
      timeoutMs,
      maxRetries,
      externalSignal,
      onRateLimit,
      waitForCooldown,
      onStatus,
      locale,
      chunkName,
      errorLabel: 'ASR GET request'
    })
  }

  private async postJsonWithRetry(
    endpoint: string,
    headers: Record<string, string>,
    body: string,
    timeoutMs: number,
    maxRetries: number,
    externalSignal?: AbortSignal,
    onRateLimit?: (retryAfterMs: number) => void,
    onStatus?: (info: AsrStatusUpdate) => void,
    locale?: LocaleCode,
    chunkName?: string,
    waitForCooldown?: (signal: AbortSignal) => Promise<void>
  ): Promise<HttpTextResponse> {
    return this.requestWithRetry({
      endpoint,
      method: 'POST',
      headers,
      buildBody: () => body,
      timeoutMs,
      maxRetries,
      externalSignal,
      onRateLimit,
      waitForCooldown,
      onStatus,
      locale,
      chunkName,
      errorLabel: 'Gemini ASR request'
    })
  }

  private async postFormDataWithRetry(
    endpoint: string,
    headers: Record<string, string>,
    buildForm: () => FormData,
    timeoutMs: number,
    maxRetries: number,
    externalSignal?: AbortSignal,
    onRateLimit?: (retryAfterMs: number) => void,
    onStatus?: (info: AsrStatusUpdate) => void,
    locale?: LocaleCode,
    chunkName?: string,
    errorLabel = 'ASR multipart request',
    waitForCooldown?: (signal: AbortSignal) => Promise<void>
  ): Promise<HttpTextResponse> {
    return this.requestWithRetry({
      endpoint,
      method: 'POST',
      headers,
      buildBody: buildForm,
      timeoutMs,
      maxRetries,
      externalSignal,
      onRateLimit,
      waitForCooldown,
      onStatus,
      locale,
      chunkName,
      errorLabel
    })
  }

  private async postMultipartWithRetry(
    endpoint: string,
    chunk: AudioChunk,
    config: AsrRequestConfig,
    params: OpenAiFormParams
  ): Promise<HttpTextResponse> {
    const maxRetries = Math.max(1, config.maxRetries ?? DEFAULT_MAX_RETRIES)
    const timeoutMs = config.timeoutMs ?? computeAdaptiveSyncTimeoutMs(chunk.durationSec)
    const headers = buildAuthHeaders(config.apiKey, config.customHeaders)

    return this.postFormDataWithRetry(
      endpoint,
      headers,
      () => this.buildFormData(chunk, config, params),
      timeoutMs,
      maxRetries,
      config.signal,
      config.onRateLimit,
      config.onStatus,
      config.locale,
      chunk.fileName,
      'ASR multipart request',
      config.waitForCooldown
    )
  }

  private parseTranscriptionPayload(
    rawBody: string,
    _format: 'verbose_json' | 'json',
    chunk: AudioChunk,
    track: AudioTrackType,
    locale: LocaleCode = 'zh-CN'
  ): RawAsrSegment[] {
    const trimmed = rawBody.trim()
    if (!trimmed) {
      return []
    }

    let parsed: WhisperResponseJson | null = null
    try {
      const rawParsed: unknown = JSON.parse(trimmed)
      if (rawParsed && typeof rawParsed === 'object' && !Array.isArray(rawParsed)) {
        parsed = rawParsed as WhisperResponseJson
      }
    } catch {
      // Some non-standard local whisper endpoints may return plain text
      return [
        {
          startSec: chunk.offsetSec,
          endSec: Number((chunk.offsetSec + chunk.durationSec).toFixed(3)),
          track,
          text: trimmed,
          rms: chunk.rms
        }
      ]
    }

    if (parsed && Array.isArray(parsed.segments) && parsed.segments.length > 0) {
      const results = parseSegmentsArray(
        parsed.segments,
        chunk.offsetSec,
        chunk.durationSec,
        track,
        locale,
        chunk.rms
      )
      if (results.length > 0) {
        return results
      }
    }

    if (parsed && Array.isArray(parsed.words) && parsed.words.length > 0) {
      const grouped = parseWordsArray(parsed.words, chunk.offsetSec, track, locale, chunk.rms)
      if (grouped.length > 0) {
        return grouped
      }
    }

    const fullText =
      typeof parsed?.text === 'string' && parsed.text.trim()
        ? parsed.text.trim()
        : typeof parsed?.markdown === 'string' && parsed.markdown.trim()
          ? parsed.markdown.trim()
          : ''
    if (!fullText) {
      return []
    }

    return [
      {
        startSec: chunk.offsetSec,
        endSec: Number((chunk.offsetSec + chunk.durationSec).toFixed(3)),
        track,
        text: fullText,
        rms: chunk.rms
      }
    ]
  }
}

function extractNestedDataObject(
  body: Record<string, unknown>
): Record<string, unknown> | undefined {
  return body.data && typeof body.data === 'object' && !Array.isArray(body.data)
    ? (body.data as Record<string, unknown>)
    : undefined
}

function normalizeAsyncStatus(body: Record<string, unknown>): string {
  const dataObj = extractNestedDataObject(body)
  const raw = body.status ?? body.state ?? dataObj?.status ?? dataObj?.state ?? ''
  return typeof raw === 'string' ? raw.trim().toLowerCase() : String(raw ?? '').trim().toLowerCase()
}

function normalizeAsyncStage(
  body: Record<string, unknown>,
  normalizedStatus: string
): string | undefined {
  const dataObj = extractNestedDataObject(body)
  const rawStage = body.stage ?? dataObj?.stage
  if (typeof rawStage === 'string' && rawStage.trim()) {
    return rawStage.trim().toLowerCase()
  }
  return normalizedStatus || undefined
}

function extractAsyncProgress(body: Record<string, unknown>): number | undefined {
  const dataObj = extractNestedDataObject(body)
  return normalizeUpstreamProgress(body.progress ?? dataObj?.progress)
}

function extractAsyncMessage(body: Record<string, unknown>): string | undefined {
  const dataObj = extractNestedDataObject(body)
  const candidates = [body.message, body.detail, dataObj?.message, dataObj?.detail]
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) {
      return c.trim()
    }
  }
  return undefined
}

function normalizeUpstreamProgress(val: unknown): number | undefined {
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    return undefined
  }
  if (val < 0) return 0
  if (val > 1) {
    return Math.min(1, val / 100)
  }
  return val
}

function extractAsyncJobError(body: Record<string, unknown>): string {
  const dataObj = extractNestedDataObject(body)
  const errCandidates = [body.error, dataObj?.error]
  for (const errField of errCandidates) {
    if (typeof errField === 'string' && errField.trim()) {
      return errField.trim()
    }
    if (errField && typeof errField === 'object') {
      const obj = errField as { message?: unknown; detail?: unknown }
      if (typeof obj.message === 'string' && obj.message.trim()) return obj.message.trim()
      if (typeof obj.detail === 'string' && obj.detail.trim()) return obj.detail.trim()
    }
  }
  const msgCandidates = [body.message, body.detail, dataObj?.message, dataObj?.detail]
  for (const m of msgCandidates) {
    if (typeof m === 'string' && m.trim()) return m.trim()
  }
  return 'Unknown upstream error'
}

function scoreAsrModelOrder(id: string, protocol: AsrProtocolType): number {
  const lower = id.toLowerCase()
  if (lower === 'gemini-transcribe-1') return 0
  if (lower.includes('qwen3-asr') || lower.includes('qwen-asr')) return 1
  if (lower.includes('transcribe')) return 1
  if (
    lower.includes('paraformer') ||
    lower.includes('funasr') ||
    lower.includes('sensevoice') ||
    lower.includes('whisper')
  ) {
    return 2
  }
  if (protocol === 'gemini') {
    if (lower.includes('flash') && !lower.includes('image') && !lower.includes('tts')) return 2
    if (lower.includes('pro') && !lower.includes('image')) return 3
    return 4
  }
  if (lower.includes('asr') || lower.includes('speech') || lower.includes('stt')) {
    return 3
  }
  return 5
}

export function parseAsrModelListResponse(rawBody: string, protocol: AsrProtocolType): ModelOption[] {
  const parsed = JSON.parse(rawBody) as {
    models?: Array<{
      name?: string
      id?: string
      displayName?: string
      description?: string
      supportedGenerationMethods?: string[]
    }>
    data?: Array<{
      id?: string
      name?: string
      display_name?: string
      displayName?: string
    }>
  }

  const seen = new Set<string>()
  const out: ModelOption[] = []

  const pushModel = (id: string, displayName?: string, description?: string): void => {
    const cleanId = protocol === 'gemini' ? normalizeGeminiModelId(id) : id.trim()
    if (!cleanId || seen.has(cleanId)) return
    if (protocol === 'gemini') {
      const lower = cleanId.toLowerCase()
      // Skip clearly non-transcription models from Google's catalog
      if (
        lower.includes('embedding') ||
        lower.includes('imagen') ||
        lower.includes('veo') ||
        lower.includes('lyria') ||
        lower.includes('aqa') ||
        lower.includes('tts') ||
        lower.includes('bison') ||
        lower.includes('gecko') ||
        lower.includes('robotics') ||
        lower.includes('image')
      ) {
        return
      }
    }
    seen.add(cleanId)
    out.push({
      id: cleanId,
      displayName: displayName?.trim() || undefined,
      description: description?.trim() || undefined
    })
  }

  if (Array.isArray(parsed.models)) {
    for (const m of parsed.models) {
      const id = m.name ?? m.id ?? ''
      if (id) pushModel(id, m.displayName, m.description)
    }
  }
  if (Array.isArray(parsed.data)) {
    for (const m of parsed.data) {
      const id = m.id ?? m.name ?? ''
      if (id) pushModel(id, m.displayName ?? m.display_name)
    }
  }

  out.sort((a, b) => {
    const sa = scoreAsrModelOrder(a.id, protocol)
    const sb = scoreAsrModelOrder(b.id, protocol)
    if (sa !== sb) return sa - sb
    return a.id.localeCompare(b.id)
  })

  return out
}
