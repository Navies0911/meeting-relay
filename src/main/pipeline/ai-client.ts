import type { AiProviderType, ConnectionTestResult } from '@shared/types'
import { type FetchLike, isAbortError } from './asr-client'

export interface AiChatRequest {
  provider: AiProviderType
  baseUrl: string
  model: string
  apiKey?: string | null
  systemPrompt: string
  userPrompt: string
  temperature?: number
  maxTokens?: number
  customHeaders?: Record<string, string>
  timeoutMs?: number
  maxRetries?: number
  signal?: AbortSignal
}

export interface AiStreamCallbacks {
  onDelta?: (delta: string, accumulated: string) => void
}

export interface AiTestClientOptions {
  provider: AiProviderType
  baseUrl: string
  model: string
  apiKey?: string | null
  customHeaders?: Record<string, string>
  timeoutMs?: number
  signal?: AbortSignal
}

export interface AiClientOptions {
  fetchImpl?: FetchLike
  baseRetryDelayMs?: number
}

const RETRYABLE_HTTP_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504])
const DEFAULT_TIMEOUT_MS = 180_000
const DEFAULT_TEST_TIMEOUT_MS = 20_000
const DEFAULT_MAX_RETRIES = 3
const ANTHROPIC_API_VERSION = '2023-06-01'

export function resolveOpenAiChatEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '')
  if (!trimmed) {
    throw new Error('AI Base URL is required')
  }
  if (trimmed.toLowerCase().endsWith('/chat/completions')) {
    return trimmed
  }
  return `${trimmed}/chat/completions`
}

export function resolveAnthropicMessagesEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '')
  if (!trimmed) {
    throw new Error('Anthropic Base URL is required')
  }
  const lower = trimmed.toLowerCase()
  if (lower.endsWith('/messages')) {
    return trimmed
  }
  if (lower.endsWith('/v1')) {
    return `${trimmed}/messages`
  }
  return `${trimmed}/v1/messages`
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

function extractApiError(rawBody: string, status: number): string {
  const trimmed = rawBody.trim()
  if (!trimmed) return `HTTP ${status}`
  try {
    const parsed = JSON.parse(trimmed) as {
      error?: { message?: string; type?: string } | string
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
    // Plain text body
  }
  return trimmed.length > 300 ? `${trimmed.slice(0, 300)}…` : trimmed
}

function formatAiHttpDiagnostic(status: number, detail: string): string {
  if (status === 401 || status === 403) {
    return `认证失败 (HTTP ${status})：请检查 AI API Key 是否正确。/ Auth failed: check AI API key.`
  }
  if (status === 404) {
    return `接口或模型不存在 (HTTP 404)：请检查 Base URL 与 Model 名称。/ Endpoint or model not found.`
  }
  if (status === 429) {
    return `请求限流或配额不足 (HTTP 429)：${detail}`
  }
  if (status >= 500) {
    return `AI 服务端异常 (HTTP ${status})：${detail}`
  }
  return `AI 请求失败 (HTTP ${status})：${detail}`
}

function buildProviderRequest(
  req: AiChatRequest,
  stream: boolean
): { endpoint: string; headers: Record<string, string>; body: string } {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json'
  }

  let hasAuth = false
  let hasApiKeyHeader = false
  let hasAnthropicVersion = false

  if (req.customHeaders) {
    for (const [k, v] of Object.entries(req.customHeaders)) {
      const key = k.trim()
      const val = v.trim()
      if (!key || !val) continue
      const lower = key.toLowerCase()
      if (lower === 'authorization') hasAuth = true
      if (lower === 'x-api-key') hasApiKeyHeader = true
      if (lower === 'anthropic-version') hasAnthropicVersion = true
      headers[key] = val
    }
  }

  const trimmedKey = req.apiKey?.trim()
  const maxTokens = Math.max(16, Math.round(req.maxTokens ?? 4096))
  const temperature =
    req.temperature !== undefined && Number.isFinite(req.temperature)
      ? Math.min(2, Math.max(0, req.temperature))
      : 0.3

  if (req.provider === 'anthropic') {
    const endpoint = resolveAnthropicMessagesEndpoint(req.baseUrl)
    if (trimmedKey && !hasApiKeyHeader) {
      headers['x-api-key'] = trimmedKey
    }
    if (!hasAnthropicVersion) {
      headers['anthropic-version'] = ANTHROPIC_API_VERSION
    }
    const payload: Record<string, unknown> = {
      model: req.model.trim(),
      max_tokens: maxTokens,
      temperature: Math.min(1, temperature),
      stream,
      messages: [{ role: 'user', content: req.userPrompt }]
    }
    if (req.systemPrompt.trim()) {
      payload.system = req.systemPrompt
    }
    return { endpoint, headers, body: JSON.stringify(payload) }
  }

  // OpenAI-compatible `/chat/completions`
  const endpoint = resolveOpenAiChatEndpoint(req.baseUrl)
  if (trimmedKey && !hasAuth) {
    headers.Authorization = `Bearer ${trimmedKey}`
  }

  const messages: Array<{ role: string; content: string }> = []
  if (req.systemPrompt.trim()) {
    messages.push({ role: 'system', content: req.systemPrompt })
  }
  messages.push({ role: 'user', content: req.userPrompt })

  const payload = {
    model: req.model.trim(),
    messages,
    temperature,
    max_tokens: maxTokens,
    stream
  }

  return { endpoint, headers, body: JSON.stringify(payload) }
}

