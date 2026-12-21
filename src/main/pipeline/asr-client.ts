import type {
  AsrProtocolType,
  AudioTrackType,
  ConnectionTestResult,
  LocaleCode,
  ModelListResult,
  ModelOption
} from '@shared/types'
import type { RawAsrSegment } from './transcript-postprocess'
import { type AudioChunk, encodeWavPcm16 } from './wav-chunker'

export type FetchLike = typeof fetch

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
  /** Request speaker diarization when supported by the model (e.g. gemini-transcribe-1). */
  enableDiarization?: boolean
  locale?: LocaleCode
  timeoutMs?: number
  maxRetries?: number
  signal?: AbortSignal
}

export interface AsrClientOptions {
  fetchImpl?: FetchLike
  /** Override base retry delay in ms (useful for fast deterministic unit tests). */
  baseRetryDelayMs?: number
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

interface WhisperVerboseSegment {
  start?: number
  end?: number
  text?: string
  speaker?: string
  avg_logprob?: number
  no_speech_prob?: number
}

interface WhisperResponseJson {
  text?: string
  segments?: WhisperVerboseSegment[]
}

interface GeminiWordAnnotation {
  startSec: number
  endSec: number
  text: string
  speaker?: string
}

const RETRYABLE_HTTP_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504])
const DEFAULT_TIMEOUT_MS = 180_000
const DEFAULT_TEST_TIMEOUT_MS = 25_000
const DEFAULT_MODELS_TIMEOUT_MS = 20_000
const DEFAULT_MAX_RETRIES = 3

/**
 * Resolves the OpenAI-compatible transcription endpoint.
 * Appends `/audio/transcriptions` unless the URL already ends with `/audio/transcriptions` or `/inference`.
 */
export function resolveAsrEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '')
  if (!trimmed) {
    throw new Error('ASR Base URL is required')
  }
  const lower = trimmed.toLowerCase()
  if (lower.endsWith('/audio/transcriptions') || lower.endsWith('/inference')) {
    return trimmed
  }
  return `${trimmed}/audio/transcriptions`
}

export function resolveOpenAiModelsEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '')
  if (!trimmed) {
    throw new Error('Base URL is required')
  }
  const stripped = trimmed
    .replace(/\/audio\/transcriptions$/i, '')
    .replace(/\/chat\/completions$/i, '')
    .replace(/\/inference$/i, '')
  if (stripped.toLowerCase().endsWith('/models')) {
    return stripped
  }
  return `${stripped}/models`
}

export function resolveGeminiApiBase(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '')
  if (!trimmed) {
    throw new Error('Gemini Base URL is required')
  }
  const stripped = trimmed
    .replace(/\/openai$/i, '')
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
    const host = parsed.hostname.toLowerCase()
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '0.0.0.0'
  } catch {
    return false
  }
}

export function isAbortError(error: unknown): boolean {
  if (!error) return false
  if (error instanceof DOMException && error.name === 'AbortError') return true
  if (error instanceof Error && error.name === 'AbortError') return true
  return false
}

