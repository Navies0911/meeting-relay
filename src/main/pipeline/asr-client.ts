import type { AudioTrackType, ConnectionTestResult } from '@shared/types'
import type { RawAsrSegment } from './transcript-postprocess'
import { type AudioChunk, encodeWavPcm16 } from './wav-chunker'

export type FetchLike = typeof fetch

export interface AsrRequestConfig {
  baseUrl: string
  model: string
  apiKey?: string | null
  language?: string
  prompt?: string
  customHeaders?: Record<string, string>
  requestVerboseJson?: boolean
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
  baseUrl: string
  model: string
  apiKey?: string | null
  customHeaders?: Record<string, string>
  timeoutMs?: number
  signal?: AbortSignal
}

interface WhisperVerboseSegment {
  start?: number
  end?: number
  text?: string
  avg_logprob?: number
  no_speech_prob?: number
}

interface WhisperResponseJson {
  text?: string
  segments?: WhisperVerboseSegment[]
}

const RETRYABLE_HTTP_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504])
const DEFAULT_TIMEOUT_MS = 180_000
const DEFAULT_TEST_TIMEOUT_MS = 20_000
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
  customHeaders?: Record<string, string>
): Record<string, string> {
  const headers: Record<string, string> = {}
  let hasAuthHeader = false

  if (customHeaders) {
    for (const [k, v] of Object.entries(customHeaders)) {
      const key = k.trim()
      const val = v.trim()
      if (!key || !val) continue
      // Never manually set Content-Type for multipart FormData requests
      if (key.toLowerCase() === 'content-type') continue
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

function formatAsrHttpDiagnostic(status: number, detail: string): string {
  if (status === 401 || status === 403) {
    return `认证失败 (HTTP ${status})：请检查 ASR API Key 或请求头是否正确。/ Auth failed: check ASR API key.`
  }
  if (status === 404) {
    return `接口或模型不存在 (HTTP 404)：请检查 Base URL（应兼容 /audio/transcriptions）与 Model 名称。/ Endpoint or model not found.`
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
  // 0.5s 16kHz mono quiet sine tone (-36 dBFS) — valid, tiny (16 KB) WAV accepted by all Whisper/SenseVoice endpoints
  const sampleRate = 16000
  const numSamples = Math.floor(sampleRate * 0.5)
  const samples = new Float32Array(numSamples)
  for (let i = 0; i < numSamples; i++) {
    samples[i] = Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 0.015
  }
  return encodeWavPcm16(samples, sampleRate, 1)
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
    const endpoint = resolveAsrEndpoint(config.baseUrl)
    const wantVerbose = config.requestVerboseJson !== false

    const primaryFormat: 'verbose_json' | 'json' = wantVerbose ? 'verbose_json' : 'json'
    const result = await this.sendTranscriptionWithFallback(endpoint, chunk, config, primaryFormat)

    return this.parseTranscriptionPayload(result.body, result.format, chunk, track)
  }

  async testAsrConnection(options: AsrTestClientOptions): Promise<ConnectionTestResult> {
    const start = Date.now()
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

    const model = options.model.trim()
    if (!model) {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        message: '请填写 ASR 模型名称。/ ASR model name is required.'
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
        message: formatAsrHttpDiagnostic(response.status, detail),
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
      throw new Error(formatAsrHttpDiagnostic(fallbackResp.status, detail))
    }

    const detail = extractApiErrorMessage(errText, response.status)
    throw new Error(formatAsrHttpDiagnostic(response.status, detail))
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