function extractNonStreamingContent(provider: AiProviderType, rawJson: string): string {
  const parsed = JSON.parse(rawJson) as Record<string, unknown>
  if (provider === 'anthropic') {
    const contentBlocks = parsed.content
    if (Array.isArray(contentBlocks)) {
      return contentBlocks
        .map((block) =>
          block && typeof block === 'object' && (block as { type?: string }).type === 'text'
            ? String((block as { text?: string }).text ?? '')
            : ''
        )
        .join('')
    }
    return ''
  }

  const choices = parsed.choices
  if (Array.isArray(choices) && choices.length > 0) {
    const first = choices[0] as {
      message?: { content?: string | Array<{ text?: string }> }
      text?: string
    }
    if (typeof first.message?.content === 'string') {
      return first.message.content
    }
    if (Array.isArray(first.message?.content)) {
      return first.message.content.map((part) => part.text ?? '').join('')
    }
    if (typeof first.text === 'string') {
      return first.text
    }
  }
  return ''
}

function parseSseDataEvent(provider: AiProviderType, dataStr: string): { delta?: string; done?: boolean; error?: string } {
  const trimmed = dataStr.trim()
  if (!trimmed) return {}
  if (trimmed === '[DONE]') {
    return { done: true }
  }

  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>
    if (provider === 'anthropic') {
      const eventType = typeof parsed.type === 'string' ? parsed.type : ''
      if (eventType === 'message_stop') {
        return { done: true }
      }
      if (eventType === 'error') {
        const errObj = parsed.error as { message?: string } | undefined
        return { error: errObj?.message || 'Anthropic stream error' }
      }
      if (eventType === 'content_block_delta') {
        const deltaObj = parsed.delta as { type?: string; text?: string } | undefined
        if (deltaObj?.type === 'text_delta' && typeof deltaObj.text === 'string') {
          return { delta: deltaObj.text }
        }
      }
      return {}
    }

    // OpenAI-compatible SSE chunk
    if (parsed.error) {
      const errObj = parsed.error as { message?: string } | string
      return { error: typeof errObj === 'string' ? errObj : errObj.message || 'Stream error' }
    }
    const choices = parsed.choices
    if (Array.isArray(choices) && choices.length > 0) {
      const first = choices[0] as {
        delta?: { content?: string | null }
        message?: { content?: string | null }
      }
      const chunkText = first.delta?.content ?? first.message?.content
      if (typeof chunkText === 'string' && chunkText.length > 0) {
        return { delta: chunkText }
      }
    }
  } catch {
    // Ignore malformed keepalive comment or partial JSON frame
  }
  return {}
}

export class AiClient {
  private readonly fetchImpl: FetchLike
  private readonly baseRetryDelayMs: number

  constructor(options?: AiClientOptions) {
    this.fetchImpl = options?.fetchImpl ?? globalThis.fetch
    this.baseRetryDelayMs = options?.baseRetryDelayMs ?? 800
  }

  /**
   * Executes a non-streaming chat completion (ideal for Map-stage chunks and lightweight pings).
   */
  async completeChat(req: AiChatRequest): Promise<string> {
    const built = buildProviderRequest(req, false)
    const response = await this.postWithRetry(
      built.endpoint,
      built.headers,
      built.body,
      req.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      req.maxRetries ?? DEFAULT_MAX_RETRIES,
      req.signal
    )

    const bodyText = await response.text()
    if (!response.ok) {
      const detail = extractApiError(bodyText, response.status)
      throw new Error(formatAiHttpDiagnostic(response.status, detail))
    }

    return extractNonStreamingContent(req.provider, bodyText)
  }