function parseRetryAfterMs(headerValue: string | null): number | null {
  if (!headerValue) return null
  const trimmed = headerValue.trim()
  const numericSec = Number(trimmed)
  if (Number.isFinite(numericSec) && numericSec >= 0) {
    return Math.min(15_000, Math.round(numericSec * 1000))
  }
  const dateMs = Date.parse(trimmed)
  if (!Number.isNaN(dateMs)) {
    return Math.min(15_000, Math.max(0, dateMs - Date.now()))
  }
  return null
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('The operation was aborted.', 'AbortError'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new DOMException('The operation was aborted.', 'AbortError'))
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
      error?: { message?: string } | string
      message?: string
      detail?: string
    }
    if (typeof parsed.error === 'string' && parsed.error.trim()) {
      return parsed.error.trim()
    }
    if (
      parsed.error &&
      typeof parsed.error === 'object' &&
      typeof parsed.error.message === 'string' &&
      parsed.error.message.trim()
    ) {
      return parsed.error.message.trim()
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

function formatAsrHttpDiagnostic(
  status: number,
  detail: string,
  protocol: AsrProtocolType = 'openai'
): string {
  if (status === 401 || status === 403) {
    return `认证失败 (HTTP ${status})：请检查 ASR API Key 或请求头是否正确。/ Auth failed: check ASR API key.`
  }
  if (status === 404) {
    return protocol === 'gemini'
      ? `接口或模型不存在 (HTTP 404)：请检查 Gemini Base URL（如 https://generativelanguage.googleapis.com/v1beta 或自定义代理地址）与模型名称（如 gemini-transcribe-1）。/ Gemini endpoint or model not found.`
      : `接口或模型不存在 (HTTP 404)：请检查 Base URL（应兼容 /audio/transcriptions）与 Model 名称。/ Endpoint or model not found.`
  }
  if (status === 429) {
    return `请求限流或配额不足 (HTTP 429)：请稍后重试或检查账户余额。/ Rate limited or quota exceeded.`
  }
  if (status >= 500) {
    return `服务端异常 (HTTP ${status})：${detail}`
  }
  return `请求失败 (HTTP ${status})：${detail}`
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

function formatDiarizedSpeaker(raw: unknown, locale: LocaleCode = 'zh-CN'): string | undefined {
  if (raw === undefined || raw === null) return undefined
  const isEn = locale === 'en-US'
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const num = raw <= 0 ? raw + 1 : raw
    return isEn ? `Speaker ${num}` : `说话人 ${num}`
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return undefined
    const spkMatch = /^(?:spk|speaker)[\s:_-]*(\d+)$/i.exec(trimmed)
    if (spkMatch) {
      const n = Number(spkMatch[1])
      const displayNum = trimmed.toLowerCase().startsWith('spk') ? n + 1 : Math.max(1, n)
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
    const isPrevCjk = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af，。！？、；：（）【】《》“”‘’]/.test(prevChar)
    const isNextCjkOrPunct =
      /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af,.;:!?，。！？、；：)\]}'"）】》”’]/.test(nextChar)
    out += isPrevCjk || isNextCjkOrPunct ? tok : ` ${tok}`
  }
  return out.trim()
}

