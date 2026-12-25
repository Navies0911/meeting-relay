import type {
  AiProviderType,
  ConnectionTestResult,
  ModelListResult,
  ModelOption
} from '@shared/types'
import {
  type FetchLike,
  isAbortError,
  normalizeGeminiModelId,
  resolveGeminiApiBase,
  resolveGeminiModelsEndpoint,
  resolveOpenAiModelsEndpoint
} from './asr-client'

export interface AiChatMessage {
  role: 'user' | 'assistant'
  content: string
}

export interface AiChatRequest {
  provider: AiProviderType
  baseUrl: string
  model: string
  apiKey?: string | null
  systemPrompt: string
  userPrompt: string
  /** Optional multi-turn conversation messages (overrides `userPrompt` when non-empty). */
  messages?: AiChatMessage[]
  maxTokens?: number
  customHeaders?: Record<string, string>
  timeoutMs?: number
  maxRetries?: number
  signal?: AbortSignal
}

export interface AiCompletionResult {
  text: string
  finishReason: string | null
  truncated: boolean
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

export interface AiModelListClientOptions {
  provider: AiProviderType
  baseUrl: string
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
const DEFAULT_TIMEOUT_MS = 300_000
const DEFAULT_TEST_TIMEOUT_MS = 20_000
const DEFAULT_MODELS_TIMEOUT_MS = 20_000
const DEFAULT_MAX_RETRIES = 3
const DEFAULT_MAX_OUTPUT_TOKENS = 16384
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

export function resolveAnthropicModelsEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '')
  if (!trimmed) {
    throw new Error('Anthropic Base URL is required')
  }
  const stripped = trimmed.replace(/\/messages$/i, '')
  const lower = stripped.toLowerCase()
  if (lower.endsWith('/models')) {
    return stripped
  }
  if (lower.endsWith('/v1')) {
    return `${stripped}/models`
  }
  return `${stripped}/v1/models`
}

export function resolveGeminiChatEndpoint(
  baseUrl: string,
  model: string,
  stream: boolean
): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '')
  if (!trimmed) {
    throw new Error('Gemini Base URL is required')
  }
  const cleanModel = normalizeGeminiModelId(model)
  if (!cleanModel) {
    throw new Error('Gemini model name is required')
  }
  const action = stream ? ':streamGenerateContent?alt=sse' : ':generateContent'
  if (/:(?:streamGenerateContent|generateContent)(?:\?.*)?$/i.test(trimmed)) {
    return trimmed
  }
  return `${resolveGeminiApiBase(trimmed)}/models/${encodeURIComponent(cleanModel)}${action}`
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

interface BuildRequestOverrides {
  maxTokens?: number
  useMaxCompletionTokens?: boolean
}

function buildProviderRequest(
  req: AiChatRequest,
  stream: boolean,
  overrides?: BuildRequestOverrides
): { endpoint: string; headers: Record<string, string>; body: string; effectiveMaxTokens: number } {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json'
  }

  let hasAuth = false
  let hasApiKeyHeader = false
  let hasGeminiKeyHeader = false
  let hasAnthropicVersion = false

  if (req.customHeaders) {
    for (const [k, v] of Object.entries(req.customHeaders)) {
      const key = k.trim()
      const val = v.trim()
      if (!key || !val) continue
      const lower = key.toLowerCase()
      if (lower === 'authorization') hasAuth = true
      if (lower === 'x-api-key') hasApiKeyHeader = true
      if (lower === 'x-goog-api-key') hasGeminiKeyHeader = true
      if (lower === 'anthropic-version') hasAnthropicVersion = true
      headers[key] = val
    }
  }

  const trimmedKey = req.apiKey?.trim()
  const maxTokens = Math.max(
    16,
    Math.round(overrides?.maxTokens ?? req.maxTokens ?? DEFAULT_MAX_OUTPUT_TOKENS)
  )
  const turns: AiChatMessage[] =
    req.messages && req.messages.length > 0
      ? req.messages
      : [{ role: 'user', content: req.userPrompt }]

  if (req.provider === 'gemini') {
    const endpoint = resolveGeminiChatEndpoint(req.baseUrl, req.model, stream)
    if (trimmedKey && !hasGeminiKeyHeader && !hasAuth) {
      headers['x-goog-api-key'] = trimmedKey
    }
    const payload: Record<string, unknown> = {
      contents: turns.map((turn) => ({
        role: turn.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: turn.content }]
      })),
      generationConfig: {
        maxOutputTokens: maxTokens
      }
    }
    if (req.systemPrompt.trim()) {
      payload.systemInstruction = {
        parts: [{ text: req.systemPrompt }]
      }
    }
    return { endpoint, headers, body: JSON.stringify(payload), effectiveMaxTokens: maxTokens }
  }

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
      stream,
      messages: turns.map((turn) => ({ role: turn.role, content: turn.content }))
    }
    if (req.systemPrompt.trim()) {
      payload.system = req.systemPrompt
    }
    return { endpoint, headers, body: JSON.stringify(payload), effectiveMaxTokens: maxTokens }
  }

  // OpenAI-compatible `/chat/completions` (deliberately omits `temperature` for full latest/reasoning model compatibility)
  const endpoint = resolveOpenAiChatEndpoint(req.baseUrl)
  if (trimmedKey && !hasAuth) {
    headers.Authorization = `Bearer ${trimmedKey}`
  }

  const messages: Array<{ role: string; content: string }> = []
  if (req.systemPrompt.trim()) {
    messages.push({ role: 'system', content: req.systemPrompt })
  }
  for (const turn of turns) {
    messages.push({ role: turn.role, content: turn.content })
  }

  const payload: Record<string, unknown> = {
    model: req.model.trim(),
    messages,
    stream
  }
  if (overrides?.useMaxCompletionTokens) {
    payload.max_completion_tokens = maxTokens
  } else {
    payload.max_tokens = maxTokens
  }

  return { endpoint, headers, body: JSON.stringify(payload), effectiveMaxTokens: maxTokens }
}