  /**
   * Executes a streaming chat completion over SSE (OpenAI or Anthropic), invoking `callbacks.onDelta`
   * on each token delta and returning the full accumulated text.
   * Gracefully falls back to parsing standard JSON if the server responds without SSE.
   */
  async streamChat(req: AiChatRequest, callbacks?: AiStreamCallbacks): Promise<string> {
    const built = buildProviderRequest(req, true)
    const response = await this.postWithRetry(
      built.endpoint,
      built.headers,
      built.body,
      req.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      req.maxRetries ?? DEFAULT_MAX_RETRIES,
      req.signal
    )

    if (!response.ok) {
      const errText = await response.text()
      const detail = extractApiError(errText, response.status)
      throw new Error(formatAiHttpDiagnostic(response.status, detail))
    }

    const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
    if (!response.body || (contentType.includes('application/json') && !contentType.includes('text/event-stream'))) {
      const jsonText = await response.text()
      const content = extractNonStreamingContent(req.provider, jsonText)
      if (content) {
        callbacks?.onDelta?.(content, content)
      }
      return content
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder('utf-8')
    let buffer = ''
    let accumulated = ''

    const processLine = (rawLine: string): boolean => {
      const line = rawLine.trimEnd()
      if (!line || line.startsWith(':')) {
        return false
      }
      if (!line.startsWith('data:')) {
        return false
      }
      const dataPayload = line.slice(5).trimStart()
      const evt = parseSseDataEvent(req.provider, dataPayload)
      if (evt.error) {
        throw new Error(evt.error)
      }
      if (evt.delta) {
        accumulated += evt.delta
        callbacks?.onDelta?.(evt.delta, accumulated)
      }
      return Boolean(evt.done)
    }

    try {
      while (true) {
        if (req.signal?.aborted) {
          throw new DOMException('The operation was aborted.', 'AbortError')
        }
        const { value, done } = await reader.read()
        if (done) {
          break
        }
        buffer += decoder.decode(value, { stream: true })

        let newlineIdx = buffer.indexOf('\n')
        while (newlineIdx !== -1) {
          const line = buffer.slice(0, newlineIdx)
          buffer = buffer.slice(newlineIdx + 1)
          const isFinished = processLine(line)
          if (isFinished) {
            return accumulated
          }
          newlineIdx = buffer.indexOf('\n')
        }
      }

      // Flush final decoder bytes and trailing buffered line
      buffer += decoder.decode()
      if (buffer.trim()) {
        for (const trailingLine of buffer.split(/\r?\n/)) {
          processLine(trailingLine)
        }
      }
    } finally {
      try {
        reader.releaseLock()
      } catch {
        // Ignore release error
      }
    }

    return accumulated
  }

  async testAiConnection(options: AiTestClientOptions): Promise<ConnectionTestResult> {
    const start = Date.now()
    const model = options.model.trim()
    if (!model) {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        message: '请填写 AI 模型名称。/ AI model name is required.'
      }
    }

    let built: { endpoint: string; headers: Record<string, string>; body: string }
    try {
      built = buildProviderRequest(
        {
          provider: options.provider,
          baseUrl: options.baseUrl,
          model,
          apiKey: options.apiKey,
          systemPrompt: 'You are a concise connectivity test assistant.',
          userPrompt: 'Reply with OK.',
          temperature: 0,
          maxTokens: 16,
          customHeaders: options.customHeaders
        },
        false
      )
    } catch (error) {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        message: error instanceof Error ? error.message : String(error)
      }
    }

    const { signal, cleanup } = createCombinedSignal(
      options.signal,
      options.timeoutMs ?? DEFAULT_TEST_TIMEOUT_MS
    )

    try {
      const response = await this.fetchImpl(built.endpoint, {
        method: 'POST',
        headers: built.headers,
        body: built.body,
        signal
      })
      const latencyMs = Date.now() - start
      const bodyText = await response.text()

      if (response.ok) {
        return {
          ok: true,
          latencyMs,
          statusCode: response.status,
          message: `连接成功 (${latencyMs} ms) · 模型 ${model} 响应正常。/ Connected (${latencyMs} ms).`
        }
      }

      const detail = extractApiError(bodyText, response.status)
      return {
        ok: false,
        latencyMs,
        statusCode: response.status,
        message: formatAiHttpDiagnostic(response.status, detail),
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
          ? `连接超时 (${latencyMs} ms)：请检查网络代理或 API 地址。/ Request timed out.`
          : `网络请求失败：无法连接到 ${built.endpoint}。/ Network error: ${errMsg}`,
        detail: errMsg
      }
    } finally {
      cleanup()
    }
  }

  private async postWithRetry(
    endpoint: string,
    headers: Record<string, string>,
    body: string,
    timeoutMs: number,
    maxRetries: number,
    externalSignal?: AbortSignal
  ): Promise<Response> {
    const attempts = Math.max(1, maxRetries)
    let lastError: unknown = null

    for (let attempt = 1; attempt <= attempts; attempt++) {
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

        if (!RETRYABLE_HTTP_STATUSES.has(response.status) || attempt === attempts) {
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
        if (attempt === attempts) {
          throw error
        }
        const backoffMs = this.baseRetryDelayMs * Math.pow(2, attempt - 1)
        await sleepAbortable(backoffMs, externalSignal)
      }
    }

    throw lastError instanceof Error ? lastError : new Error('AI request failed after retries')
  }
}