function groupGeminiWordAnnotations(
  words: GeminiWordAnnotation[],
  chunk: AudioChunk,
  track: AudioTrackType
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
      startSec: Number((chunk.offsetSec + Math.max(0, curStart)).toFixed(3)),
      endSec: Number((chunk.offsetSec + Math.max(curStart, curEnd)).toFixed(3)),
      track,
      speaker: curSpeaker,
      text,
      rms: chunk.rms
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
): GeminiWordAnnotation[] {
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

  const out: GeminiWordAnnotation[] = []
  for (const arr of rawArrays) {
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
        locale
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
  chunk: AudioChunk,
  track: AudioTrackType,
  locale: LocaleCode
): RawAsrSegment[] {
  const cleaned = rawText.trim()
  if (!cleaned) return []

  const lines = cleaned
    .split(/\r?\n+/)
    .map((l) => l.trim())
    .filter(Boolean)

  const parsedLines: Array<{ startSec?: number; speaker?: string; text: string }> = []
  let hasStructuredLine = false

  for (const line of lines) {
    // Match optional leading [MM:SS] or [HH:MM:SS], optional speaker label (Speaker 1:, spk:0:, 说话人 1：)
    const match =
      /^(?:\[(\d{1,2}:\d{2}(?::\d{2})?)\]\s*)?(?:((?:speaker|spk|说话人|发言人)[\s:_-]*\d+)\s*[:：]\s*)?(.+)$/i.exec(
        line
      )
    if (!match) continue
    const ts = match[1] ? parseSecondsValue(match[1]) : null
    const spk = match[2] ? formatDiarizedSpeaker(match[2], locale) : undefined
    const body = match[3].trim()
    if (!body) continue
    if (ts !== null || spk !== undefined) {
      hasStructuredLine = true
    }
    parsedLines.push({
      startSec: ts ?? undefined,
      speaker: spk,
      text: body
    })
  }

  if (!hasStructuredLine || parsedLines.length <= 1) {
    const first = parsedLines[0]
    return [
      {
        startSec: chunk.offsetSec,
        endSec: Number((chunk.offsetSec + chunk.durationSec).toFixed(3)),
        track,
        speaker: first?.speaker,
        text: first ? first.text : cleaned,
        rms: chunk.rms
      }
    ]
  }

  // Distribute timestamps proportionally when inline timestamps are absent
  const totalChars = parsedLines.reduce((acc, l) => acc + Math.max(1, l.text.length), 0)
  let charCursor = 0
  return parsedLines.map((line, idx) => {
    const fallbackStart = (charCursor / Math.max(1, totalChars)) * chunk.durationSec
    charCursor += Math.max(1, line.text.length)
    const fallbackEnd = (charCursor / Math.max(1, totalChars)) * chunk.durationSec
    const localStart = line.startSec !== undefined ? line.startSec : fallbackStart
    const nextLineStart = parsedLines[idx + 1]?.startSec
    const localEnd =
      nextLineStart !== undefined && nextLineStart > localStart
        ? nextLineStart
        : Math.max(localStart + 0.5, fallbackEnd)

    return {
      startSec: Number((chunk.offsetSec + Math.min(chunk.durationSec, localStart)).toFixed(3)),
      endSec: Number((chunk.offsetSec + Math.min(chunk.durationSec, Math.max(localStart, localEnd))).toFixed(3)),
      track,
      speaker: line.speaker,
      text: line.text,
      rms: chunk.rms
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

export class AsrClient {
  private readonly fetchImpl: FetchLike
  private readonly baseRetryDelayMs: number

  constructor(options?: AsrClientOptions) {
    this.fetchImpl = options?.fetchImpl ?? globalThis.fetch
    this.baseRetryDelayMs = options?.baseRetryDelayMs ?? 800
  }

  async transcribeChunk(
    chunk: AudioChunk,
    track: AudioTrackType,
    config: AsrRequestConfig
  ): Promise<RawAsrSegment[]> {
    const protocol: AsrProtocolType = config.protocol ?? 'openai'
    if (protocol === 'gemini') {
      return this.transcribeGeminiChunk(chunk, track, config)
    }

    const endpoint = resolveAsrEndpoint(config.baseUrl)
    const wantVerbose = config.requestVerboseJson !== false

    const primaryFormat: 'verbose_json' | 'json' = wantVerbose ? 'verbose_json' : 'json'
    const result = await this.sendTranscriptionWithFallback(endpoint, chunk, config, primaryFormat)

    return this.parseTranscriptionPayload(result.body, result.format, chunk, track)
  }

  async listModels(options: AsrModelListClientOptions): Promise<ModelListResult> {
    const protocol: AsrProtocolType = options.protocol ?? 'openai'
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
      const bodyText = await response.text()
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
      const errMsg = error instanceof Error ? error.message : String(error)
      return {
        ok: false,
        models: [],
        message: `拉取模型列表失败：${errMsg}`
      }
    } finally {
      cleanup()
    }
  }

  async testAsrConnection(options: AsrTestClientOptions): Promise<ConnectionTestResult> {
    const start = Date.now()
    const protocol: AsrProtocolType = options.protocol ?? 'openai'
    const model = options.model.trim()
    if (!model) {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        message: '请填写 ASR 模型名称。/ ASR model name is required.'
      }
    }

    if (protocol === 'gemini') {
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

      const latencyMs = Date.now() - start
      const bodyText = await response.text()

      if (response.ok) {
        return {
          ok: true,
          latencyMs,
          statusCode: response.status,
          message: `连接成功 (${latencyMs} ms) · 模型 ${model} 可正常响应。/ Connected (${latencyMs} ms).`
        }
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
      const errMsg = error instanceof Error ? error.message : String(error)
      const isTimeout =
        (error instanceof DOMException && error.name === 'TimeoutError') ||
        errMsg.toLowerCase().includes('timeout')
      return {
        ok: false,
        latencyMs,
        message: isTimeout
          ? `连接超时 (${latencyMs} ms)：请检查网络代理或目标服务地址。/ Request timed out.`
          : `网络请求失败：无法连接到 ${endpoint}。/ Network error: ${errMsg}`,
        detail: errMsg
      }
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

      const latencyMs = Date.now() - start
      return {
        ok: true,
        latencyMs,
        statusCode: 200,
        message: `连接成功 (${latencyMs} ms) · Gemini 模型 ${cleanModel} 可正常响应。/ Connected (${latencyMs} ms).`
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

      // Build progressive attempts so official API constraints (e.g. custom_vocabulary vs timestamps/diarization)
      // or custom proxy quirks degrade smoothly without ever crashing with HTTP 400.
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
          config.signal
        )
        const bodyText = await resp.text()
        if (resp.ok) {
          return this.parseGeminiTranscriptionPayload(bodyText, chunk, track, locale)
        }

        lastStatus = resp.status
        lastErrText = bodyText

        // Custom Gemini proxy might only support `:generateContent`, not `/interactions`
        if (resp.status === 404 || resp.status === 405 || resp.status === 501) {
          fallbackToGenerateContent = true
          break
        }
        // Only retry simplified payload on HTTP 400 / 422 argument rejection
        if (resp.status !== 400 && resp.status !== 422) {
          break
        }
      }

      if (!fallbackToGenerateContent) {
        const detail = extractApiErrorMessage(lastErrText, lastStatus)
        throw new Error(formatAsrHttpDiagnostic(lastStatus, detail, 'gemini'))
      }
    }

    // Standard multimodal Gemini `:generateContent` path (gemini-3.8-flash, gemini-2.5-flash, gemini-2.5-pro,
    // or fallback for proxies without `/interactions`)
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
      config.signal
    )

    if (response.ok) {
      const bodyText = await response.text()
      return this.parseGeminiTranscriptionPayload(bodyText, chunk, track, locale)
    }

    const errText = await response.text()
    // Fallback without responseMimeType if a model/proxy rejects JSON mode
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
        config.signal
      )
      const fallbackText = await fallbackResp.text()
      if (fallbackResp.ok) {
        return this.parseGeminiTranscriptionPayload(fallbackText, chunk, track, locale)
      }
      const fbDetail = extractApiErrorMessage(fallbackText, fallbackResp.status)
      throw new Error(formatAsrHttpDiagnostic(fallbackResp.status, fbDetail, 'gemini'))
    }

    const detail = extractApiErrorMessage(errText, response.status)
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
      return parseDiarizedOrPlainTextLines(trimmed, chunk, track, locale)
    }

    if (!parsed) {
      return []
    }

    // 1. Prefer word-level / segment-level annotations from gemini-transcribe-1
    const wordAnnotations = extractGeminiWordAnnotations(parsed, locale)
    if (wordAnnotations.length > 0) {
      return groupGeminiWordAnnotations(wordAnnotations, chunk, track)
    }

    // 2. Direct segments array if returned by proxy
    if (Array.isArray(parsed.segments) && parsed.segments.length > 0) {
      return this.parseTranscriptionPayload(trimmed, 'verbose_json', chunk, track)
    }

    // 3. Extract text from Interactions API (`output_text` / `outputs`) or `generateContent` (`candidates`)
    const text = extractGeminiResponseText(parsed)
    if (!text) {
      return []
    }

    // Check if the extracted text is structured JSON (from multimodal Gemini prompt)
    const strippedFences = text
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim()

    if (strippedFences.startsWith('[') || strippedFences.startsWith('{')) {
      try {
        const inner: unknown = JSON.parse(strippedFences)
        const arr = Array.isArray(inner)
          ? inner
          : inner && typeof inner === 'object' && Array.isArray((inner as { segments?: unknown[] }).segments)
            ? (inner as { segments: unknown[] }).segments
            : null

        if (arr) {
          const structured: RawAsrSegment[] = []
          for (const item of arr) {
            if (!item || typeof item !== 'object') continue
            const rec = item as Record<string, unknown>
            const segText = typeof rec.text === 'string' ? rec.text.trim() : ''
            if (!segText) continue
            const localStart = parseSecondsValue(rec.start ?? rec.startSec ?? rec.start_time) ?? 0
            const localEnd =
              parseSecondsValue(rec.end ?? rec.endSec ?? rec.end_time) ??
              Math.max(localStart, chunk.durationSec)
            const speaker = formatDiarizedSpeaker(rec.speaker ?? rec.speaker_tag, locale)
            structured.push({
              startSec: Number((chunk.offsetSec + localStart).toFixed(3)),
              endSec: Number((chunk.offsetSec + Math.max(localStart, localEnd)).toFixed(3)),
              track,
              speaker,
              text: segText,
              rms: chunk.rms
            })
          }
          return structured
        }

        if (
          inner &&
          typeof inner === 'object' &&
          typeof (inner as { text?: unknown }).text === 'string'
        ) {
          return parseDiarizedOrPlainTextLines(
            (inner as { text: string }).text,
            chunk,
            track,
            locale
          )
        }
      } catch {
        // Not valid JSON; parse as plain/diarized text below
      }
    }

    return parseDiarizedOrPlainTextLines(text, chunk, track, locale)
  }

  private async sendTranscriptionWithFallback(
    endpoint: string,
    chunk: AudioChunk,
    config: AsrRequestConfig,
    format: 'verbose_json' | 'json'
  ): Promise<{ body: string; format: 'verbose_json' | 'json' }> {
    const response = await this.postMultipartWithRetry(endpoint, chunk, config, format)

    if (response.ok) {
      const body = await response.text()
      return { body, format }
    }

    const errText = await response.text()

    // Automatic fallback from `verbose_json` to `json` on HTTP 400/422
    if (format === 'verbose_json' && (response.status === 400 || response.status === 422)) {
      const fallbackResp = await this.postMultipartWithRetry(endpoint, chunk, config, 'json')
      if (fallbackResp.ok) {
        const fallbackBody = await fallbackResp.text()
        return { body: fallbackBody, format: 'json' }
      }
      const fallbackErrText = await fallbackResp.text()
      const detail = extractApiErrorMessage(fallbackErrText, fallbackResp.status)
      throw new Error(formatAsrHttpDiagnostic(fallbackResp.status, detail, 'openai'))
    }

    const detail = extractApiErrorMessage(errText, response.status)
    throw new Error(formatAsrHttpDiagnostic(response.status, detail, 'openai'))
  }

  private buildFormData(
    chunk: AudioChunk,
    config: AsrRequestConfig,
    format: 'verbose_json' | 'json'
  ): FormData {
    const form = new FormData()
    form.append(
      'file',
      new Blob([new Uint8Array(chunk.buffer)], { type: chunk.mimeType }),
      chunk.fileName
    )
    form.append('model', config.model.trim())
    form.append('temperature', '0')
    form.append('response_format', format)

    if (format === 'verbose_json') {
      form.append('timestamp_granularities[]', 'segment')
    }

    const lang = config.language?.trim()
    if (lang && lang.toLowerCase() !== 'auto') {
      form.append('language', lang)
    }

    const prompt = config.prompt?.trim()
    if (prompt) {
      form.append('prompt', prompt)
    }

    return form
  }

  private async postJsonWithRetry(
    endpoint: string,
    headers: Record<string, string>,
    body: string,
    timeoutMs: number,
    maxRetries: number,
    externalSignal?: AbortSignal
  ): Promise<Response> {
    let lastError: unknown = null

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      if (externalSignal?.aborted) {
        throw new DOMException('The operation was aborted.', 'AbortError')
      }

      const { signal, cleanup } = createCombinedSignal(externalSignal, timeoutMs)
      try {
        const response = await this.fetchImpl(endpoint, {
          method: 'POST',
          headers,
          body,
          signal
        })

        cleanup()

        if (!RETRYABLE_HTTP_STATUSES.has(response.status) || attempt === maxRetries) {
          return response
        }

        const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'))
        const backoffMs = this.baseRetryDelayMs * Math.pow(2, attempt - 1)
        const jitterMs = Math.round(Math.random() * Math.min(250, backoffMs * 0.25))
        await response.text().catch(() => undefined)
        await sleepAbortable(retryAfterMs ?? backoffMs + jitterMs, externalSignal)
      } catch (error) {
        cleanup()
        if (externalSignal?.aborted || isAbortError(error)) {
          throw error
        }
        lastError = error
        if (attempt === maxRetries) {
          throw error
        }
        const backoffMs = this.baseRetryDelayMs * Math.pow(2, attempt - 1)
        await sleepAbortable(backoffMs, externalSignal)
      }
    }

    throw lastError instanceof Error ? lastError : new Error('Gemini ASR request failed after retries')
  }

  private async postMultipartWithRetry(
    endpoint: string,
    chunk: AudioChunk,
    config: AsrRequestConfig,
    format: 'verbose_json' | 'json'
  ): Promise<Response> {
    const maxRetries = Math.max(1, config.maxRetries ?? DEFAULT_MAX_RETRIES)
    const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const headers = buildAuthHeaders(config.apiKey, config.customHeaders)

    let lastError: unknown = null

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      if (config.signal?.aborted) {
        throw new DOMException('The operation was aborted.', 'AbortError')
      }

      const form = this.buildFormData(chunk, config, format)
      const { signal, cleanup } = createCombinedSignal(config.signal, timeoutMs)

      try {
        const response = await this.fetchImpl(endpoint, {
          method: 'POST',
          headers,
          body: form,
          signal
        })

        cleanup()

        if (!RETRYABLE_HTTP_STATUSES.has(response.status) || attempt === maxRetries) {
          return response
        }

        const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'))
        const backoffMs = this.baseRetryDelayMs * Math.pow(2, attempt - 1)
        const jitterMs = Math.round(Math.random() * Math.min(250, backoffMs * 0.25))
        // Drain body so underlying socket can be reused
        await response.text().catch(() => undefined)
        await sleepAbortable(retryAfterMs ?? backoffMs + jitterMs, config.signal)
      } catch (error) {
        cleanup()
        if (config.signal?.aborted || isAbortError(error)) {
          throw error
        }
        lastError = error
        if (attempt === maxRetries) {
          throw error
        }
        const backoffMs = this.baseRetryDelayMs * Math.pow(2, attempt - 1)
        await sleepAbortable(backoffMs, config.signal)
      }
    }

    throw lastError instanceof Error ? lastError : new Error('ASR request failed after retries')
  }

  private parseTranscriptionPayload(
    rawBody: string,
    format: 'verbose_json' | 'json',
    chunk: AudioChunk,
    track: AudioTrackType
  ): RawAsrSegment[] {
    const trimmed = rawBody.trim()
    if (!trimmed) {
      return []
    }

    let parsed: WhisperResponseJson | null = null
    try {
      parsed = JSON.parse(trimmed) as WhisperResponseJson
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

    if (
      format === 'verbose_json' &&
      parsed &&
      Array.isArray(parsed.segments) &&
      parsed.segments.length > 0
    ) {
      const results: RawAsrSegment[] = []
      for (const seg of parsed.segments) {
        const text = typeof seg.text === 'string' ? seg.text.trim() : ''
        if (!text) continue
        // Filter very high no_speech_prob tiny noise fragments
        if (typeof seg.no_speech_prob === 'number' && seg.no_speech_prob > 0.92 && text.length < 6) {
          continue
        }
        const localStart = typeof seg.start === 'number' && Number.isFinite(seg.start) ? Math.max(0, seg.start) : 0
        const localEnd =
          typeof seg.end === 'number' && Number.isFinite(seg.end)
            ? Math.max(localStart, seg.end)
            : Math.max(localStart, chunk.durationSec)

        const confidence =
          typeof seg.avg_logprob === 'number' && Number.isFinite(seg.avg_logprob)
            ? Math.max(0, Math.min(1, Math.exp(seg.avg_logprob)))
            : undefined

        results.push({
          startSec: Number((chunk.offsetSec + localStart).toFixed(3)),
          endSec: Number((chunk.offsetSec + localEnd).toFixed(3)),
          track,
          speaker: typeof seg.speaker === 'string' && seg.speaker.trim() ? seg.speaker.trim() : undefined,
          text,
          confidence,
          rms: chunk.rms
        })
      }

      if (results.length > 0) {
        return results
      }
    }

    const fullText = typeof parsed?.text === 'string' ? parsed.text.trim() : ''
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

function scoreAsrModelOrder(id: string, protocol: AsrProtocolType): number {
  const lower = id.toLowerCase()
  if (lower === 'gemini-transcribe-1') return 0
  if (lower.includes('transcribe')) return 1
  if (protocol === 'gemini') {
    if (lower.includes('flash') && !lower.includes('image') && !lower.includes('tts')) return 2
    if (lower.includes('pro') && !lower.includes('image')) return 3
    return 4
  }
  if (lower.includes('whisper') || lower.includes('sensevoice') || lower.includes('asr') || lower.includes('speech')) {
    return 2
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