function isTruncatedFinishReason(provider: AiProviderType, reason: string | null): boolean {
  if (!reason) return false
  const norm = reason.trim().toLowerCase()
  if (provider === 'gemini') {
    return norm === 'max_tokens'
  }
  if (provider === 'anthropic') {
    return norm === 'max_tokens'
  }
  return norm === 'length' || norm === 'max_tokens'
}

function isNormalStopFinishReason(provider: AiProviderType, reason: string | null): boolean {
  if (!reason) return false
  const norm = reason.trim().toLowerCase()
  if (provider === 'gemini') {
    return norm === 'stop'
  }
  if (provider === 'anthropic') {
    return norm === 'end_turn' || norm === 'stop_sequence'
  }
  return norm === 'stop'
}

/**
 * Heuristic detector for unmistakable mid-structure Markdown cutoffs (e.g. trailing `- [ ]`,
 * dangling heading, unclosed code fence, or incomplete punctuation when no normal stop reason
 * was delivered by the upstream provider or proxy).
 */
export function looksAbruptlyTruncated(text: string): boolean {
  const trimmedEnd = text.trimEnd()
  if (!trimmedEnd) return false

  // 1. Dangling empty task item / bullet (e.g. "- [ ]", "- [", "-", "*")
  if (/(?:^|\n)\s*(?:[-*+]|\d+\.)\s*(?:\[\s*[xX]?\s*\]?)?$/.test(trimmedEnd)) {
    return true
  }

  // 2. Dangling empty Markdown heading ("## ", "###")
  if (/(?:^|\n)#{1,6}\s*$/.test(trimmedEnd)) {
    return true
  }

  // 3. Unclosed fenced code block
  const fenceMatches = trimmedEnd.match(/```/g)
  if (fenceMatches && fenceMatches.length % 2 === 1) {
    return true
  }

  // 4. Unclosed strong emphasis or trailing open delimiter/punctuation on longer outputs
  if (trimmedEnd.length >= 120) {
    const lastLine = trimmedEnd.slice(trimmedEnd.lastIndexOf('\n') + 1)
    const boldMarkers = lastLine.match(/\*\*/g)
    if (boldMarkers && boldMarkers.length % 2 === 1) {
      return true
    }
    if (/[,，、:：;；—–\-(（\[【|]$/.test(trimmedEnd)) {
      return true
    }
  }

  return false
}

function parseSuggestedMaxTokensCap(errorText: string, currentMax: number): number | null {
  const lower = errorText.toLowerCase()
  const mentionsTokens =
    lower.includes('max_tokens') ||
    lower.includes('max_output_tokens') ||
    lower.includes('max_completion_tokens') ||
    lower.includes('output token') ||
    lower.includes('maximum context')

  if (!mentionsTokens) return null

  // Match patterns like "between 1 and 8192", "range [1, 8192]", "<= 8192", "maximum is 8192", "不能超过 8192"
  const patterns = [
    /(?:between\s+\d+\s+and|range[^\d]*\d+\s*(?:,|to|-|~)\s*|<=|at\s+most|up\s+to|max(?:imum)?(?:\s+is|\s+of|:)?|limit(?:\s+is|\s+of|:)?|exceeds?|不能超过|最大(?:为|不超过)?|到)\s*(\d{3,6})/i,
    /\[1\s*,\s*(\d{3,6})\]/i
  ]

  for (const re of patterns) {
    const m = re.exec(errorText)
    if (m) {
      const parsed = Number.parseInt(m[1], 10)
      if (Number.isFinite(parsed) && parsed >= 1024 && parsed < currentMax) {
        return parsed
      }
    }
  }

  // Step down along common provider ceilings (65536 -> 32768 -> 16384 -> 8192 -> 4096)
  if (currentMax > 32768) return 32768
  if (currentMax > 16384) return 16384
  if (currentMax > 8192) return 8192
  if (currentMax > 4096) return 4096
  return null
}

function extractGeminiCandidateText(obj: Record<string, unknown>): string {
  const candidates = obj.candidates
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return ''
  }
  const first = candidates[0] as {
    content?: { parts?: Array<{ text?: string; thought?: boolean }> }
  }
  if (!Array.isArray(first?.content?.parts)) {
    return ''
  }
  return first.content.parts
    .filter((p) => !p?.thought && typeof p?.text === 'string')
    .map((p) => p.text ?? '')
    .join('')
}

function extractGeminiFinishReason(obj: Record<string, unknown>): string | null {
  const candidates = obj.candidates
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return null
  }
  const first = candidates[0] as { finishReason?: string }
  return typeof first?.finishReason === 'string' && first.finishReason.trim()
    ? first.finishReason.trim()
    : null
}

function extractNonStreamingResult(provider: AiProviderType, rawJson: string): AiCompletionResult {
  const parsedUnknown: unknown = JSON.parse(rawJson)

  if (provider === 'gemini') {
    let text = ''
    let finishReason: string | null = null
    if (Array.isArray(parsedUnknown)) {
      for (const chunk of parsedUnknown) {
        if (chunk && typeof chunk === 'object') {
          const obj = chunk as Record<string, unknown>
          text += extractGeminiCandidateText(obj)
          const r = extractGeminiFinishReason(obj)
          if (r) finishReason = r
        }
      }
    } else if (parsedUnknown && typeof parsedUnknown === 'object') {
      const obj = parsedUnknown as Record<string, unknown>
      text = extractGeminiCandidateText(obj)
      finishReason = extractGeminiFinishReason(obj)
    }
    return {
      text,
      finishReason,
      truncated: isTruncatedFinishReason(provider, finishReason)
    }
  }

  const parsed = parsedUnknown as Record<string, unknown>
  if (provider === 'anthropic') {
    const contentBlocks = parsed.content
    const text = Array.isArray(contentBlocks)
      ? contentBlocks
          .map((block) =>
            block && typeof block === 'object' && (block as { type?: string }).type === 'text'
              ? String((block as { text?: string }).text ?? '')
              : ''
          )
          .join('')
      : ''
    const finishReason =
      typeof parsed.stop_reason === 'string' && parsed.stop_reason.trim()
        ? parsed.stop_reason.trim()
        : null
    return {
      text,
      finishReason,
      truncated: isTruncatedFinishReason(provider, finishReason)
    }
  }

  const choices = parsed.choices
  if (Array.isArray(choices) && choices.length > 0) {
    const first = choices[0] as {
      message?: { content?: string | Array<{ text?: string }> }
      text?: string
      finish_reason?: string | null
    }
    let text = ''
    if (typeof first.message?.content === 'string') {
      text = first.message.content
    } else if (Array.isArray(first.message?.content)) {
      text = first.message.content.map((part) => part.text ?? '').join('')
    } else if (typeof first.text === 'string') {
      text = first.text
    }
    const finishReason =
      typeof first.finish_reason === 'string' && first.finish_reason.trim()
        ? first.finish_reason.trim()
        : null
    return {
      text,
      finishReason,
      truncated: isTruncatedFinishReason(provider, finishReason)
    }
  }
  return { text: '', finishReason: null, truncated: false }
}

function parseSseDataEvent(
  provider: AiProviderType,
  dataStr: string
): { delta?: string; finishReason?: string; done?: boolean; error?: string } {
  const trimmed = dataStr.trim()
  if (!trimmed) return {}
  if (trimmed === '[DONE]') {
    return { done: true }
  }

  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>

    if (provider === 'gemini') {
      if (parsed.error) {
        const errObj = parsed.error as { message?: string } | string
        return { error: typeof errObj === 'string' ? errObj : errObj.message || 'Gemini stream error' }
      }
      const delta = extractGeminiCandidateText(parsed)
      const finishReason = extractGeminiFinishReason(parsed) ?? undefined
      if (delta || finishReason) {
        return { delta: delta || undefined, finishReason }
      }
      return {}
    }

    if (provider === 'anthropic') {
      const eventType = typeof parsed.type === 'string' ? parsed.type : ''
      if (eventType === 'message_stop') {
        return { done: true }
      }
      if (eventType === 'error') {
        const errObj = parsed.error as { message?: string } | undefined
        return { error: errObj?.message || 'Anthropic stream error' }
      }
      if (eventType === 'message_delta') {
        const deltaObj = parsed.delta as { stop_reason?: string | null } | undefined
        if (typeof deltaObj?.stop_reason === 'string' && deltaObj.stop_reason.trim()) {
          return { finishReason: deltaObj.stop_reason.trim() }
        }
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
        finish_reason?: string | null
      }
      const chunkText = first.delta?.content ?? first.message?.content
      const finishReason =
        typeof first.finish_reason === 'string' && first.finish_reason.trim()
          ? first.finish_reason.trim()
          : undefined
      if ((typeof chunkText === 'string' && chunkText.length > 0) || finishReason) {
        return {
          delta: typeof chunkText === 'string' && chunkText.length > 0 ? chunkText : undefined,
          finishReason
        }
      }
    }
  } catch {
    // Ignore malformed keepalive comment or partial JSON frame
  }
  return {}
}

function buildModelListHeaders(
  provider: AiProviderType,
  apiKey: string | null | undefined,
  customHeaders?: Record<string, string>
): Record<string, string> {
  const headers: Record<string, string> = {}
  let hasAuth = false
  let hasApiKey = false
  let hasGeminiKey = false
  let hasAnthropicVersion = false

  if (customHeaders) {
    for (const [k, v] of Object.entries(customHeaders)) {
      const key = k.trim()
      const val = v.trim()
      if (!key || !val) continue
      const lower = key.toLowerCase()
      if (lower === 'content-type') continue
      if (lower === 'authorization') hasAuth = true
      if (lower === 'x-api-key') hasApiKey = true
      if (lower === 'x-goog-api-key') hasGeminiKey = true
      if (lower === 'anthropic-version') hasAnthropicVersion = true
      headers[key] = val
    }
  }

  const trimmedKey = apiKey?.trim()
  if (provider === 'gemini') {
    if (trimmedKey && !hasGeminiKey && !hasAuth) {
      headers['x-goog-api-key'] = trimmedKey
    }
  } else if (provider === 'anthropic') {
    if (trimmedKey && !hasApiKey) {
      headers['x-api-key'] = trimmedKey
    }
    if (!hasAnthropicVersion) {
      headers['anthropic-version'] = ANTHROPIC_API_VERSION
    }
  } else {
    if (trimmedKey && !hasAuth) {
      headers.Authorization = `Bearer ${trimmedKey}`
    }
  }

  return headers
}

export function parseAiModelListResponse(rawBody: string, provider: AiProviderType): ModelOption[] {
  const parsed = JSON.parse(rawBody) as {
    data?: Array<{
      id?: string
      name?: string
      display_name?: string
      displayName?: string
      description?: string
    }>
    models?: Array<{
      name?: string
      id?: string
      displayName?: string
      description?: string
      supportedGenerationMethods?: string[]
    }>
  }

  const seen = new Set<string>()
  const out: ModelOption[] = []

  const pushModel = (
    rawId: string,
    displayName?: string,
    description?: string,
    supportedMethods?: string[]
  ): void => {
    const id = provider === 'gemini' ? normalizeGeminiModelId(rawId) : rawId.trim()
    if (!id || seen.has(id)) return

    if (provider === 'gemini') {
      if (
        Array.isArray(supportedMethods) &&
        supportedMethods.length > 0 &&
        !supportedMethods.includes('generateContent')
      ) {
        return
      }
      const lower = id.toLowerCase()
      if (
        lower.includes('embedding') ||
        lower.includes('imagen') ||
        lower.includes('veo') ||
        lower.includes('lyria') ||
        lower.includes('aqa') ||
        lower.includes('tts') ||
        lower.includes('transcribe') ||
        lower.includes('gecko')
      ) {
        return
      }
    }

    seen.add(id)
    out.push({
      id,
      displayName: displayName?.trim() || undefined,
      description: description?.trim() || undefined
    })
  }

  if (Array.isArray(parsed.models)) {
    for (const m of parsed.models) {
      const id = m.name ?? m.id ?? ''
      if (id) pushModel(id, m.displayName, m.description, m.supportedGenerationMethods)
    }
  }
  if (Array.isArray(parsed.data)) {
    for (const m of parsed.data) {
      const id = m.id ?? m.name ?? ''
      if (id) pushModel(id, m.displayName ?? m.display_name, m.description)
    }
  }

  out.sort((a, b) => a.id.localeCompare(b.id))
  return out
}

export class AiClient {
  private readonly fetchImpl: FetchLike
  private readonly baseRetryDelayMs: number

  constructor(options?: AiClientOptions) {
    this.fetchImpl = options?.fetchImpl ?? globalThis.fetch
    this.baseRetryDelayMs = options?.baseRetryDelayMs ?? 800
  }

  /**
   * Executes a non-streaming chat completion and returns text + finishReason + truncated flag.
   * Automatically adapts to provider `max_tokens` ceilings or `max_completion_tokens` requirements on HTTP 400.
   */
  async completeChatWithResult(req: AiChatRequest): Promise<AiCompletionResult> {
    const { response, errorBody } = await this.postWithAdaptiveTokenFallback(req, false)
    if (!response.ok) {
      const bodyText = errorBody ?? (await response.text())
      const detail = extractApiError(bodyText, response.status)
      throw new Error(formatAiHttpDiagnostic(response.status, detail))
    }

    const bodyText = await response.text()
    return extractNonStreamingResult(req.provider, bodyText)
  }

  /**
   * Executes a non-streaming chat completion (ideal for Map-stage chunks, topic naming, and lightweight pings).
   */
  async completeChat(req: AiChatRequest): Promise<string> {
    const result = await this.completeChatWithResult(req)
    return result.text
  }

  /**
   * Executes a streaming chat completion over SSE (OpenAI, Anthropic, or Gemini), invoking `callbacks.onDelta`
   * on each token delta and returning full accumulated text alongside `finishReason` and `truncated` metadata.
   * Automatically adapts to provider `max_tokens` limits on HTTP 400 and falls back to JSON when non-SSE.
   */
  async streamChatWithResult(
    req: AiChatRequest,
    callbacks?: AiStreamCallbacks
  ): Promise<AiCompletionResult> {
    const { response, errorBody } = await this.postWithAdaptiveTokenFallback(req, true)

    if (!response.ok) {
      const errText = errorBody ?? (await response.text())
      const detail = extractApiError(errText, response.status)
      throw new Error(formatAiHttpDiagnostic(response.status, detail))
    }

    const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
    if (
      !response.body ||
      (contentType.includes('application/json') && !contentType.includes('text/event-stream'))
    ) {
      const jsonText = await response.text()
      const nonStream = extractNonStreamingResult(req.provider, jsonText)
      if (nonStream.text) {
        callbacks?.onDelta?.(nonStream.text, nonStream.text)
      }
      return nonStream
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder('utf-8')
    let buffer = ''
    let accumulated = ''
    let finishReason: string | null = null
    let sawDoneMarker = false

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
      if (evt.finishReason) {
        finishReason = evt.finishReason
      }
      if (evt.delta) {
        accumulated += evt.delta
        callbacks?.onDelta?.(evt.delta, accumulated)
      }
      if (evt.done) {
        sawDoneMarker = true
        return true
      }
      return false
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
            break
          }
          newlineIdx = buffer.indexOf('\n')
        }
        if (sawDoneMarker) {
          break
        }
      }

      // Flush final decoder bytes and trailing buffered line
      if (!sawDoneMarker) {
        buffer += decoder.decode()
        if (buffer.trim()) {
          for (const trailingLine of buffer.split(/\r?\n/)) {
            if (processLine(trailingLine)) {
              break
            }
          }
        }
      }
    } finally {
      try {
        reader.releaseLock()
      } catch {
        // Ignore release error
      }
    }

    const truncatedByReason = isTruncatedFinishReason(req.provider, finishReason)
    const normalStop = isNormalStopFinishReason(req.provider, finishReason)
    const truncatedByAbruptEof =
      !normalStop && (!sawDoneMarker || !finishReason) && looksAbruptlyTruncated(accumulated)

    return {
      text: accumulated,
      finishReason,
      truncated: truncatedByReason || truncatedByAbruptEof
    }
  }

  /**
   * Executes a streaming chat completion over SSE (OpenAI, Anthropic, or Gemini), invoking `callbacks.onDelta`
   * on each token delta and returning the full accumulated text.
   */
  async streamChat(req: AiChatRequest, callbacks?: AiStreamCallbacks): Promise<string> {
    const result = await this.streamChatWithResult(req, callbacks)
    return result.text
  }

  private async postWithAdaptiveTokenFallback(
    req: AiChatRequest,
    stream: boolean
  ): Promise<{ response: Response; errorBody?: string }> {
    let overrideMaxTokens = req.maxTokens
    let useMaxCompletionTokens = false

    for (let adaptAttempt = 0; adaptAttempt < 4; adaptAttempt++) {
      const built = buildProviderRequest(req, stream, {
        maxTokens: overrideMaxTokens,
        useMaxCompletionTokens
      })
      const response = await this.postWithRetry(
        built.endpoint,
        built.headers,
        built.body,
        req.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        req.maxRetries ?? DEFAULT_MAX_RETRIES,
        req.signal
      )

      if (response.ok || response.status !== 400 || adaptAttempt === 3) {
        return { response }
      }

      const errorBody = await response.text()
      const lowerErr = errorBody.toLowerCase()

      if (
        req.provider === 'openai' &&
        !useMaxCompletionTokens &&
        lowerErr.includes('max_completion_tokens')
      ) {
        useMaxCompletionTokens = true
        continue
      }

      const loweredCap = parseSuggestedMaxTokensCap(errorBody, built.effectiveMaxTokens)
      if (loweredCap !== null && loweredCap < built.effectiveMaxTokens) {
        overrideMaxTokens = loweredCap
        continue
      }

      return { response, errorBody }
    }

    const built = buildProviderRequest(req, stream, {
      maxTokens: overrideMaxTokens,
      useMaxCompletionTokens
    })
    const response = await this.postWithRetry(
      built.endpoint,
      built.headers,
      built.body,
      req.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      req.maxRetries ?? DEFAULT_MAX_RETRIES,
      req.signal
    )
    return { response }
  }

  /**
   * Fetches available model IDs from the configured provider API (`GET /models`).
   * Supports OpenAI-compatible, Anthropic Messages, and native Google Gemini APIs.
   */
  async listModels(options: AiModelListClientOptions): Promise<ModelListResult> {
    let endpoint: string
    try {
      if (options.provider === 'gemini') {
        endpoint = `${resolveGeminiModelsEndpoint(options.baseUrl)}?pageSize=200`
      } else if (options.provider === 'anthropic') {
        endpoint = resolveAnthropicModelsEndpoint(options.baseUrl)
      } else {
        endpoint = resolveOpenAiModelsEndpoint(options.baseUrl)
      }
    } catch (error) {
      return {
        ok: false,
        models: [],
        message: error instanceof Error ? error.message : String(error)
      }
    }

    const headers = buildModelListHeaders(options.provider, options.apiKey, options.customHeaders)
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
        const detail = extractApiError(bodyText, response.status)
        return {
          ok: false,
          models: [],
          statusCode: response.status,
          message: formatAiHttpDiagnostic(response.status, detail)
        }
      }

      const models = parseAiModelListResponse(bodyText, options.provider)
      return {
        ok: true,
        models,
        statusCode: response.status
      }
    } catch (error) {
      if (options.signal?.aborted || isAbortError(error)) {
        return {
          ok: false,
          models: [],
          message: '拉取已取消。/ Model fetch canceled.'
        }
      }
      const errMsg = error instanceof Error ? error.message : String(error)
      const isTimeout =
        (error instanceof DOMException && error.name === 'TimeoutError') ||
        errMsg.toLowerCase().includes('timeout')
      return {
        ok: false,
        models: [],
        message: isTimeout
          ? '拉取模型超时，请检查网络或代理设置。/ Timed out fetching models.'
          : `拉取模型失败：无法连接到 ${endpoint}。/ ${errMsg}`
      }
    } finally {
      cleanup()
    }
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
          maxTokens: 32,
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
