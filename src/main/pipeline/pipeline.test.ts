import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ConfigStore,
  CorpusService,
  MeetingDatabase,
  MeetingRepo,
  SecretStore,
  TemplateService
} from '../storage'
import {
  AiClient,
  AsrClient,
  PipelineManager,
  applyCorpusCorrections,
  chunkWavBuffer,
  computeTextSimilarity,
  detectSpeechSpans,
  encodeWavPcm16,
  isPromptEcho,
  looksAbruptlyTruncated,
  mergeAndPostProcessTranscript,
  mergeContinuationText,
  parseAsrModelListResponse,
  parseSelectedTemplateId,
  resolveAnthropicMessagesEndpoint,
  resolveAsrEndpoint,
  resolveGeminiChatEndpoint,
  resolveGeminiInteractionsEndpoint,
  resolveOpenAiChatEndpoint,
  sanitizeGeneratedTopic,
  selectTemplateByHeuristic,
  suppressCrossTrackBleed,
  type FetchLike
} from './index'
import {
  DEFAULT_ASYNC_MAX_PREPROCESSING_STALL_WAIT_MS,
  DEFAULT_ASYNC_MAX_STALL_WAIT_MS,
  DEFAULT_ASYNC_MAX_TOTAL_WAIT_MS,
  DEFAULT_ASYNC_POLL_INITIAL_MS,
  DEFAULT_ASYNC_POLL_MAX_MS,
  computeAdaptiveSyncTimeoutMs,
  formatDiarizedSpeaker,
  inferAsrProtocol,
  isFatalQuota429,
  isPrivateOrLanEndpointUrl,
  resolveAsyncMeetingStatusEndpoint,
  resolveAsyncMeetingsTranscribeEndpoint,
  resolveOpenAiApiBase,
  type AsrStatusUpdate
} from './asr-client'
import { createAdaptiveConcurrencyController } from './pipeline-manager'
import type { PipelineProgressEvent } from '@shared/types'

const tempDirs: string[] = []

function makeTempDir(prefix = 'meeting-relay-pipe-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeToneSamples(durationSec: number, sampleRate = 16000, amp = 0.25): Float32Array {
  const len = Math.floor(durationSec * sampleRate)
  const out = new Float32Array(len)
  for (let i = 0; i < len; i++) {
    out[i] = Math.sin((2 * Math.PI * 330 * i) / sampleRate) * amp
  }
  return out
}

function concatFloat32(...arrays: Float32Array[]): Float32Array {
  const total = arrays.reduce((sum, a) => sum + a.length, 0)
  const out = new Float32Array(total)
  let offset = 0
  for (const a of arrays) {
    out.set(a, offset)
    offset += a.length
  }
  return out
}

function makeSseResponse(events: string[]): Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const evt of events) {
        controller.enqueue(encoder.encode(evt))
      }
      controller.close()
    }
  })
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8' }
  })
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // Ignore cleanup error
    }
  }
})

describe('Adaptive Energy VAD & WAV Chunker', () => {
  it('detects speech spans separated by silence and preserves exact offsetSec across chunks', () => {
    const sr = 16000
    // 1.5s silence + 2.0s speech + 2.0s silence + 2.0s speech + 1.0s silence = 8.5s
    const audio = concatFloat32(
      new Float32Array(sr * 1.5),
      makeToneSamples(2.0, sr, 0.25),
      new Float32Array(sr * 2.0),
      makeToneSamples(2.0, sr, 0.22),
      new Float32Array(sr * 1.0)
    )

    const spans = detectSpeechSpans(audio, sr)
    expect(spans).toHaveLength(2)
    expect(spans[0].startSec).toBeGreaterThanOrEqual(1.2)
    expect(spans[0].startSec).toBeLessThanOrEqual(1.6)
    expect(spans[1].startSec).toBeGreaterThanOrEqual(5.2)
    expect(spans[1].startSec).toBeLessThanOrEqual(5.6)

    const wav = encodeWavPcm16(audio, sr, 1)
    const chunks = chunkWavBuffer(wav, { targetChunkSec: 90, fileNamePrefix: 'mic' })
    expect(chunks).toHaveLength(1)
    expect(chunks[0].offsetSec).toBeCloseTo(spans[0].startSec, 1)
    expect(chunks[0].buffer.toString('ascii', 0, 4)).toBe('RIFF')
  })

  it('skips pure silence and handles continuous speech without dropping audio', () => {
    const sr = 16000
    const silenceWav = encodeWavPcm16(new Float32Array(sr * 3), sr, 1)
    expect(chunkWavBuffer(silenceWav)).toHaveLength(0)

    const continuousWav = encodeWavPcm16(makeToneSamples(35, sr, 0.2), sr, 1)
    const chunks = chunkWavBuffer(continuousWav, { targetChunkSec: 30 })
    expect(chunks.length).toBeGreaterThanOrEqual(2)
    expect(chunks[0].offsetSec).toBe(0)
    expect(chunks[1].offsetSec).toBeGreaterThan(20)
  })
})

describe('Transcript post-processing (PromptEcho, bleed dedup, corpus normalization)', () => {
  it('filters PromptEcho hallucinations while keeping single standalone canonical terms', () => {
    const prompt = '领域术语与专有名词参考：飞书、腾讯会议、Kubernetes、私有化部署'
    const terms = ['飞书', '腾讯会议', 'Kubernetes', '私有化部署']

    // Echoing multiple prompt tokens -> drop
    expect(isPromptEcho('飞书，腾讯会议，Kubernetes', prompt, terms)).toBe(true)
    expect(isPromptEcho('领域术语与专有名词参考：飞书、腾讯会议', prompt, terms)).toBe(true)
    expect(isPromptEcho('飞书腾讯会议私有化部署', prompt, terms)).toBe(true)

    // Single standalone listed canonical term -> keep!
    expect(isPromptEcho('Kubernetes', prompt, terms)).toBe(false)
    expect(isPromptEcho('飞书。', prompt, terms)).toBe(false)

    // Real sentence using prompt terms -> keep!
    expect(isPromptEcho('我们下周在飞书上评审 Kubernetes 私有化部署方案。', prompt, terms)).toBe(
      false
    )
  })

  it('suppresses cross-track mic bleed duplicates when overlapping system audio', () => {
    expect(computeTextSimilarity('我们下周三签年度合同', '我们下周三签年度合同吧')).toBeGreaterThan(
      0.8
    )

    const deduped = suppressCrossTrackBleed([
      {
        track: 'system',
        startSec: 10.0,
        endSec: 14.0,
        text: '我们下周三签年度采购合同',
        rms: 0.25
      },
      {
        track: 'mic',
        startSec: 10.4,
        endSec: 14.2,
        text: '我们下周三签年度采购合同',
        rms: 0.08
      },
      {
        track: 'mic',
        startSec: 15.0,
        endSec: 17.5,
        text: '好的，我这边马上安排法务审核',
        rms: 0.22
      }
    ])

    expect(deduped).toHaveLength(2)
    expect(deduped[0].track).toBe('system')
    expect(deduped[1].track).toBe('mic')
    expect(deduped[1].text).toContain('法务审核')
  })

  it('applies deterministic corpus alias normalization while preserving rawText', () => {
    const now = new Date().toISOString()
    const entries = [
      {
        id: 'c1',
        term: 'Kubernetes',
        aliases: ['k8s'],
        description: '',
        category: '技术',
        enabled: true,
        createdAt: now,
        updatedAt: now
      },
      {
        id: 'c2',
        term: '飞书',
        aliases: ['飞鼠'],
        description: '',
        category: '工具',
        enabled: true,
        createdAt: now,
        updatedAt: now
      }
    ]

    const result = applyCorpusCorrections(
      [
        {
          id: 'seg-1',
          startSec: 0,
          endSec: 4,
          track: 'mic',
          speaker: '我',
          text: '我们在飞鼠里讨论 K8S 集群和 myk8sapp 的部署',
          rawText: '我们在飞鼠里讨论 K8S 集群和 myk8sapp 的部署'
        }
      ],
      entries
    )

    expect(result[0].text).toBe('我们在飞书里讨论 Kubernetes 集群和 myk8sapp 的部署')
    expect(result[0].rawText).toBe('我们在飞鼠里讨论 K8S 集群和 myk8sapp 的部署')
    expect(result[0].corrections).toEqual([
      { from: '飞鼠', to: '飞书', corpusEntryId: 'c2' },
      { from: 'K8S', to: 'Kubernetes', corpusEntryId: 'c1' }
    ])
  })

  it('strips Whisper artifacts and merges chronologically in mergeAndPostProcessTranscript', () => {
    const merged = mergeAndPostProcessTranscript([
      { track: 'mic', startSec: 5.0, endSec: 7.0, text: '<|zh|> 收到，马上同步。' },
      { track: 'system', startSec: 1.0, endSec: 4.0, text: '欢迎参加今天的方案评审。' },
      { track: 'mic', startSec: 2.0, endSec: 3.0, text: '[BLANK_AUDIO]' }
    ])
    expect(merged).toHaveLength(2)
    expect(merged[0].startSec).toBe(1)
    expect(merged[1].text).toBe('收到，马上同步。')
  })
})

describe('AsrClient & AiClient', () => {
  it('resolves endpoints cleanly and falls back from verbose_json to json on HTTP 400 + retries on 429', async () => {
    expect(resolveAsrEndpoint('https://api.openai.com/v1')).toBe(
      'https://api.openai.com/v1/audio/transcriptions'
    )
    expect(resolveAsrEndpoint('http://127.0.0.1:8080/inference')).toBe(
      'http://127.0.0.1:8080/inference'
    )
    expect(resolveOpenAiChatEndpoint('https://api.deepseek.com/v1/')).toBe(
      'https://api.deepseek.com/v1/chat/completions'
    )
    expect(resolveAnthropicMessagesEndpoint('https://api.anthropic.com')).toBe(
      'https://api.anthropic.com/v1/messages'
    )

    let calls = 0
    const mockFetch: FetchLike = async (_input, init) => {
      calls++
      const form = init?.body as FormData
      const format = form.get('response_format')

      if (calls === 1) {
        return new Response('Rate limited', { status: 429, headers: { 'Retry-After': '0' } })
      }
      if (calls === 2 && format === 'verbose_json') {
        return new Response(JSON.stringify({ error: { message: 'verbose_json unsupported' } }), {
          status: 400
        })
      }
      expect(format).toBe('json')
      return new Response(JSON.stringify({ text: '降级 JSON 模式识别成功' }), { status: 200 })
    }

    const client = new AsrClient({ fetchImpl: mockFetch, baseRetryDelayMs: 5 })
    const segs = await client.transcribeChunk(
      {
        index: 0,
        buffer: encodeWavPcm16(makeToneSamples(1, 16000, 0.1), 16000, 1),
        fileName: 'mic-chunk-001.wav',
        mimeType: 'audio/wav',
        offsetSec: 12.5,
        durationSec: 1.0,
        rms: 0.1
      },
      'mic',
      {
        baseUrl: 'https://api.example.com/v1',
        model: 'gpt-4o-transcribe',
        apiKey: 'sk-test',
        requestVerboseJson: true
      }
    )

    expect(calls).toBe(3)
    expect(segs).toHaveLength(1)
    expect(segs[0].startSec).toBe(12.5)
    expect(segs[0].endSec).toBe(13.5)
    expect(segs[0].text).toBe('降级 JSON 模式识别成功')
  })

  it('streams OpenAI and Anthropic SSE chunks accurately (including fragmented frames & JSON fallback)', async () => {
    // OpenAI SSE fragmented across network chunks
    const openaiFetch: FetchLike = async () =>
      makeSseResponse([
        'data: {"choices":[{"delta":{"content":"## 一、"}}]}\n\n',
        'data: {"choices":[{"delta":{"con',
        'tent":"摘要\\n完成对齐 [00:10]"}}]}\n\ndata: [DONE]\n\n'
      ])

    const openaiClient = new AiClient({ fetchImpl: openaiFetch, baseRetryDelayMs: 5 })
    const openaiDeltas: string[] = []
    const openaiText = await openaiClient.streamChat(
      {
        provider: 'openai',
        baseUrl: 'https://api.deepseek.com/v1',
        model: 'deepseek-chat',
        apiKey: 'sk-ds',
        systemPrompt: 'sys',
        userPrompt: 'usr'
      },
      { onDelta: (d) => openaiDeltas.push(d) }
    )
    expect(openaiDeltas).toEqual(['## 一、', '摘要\n完成对齐 [00:10]'])
    expect(openaiText).toBe('## 一、摘要\n完成对齐 [00:10]')

    // Non-SSE JSON fallback
    const jsonFallbackClient = new AiClient({
      fetchImpl: async () =>
        new Response(JSON.stringify({ choices: [{ message: { content: 'Non-SSE Fallback' } }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        }),
      baseRetryDelayMs: 5
    })
    const fbText = await jsonFallbackClient.streamChat({
      provider: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      apiKey: 'sk-test',
      systemPrompt: 'sys',
      userPrompt: 'usr'
    })
    expect(fbText).toBe('Non-SSE Fallback')

    // Anthropic Messages API SSE
    const anthropicFetch: FetchLike = async (_url, init) => {
      const headers = init?.headers as Record<string, string>
      expect(headers['x-api-key']).toBe('sk-ant')
      expect(headers['anthropic-version']).toBe('2023-06-01')
      return makeSseResponse([
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Claude "}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Summary [01:20]"}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n'
      ])
    }

    const anthropicClient = new AiClient({ fetchImpl: anthropicFetch, baseRetryDelayMs: 5 })
    const claudeText = await anthropicClient.streamChat({
      provider: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      model: 'claude-3-7-sonnet-latest',
      apiKey: 'sk-ant',
      systemPrompt: 'sys',
      userPrompt: 'usr'
    })
    expect(claudeText).toBe('Claude Summary [01:20]')
  })

  it('supports Google Gemini gemini-transcribe-1 (diarization, word timestamps, vocabulary fallback), Gemini AI SSE (no temperature, skips thought), and model listing', async () => {
    expect(resolveGeminiInteractionsEndpoint('https://generativelanguage.googleapis.com')).toBe(
      'https://generativelanguage.googleapis.com/v1beta/interactions'
    )
    expect(resolveGeminiInteractionsEndpoint('https://my-proxy.example.com/v1beta/')).toBe(
      'https://my-proxy.example.com/v1beta/interactions'
    )
    expect(
      resolveGeminiChatEndpoint('https://generativelanguage.googleapis.com/v1beta', 'models/gemini-3.8-flash', true)
    ).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse'
    )

    // 1. gemini-transcribe-1 via /interactions: first attempt returns 400 due to custom_vocabulary + diarization conflict,
    //    second attempt drops custom_vocabulary and returns word annotations with speaker_tag
    let asrCalls = 0
    const geminiAsrFetch: FetchLike = async (url, init) => {
      asrCalls++
      expect(String(url)).toBe('https://my-gemini-proxy.test/v1beta/interactions')
      const headers = init?.headers as Record<string, string>
      expect(headers['x-goog-api-key']).toBe('AIza-test-key')
      const body = JSON.parse(String(init?.body)) as {
        model: string
        input: Array<{ type: string; data: string; mime_type: string }>
        generation_config?: { transcription_config?: Record<string, unknown> }
      }
      expect(body.model).toBe('gemini-transcribe-1')
      expect(body.input[0].type).toBe('audio')
      expect(body.input[0].mime_type).toBe('audio/wav')

      if (asrCalls === 1) {
        expect(body.generation_config?.transcription_config?.custom_vocabulary).toEqual(['OceanBase'])
        return new Response(
          JSON.stringify({
            error: { message: 'custom_vocabulary cannot be combined with timestamp_granularities' }
          }),
          { status: 400 }
        )
      }

      expect(body.generation_config?.transcription_config?.custom_vocabulary).toBeUndefined()
      expect(body.generation_config?.transcription_config?.mode).toEqual({
        type: 'verbatim',
        timestamp_granularities: ['word'],
        diarization_mode: 'speaker'
      })

      return new Response(
        JSON.stringify({
          output_text: 'Speaker 1: 你好 OceanBase\nSpeaker 2: 好的收到',
          outputs: [
            {
              annotations: [
                { start_offset_sec: 0.2, end_offset_sec: 0.6, speaker_tag: 1, text: '你好' },
                { start_offset_sec: 0.6, end_offset_sec: 1.1, speaker_tag: 1, text: 'OceanBase。' },
                { start_offset_sec: 2.0, end_offset_sec: 2.5, speaker_tag: 2, text: '好的' },
                { start_offset_sec: 2.5, end_offset_sec: 2.9, speaker_tag: 2, text: '收到。' }
              ]
            }
          ]
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }

    const asrClient = new AsrClient({ fetchImpl: geminiAsrFetch, baseRetryDelayMs: 1 })
    const geminiSegs = await asrClient.transcribeChunk(
      {
        index: 0,
        buffer: encodeWavPcm16(makeToneSamples(3, 16000, 0.15), 16000, 1),
        fileName: 'system-chunk-001.wav',
        mimeType: 'audio/wav',
        offsetSec: 10,
        durationSec: 3,
        rms: 0.15
      },
      'system',
      {
        protocol: 'gemini',
        baseUrl: 'https://my-gemini-proxy.test',
        model: 'gemini-transcribe-1',
        apiKey: 'AIza-test-key',
        language: 'zh',
        customVocabulary: ['OceanBase'],
        requestVerboseJson: true,
        enableDiarization: true,
        locale: 'zh-CN'
      }
    )

    expect(asrCalls).toBe(2)
    expect(geminiSegs).toHaveLength(2)
    expect(geminiSegs[0].speaker).toBe('说话人 1')
    expect(geminiSegs[0].startSec).toBe(10.2)
    expect(geminiSegs[0].text).toContain('OceanBase')
    expect(geminiSegs[1].speaker).toBe('说话人 2')
    expect(geminiSegs[1].startSec).toBe(12.0)

    // 2. Gemini AI SSE streaming (omits temperature & skips thought: true parts) + model listing
    const geminiAiFetch: FetchLike = async (url, init) => {
      const urlStr = String(url)
      const headers = init?.headers as Record<string, string>
      expect(headers['x-goog-api-key']).toBe('AIza-ai-key')

      if (urlStr.includes('/models?')) {
        return new Response(
          JSON.stringify({
            models: [
              { name: 'models/gemini-3.8-flash', displayName: 'Gemini 3.8 Flash', supportedGenerationMethods: ['generateContent'] },
              { name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', supportedGenerationMethods: ['generateContent'] },
              { name: 'models/gemini-embedding-2', displayName: 'Embedding', supportedGenerationMethods: ['embedContent'] }
            ]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }

      const payload = JSON.parse(String(init?.body)) as Record<string, unknown>
      expect('temperature' in payload).toBe(false)
      expect('temperature' in ((payload.generationConfig as Record<string, unknown>) ?? {})).toBe(false)
      return makeSseResponse([
        'data: {"candidates":[{"content":{"parts":[{"text":"internal thinking","thought":true},{"text":"## 摘要\\n"}]}}]}\n\n',
        'data: {"candidates":[{"content":{"parts":[{"text":"Gemini 总结完成 [00:10]"}]}}]}\n\n'
      ])
    }

    const aiClient = new AiClient({ fetchImpl: geminiAiFetch, baseRetryDelayMs: 1 })
    const modelList = await aiClient.listModels({
      provider: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: 'AIza-ai-key'
    })
    expect(modelList.ok).toBe(true)
    expect(modelList.models.map((m) => m.id)).toEqual(['gemini-2.5-pro', 'gemini-3.8-flash'])

    const deltas: string[] = []
    const summaryText = await aiClient.streamChat(
      {
        provider: 'gemini',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        model: 'gemini-3.8-flash',
        apiKey: 'AIza-ai-key',
        systemPrompt: 'sys',
        userPrompt: 'usr'
      },
      { onDelta: (d) => deltas.push(d) }
    )
    expect(deltas).toEqual(['## 摘要\n', 'Gemini 总结完成 [00:10]'])
    expect(summaryText).toBe('## 摘要\nGemini 总结完成 [00:10]')
    expect(summaryText).not.toContain('internal thinking')

    // 3. Topic sanitizer strips markdown, quotes, 【tag】 prefixes, dates, and rejects generic replies
    expect(sanitizeGeneratedTopic('「2026-12-21 14:30 华东客户 OceanBase 报价对齐。」')).toBe(
      '华东客户 OceanBase 报价对齐'
    )
    expect(sanitizeGeneratedTopic('【内部】 2026-12-21 14:30 华东客户 OceanBase 报价对齐')).toBe(
      '华东客户 OceanBase 报价对齐'
    )
    expect(sanitizeGeneratedTopic('OK')).toBe('')

    // 4. Smart auto-template matcher defaults to general-meeting for ordinary topics & matches specialized/custom templates
    const db = new MeetingDatabase(':memory:')
    const tplService = new TemplateService(db)
    const customInterview = tplService.save({
      name: '面试评估纪要',
      description: '候选人面试评价与录用建议',
      systemPrompt: '你是资深面试官',
      userPromptTemplate: '{{transcript}}'
    })
    const allTpls = tplService.list()

    expect(parseSelectedTemplateId('`requirements-review`', allTpls)?.id).toBe('requirements-review')
    expect(parseSelectedTemplateId('Template ID: general-meeting', allTpls)?.id).toBe('general-meeting')
    expect(parseSelectedTemplateId('OK', allTpls)).toBeNull()

    // Ordinary / casual meetings MUST stay general-meeting (never misclassified as business-client)
    expect(
      selectTemplateByHeuristic(
        { title: '2026-12-21 17:56 第一人称游戏体验复盘', transcriptExcerpt: '大家聊聊新版本关卡手感和操作节奏。' },
        allTpls
      ).id
    ).toBe('general-meeting')
    expect(
      selectTemplateByHeuristic(
        { title: '周五例会同步', transcriptExcerpt: '各自同步一下本周进度和下周安排。' },
        allTpls
      ).id
    ).toBe('general-meeting')

    // Specialized scenes match accurately
    expect(
      selectTemplateByHeuristic(
        { title: '订单模块需求评审与技术方案对齐', transcriptExcerpt: '确认 PRD 范围边界、接口设计与研发排期。' },
        allTpls
      ).id
    ).toBe('requirements-review')
    expect(
      selectTemplateByHeuristic(
        { title: '华东客户商务洽谈', transcriptExcerpt: '客户核对年度报价单、SLA 与合同条款。' },
        allTpls
      ).id
    ).toBe('business-client')
    expect(
      selectTemplateByHeuristic(
        { title: '大客户商机复盘', transcriptExcerpt: '梳理采购预算、决策链与客户异议处理。' },
        allTpls
      ).id
    ).toBe('sales-followup')
    expect(
      selectTemplateByHeuristic(
        { title: '前端候选人面试评估', transcriptExcerpt: '评估算法基础与项目经历。' },
        allTpls
      ).id
    ).toBe(customInterview.id)
    db.close()
  })
})

describe('PipelineManager end-to-end orchestration', () => {
  it('runs dual-track transcribe -> corpus correction -> autoSummarize with Map-Reduce & streaming', async () => {
    const root = makeTempDir()
    const configStore = new ConfigStore({ dataRoot: root })
    configStore.update({
      asr: { autoTranscribe: true, enableCorpusPrompt: true, enablePostCorrection: true },
      ai: { autoSummarize: true, enableCorpusGlossary: true }
    })
    const secretStore = new SecretStore({ dataRoot: root, safeStorage: null })
    secretStore.set('asrApiKey', 'sk-asr-mock')
    secretStore.set('aiApiKey', 'sk-ai-mock')

    const db = new MeetingDatabase(join(root, 'meeting-relay.sqlite'))
    const repo = new MeetingRepo(db, root)
    const corpus = new CorpusService(db)
    const templates = new TemplateService(db)

    corpus.create({
      term: '星云平台',
      aliases: ['星运平台'],
      description: '客户核心私有化数据底座',
      category: '产品',
      enabled: true
    })

    const meeting = repo.createMeeting({
      title: '星云平台采购沟通',
      appId: 'feishu',
      appName: '飞书 / Lark',
      status: 'recorded'
    })

    // Write dual-track WAV files
    const sr = 16000
    const micAudio = concatFloat32(new Float32Array(sr * 1), makeToneSamples(1.5, sr, 0.25))
    const sysAudio = concatFloat32(makeToneSamples(1.5, sr, 0.3), new Float32Array(sr * 1))
    writeFileSync(join(meeting.dirPath, 'mic.wav'), encodeWavPcm16(micAudio, sr, 1))
    writeFileSync(join(meeting.dirPath, 'system.wav'), encodeWavPcm16(sysAudio, sr, 1))
    repo.refreshAudioMetadata(meeting.id)

    const mockAsrFetch: FetchLike = async (_url, init) => {
      const form = init?.body as FormData
      const file = form.get('file') as { name?: string } | null
      const isMic = Boolean(file?.name?.startsWith('mic'))
      return new Response(
        JSON.stringify({
          segments: [
            {
              start: 0.1,
              end: 1.2,
              text: isMic
                ? '没问题，我们下周把星运平台正式报价单发给您。'
                : '请重点确认星运平台的 SLA 和交付周期。'
            }
          ]
        }),
        { status: 200 }
      )
    }

    let capturedSystemPrompt = ''
    const mockAiFetch: FetchLike = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as {
        messages: Array<{ role: string; content: string }>
        stream: boolean
      }
      if (body.stream) {
        capturedSystemPrompt = body.messages.find((m) => m.role === 'system')?.content ?? ''
      }
      if (!body.stream) {
        return new Response(
          JSON.stringify({ choices: [{ message: { content: '分段要点：确认星云平台报价 [00:01]' } }] }),
          { status: 200 }
        )
      }
      return makeSseResponse([
        'data: {"choices":[{"delta":{"content":"## 一、会议摘要\\n双方确认星云平台报价与 SLA [00:00]。"}}]}\n\n',
        'data: [DONE]\n\n'
      ])
    }

    const manager = new PipelineManager({
      configStore,
      secretStore,
      meetingRepo: repo,
      corpusService: corpus,
      templateService: templates,
      db,
      asrClient: new AsrClient({ fetchImpl: mockAsrFetch, baseRetryDelayMs: 1 }),
      aiClient: new AiClient({ fetchImpl: mockAiFetch, baseRetryDelayMs: 1 })
    })

    const streamDeltas: string[] = []
    manager.onSummaryStream((chunk) => {
      if (chunk.delta) streamDeltas.push(chunk.delta)
    })

    const completed = await manager.transcribe({ meetingId: meeting.id })
    expect(completed.status).toBe('completed')
    expect(completed.segments).toHaveLength(2)
    // Verify corpus alias correction applied on both segments
    expect(completed.segments.every((s) => s.text.includes('星云平台'))).toBe(true)
    expect(completed.segments.every((s) => s.rawText.includes('星运平台'))).toBe(true)
    // Verify corpus glossary injected into AI system prompt
    expect(capturedSystemPrompt).toContain('星云平台')
    expect(capturedSystemPrompt).toContain('客户核心私有化数据底座')
    expect(completed.summaryMarkdown).toContain('双方确认星云平台报价与 SLA [00:00]')
    expect(streamDeltas.length).toBeGreaterThan(0)
    // Verify auto-rename stores clean topic in DB title and keeps timestamped audio files on disk
    expect(completed.title).toBe('确认星云平台报价')
    expect(completed.dirPath.replace(/\\/g, '/')).toMatch(
      /\/meetings\/\d{4}-\d{2}-\d{2}\/\d{4}-\d{2}-\d{2} \d{2}-\d{2} 确认星云平台报价$/
    )
    expect(completed.audioFiles.mic?.filePath.replace(/\\/g, '/')).toMatch(
      /\d{4}-\d{2}-\d{2} \d{2}-\d{2} 确认星云平台报价_mic\.wav$/
    )
    expect(completed.audioFiles.system?.filePath.replace(/\\/g, '/')).toMatch(
      /\d{4}-\d{2}-\d{2} \d{2}-\d{2} 确认星云平台报价_system\.wav$/
    )

    // Verify 2-stage Map-Reduce path when transcript exceeds singlePassCharBudget
    let mapCalls = 0
    let reduceCalls = 0
    const mapReduceAiFetch: FetchLike = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { stream: boolean }
      if (!body.stream) {
        mapCalls++
        return new Response(
          JSON.stringify({ choices: [{ message: { content: `Chunk ${mapCalls} summary [00:10]` } }] }),
          { status: 200 }
        )
      }
      reduceCalls++
      return makeSseResponse([
        'data: {"choices":[{"delta":{"content":"## 最终合并纪要\\n整合全部内容 [00:10]"}}]}\n\n',
        'data: [DONE]\n\n'
      ])
    }

    const longManager = new PipelineManager({
      configStore,
      secretStore,
      meetingRepo: repo,
      corpusService: corpus,
      templateService: templates,
      db,
      aiClient: new AiClient({ fetchImpl: mapReduceAiFetch, baseRetryDelayMs: 1 }),
      singlePassCharBudget: 4000,
      mapChunkCharSize: 2000
    })

    const longSegments = Array.from({ length: 120 }, (_, i) => ({
      id: `seg-${i}`,
      startSec: i * 10,
      endSec: i * 10 + 8,
      track: (i % 2 === 0 ? 'mic' : 'system') as 'mic' | 'system',
      speaker: i % 2 === 0 ? '我' : '对方',
      text: `第 ${i + 1} 段关于企业级私有化部署、商务条款、交付里程碑与成本核算的详细讨论记录。`,
      rawText: `第 ${i + 1} 段关于企业级私有化部署、商务条款、交付里程碑与成本核算的详细讨论记录。`
    }))
    repo.saveTranscript(meeting.id, longSegments)

    const mrResult = await longManager.summarize({ meetingId: meeting.id })
    expect(mapCalls).toBeGreaterThanOrEqual(2)
    expect(reduceCalls).toBe(1)
    expect(mrResult.summaryMarkdown).toContain('最终合并纪要')

    db.close()
  })

  it('handles non-WAV audio passthrough with MIME types, connection diagnostics, concurrency guard & cancellation', async () => {
    const root = makeTempDir()
    const configStore = new ConfigStore({ dataRoot: root })
    configStore.update({ ai: { autoSummarize: false } })
    const secretStore = new SecretStore({ dataRoot: root, safeStorage: null })
    secretStore.set('asrApiKey', 'sk-asr-key')
    secretStore.set('aiApiKey', 'sk-ai-key')

    const db = new MeetingDatabase(join(root, 'meeting-relay.sqlite'))
    const repo = new MeetingRepo(db, root)
    const corpus = new CorpusService(db)
    const templates = new TemplateService(db)

    // Non-WAV MP3 import passthrough MIME check
    const mp3Src = join(root, 'interview.mp3')
    writeFileSync(mp3Src, Buffer.alloc(4096, 0x55))
    const imported = repo.importAudio({ filePath: mp3Src })

    let receivedMime = ''
    let resolveAsrBlock!: () => void
    const asrStarted = new Promise<void>((resolve) => {
      resolveAsrBlock = resolve
    })

    const slowAbortableAsrFetch: FetchLike = async (_url, init) => {
      const form = init?.body as FormData
      const blob = form.get('file') as Blob
      receivedMime = blob.type
      resolveAsrBlock()
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 10_000)
        init?.signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer)
            reject(new DOMException('Aborted', 'AbortError'))
          },
          { once: true }
        )
      })
      return new Response(JSON.stringify({ text: 'never reached' }), { status: 200 })
    }

    const asrDiagFetch: FetchLike = async () =>
      new Response(JSON.stringify({ error: { message: 'Invalid API key' } }), { status: 401 })

    const aiDiagFetch: FetchLike = async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })

    const diagManager = new PipelineManager({
      configStore,
      secretStore,
      meetingRepo: repo,
      corpusService: corpus,
      templateService: templates,
      db,
      asrClient: new AsrClient({ fetchImpl: asrDiagFetch, baseRetryDelayMs: 1 }),
      aiClient: new AiClient({ fetchImpl: aiDiagFetch, baseRetryDelayMs: 1 })
    })

    const asrTest = await diagManager.testAsr()
    expect(asrTest.ok).toBe(false)
    expect(asrTest.statusCode).toBe(401)
    expect(asrTest.message).toContain('401')

    const aiTest = await diagManager.testAi()
    expect(aiTest.ok).toBe(true)
    expect(aiTest.statusCode).toBe(200)

    // Concurrency protection & cancellation
    const cancelManager = new PipelineManager({
      configStore,
      secretStore,
      meetingRepo: repo,
      corpusService: corpus,
      templateService: templates,
      db,
      asrClient: new AsrClient({ fetchImpl: slowAbortableAsrFetch, baseRetryDelayMs: 1 }),
      aiClient: new AiClient({ fetchImpl: aiDiagFetch, baseRetryDelayMs: 1 })
    })

    const firstRun = cancelManager.transcribe({ meetingId: imported.id })
    await asrStarted
    expect(receivedMime).toBe('audio/mpeg')
    expect(cancelManager.isRunning(imported.id)).toBe(true)

    // Duplicate concurrent call on same meetingId is rejected cleanly
    await expect(cancelManager.transcribe({ meetingId: imported.id })).rejects.toThrow(
      /already running/i
    )

    // Cancel restores recorded status and cleans up active job
    cancelManager.cancel(imported.id)
    await expect(firstRun).rejects.toThrow()
    expect(cancelManager.isRunning(imported.id)).toBe(false)
    expect(repo.get(imported.id)?.status).toBe('recorded')

    // Deleting a meeting mid-transcribe and mid-summarize never throws "Meeting not found"
    const mDelTranscribe = repo.createMeeting({
      title: 'Delete Mid Transcribe',
      appId: 'manual',
      appName: '手动录制',
      status: 'recorded'
    })
    writeFileSync(
      join(mDelTranscribe.dirPath, 'mic.wav'),
      encodeWavPcm16(makeToneSamples(1.5, 16000, 0.25), 16000, 1)
    )
    const deletedDuringTranscribeFetch: FetchLike = async () => {
      repo.delete(mDelTranscribe.id)
      return new Response(JSON.stringify({ text: 'completed after delete' }), { status: 200 })
    }
    const delTranscribeMgr = new PipelineManager({
      configStore,
      secretStore,
      meetingRepo: repo,
      corpusService: corpus,
      templateService: templates,
      db,
      asrClient: new AsrClient({ fetchImpl: deletedDuringTranscribeFetch, baseRetryDelayMs: 1 })
    })
    await expect(delTranscribeMgr.transcribe({ meetingId: mDelTranscribe.id })).rejects.toMatchObject(
      { name: 'AbortError' }
    )
    expect(delTranscribeMgr.isRunning(mDelTranscribe.id)).toBe(false)

    const mDelSummarize = repo.createMeeting({
      title: 'Delete Mid Summarize',
      appId: 'manual',
      appName: '手动录制',
      status: 'transcribed'
    })
    repo.saveTranscript(mDelSummarize.id, [
      {
        id: 'seg-1',
        startSec: 0,
        endSec: 2,
        track: 'mic',
        speaker: '我',
        text: '讨论 OceanBase 迁移方案',
        rawText: '讨论 OceanBase 迁移方案'
      }
    ])
    const deletedDuringSummarizeFetch: FetchLike = async () => {
      repo.delete(mDelSummarize.id)
      throw new Error('upstream disconnect after delete')
    }
    const delSummarizeMgr = new PipelineManager({
      configStore,
      secretStore,
      meetingRepo: repo,
      corpusService: corpus,
      templateService: templates,
      db,
      aiClient: new AiClient({ fetchImpl: deletedDuringSummarizeFetch, baseRetryDelayMs: 1 })
    })
    await expect(delSummarizeMgr.summarize({ meetingId: mDelSummarize.id })).rejects.toThrow(
      /upstream disconnect/
    )
    expect(delSummarizeMgr.isRunning(mDelSummarize.id)).toBe(false)

    db.close()
  })

  it('prevents summary truncation via finishReason detection, HTTP 400 max_tokens fallback, and seamless multi-turn auto-continuation', async () => {
    // 1. Structural truncation heuristics & seam-deduplicating merge
    expect(looksAbruptlyTruncated('## 四、后续待办\n- [ ] 推进重构 [16:22]\n- [ ]')).toBe(true)
    expect(looksAbruptlyTruncated('## 四、后续待办\n- [ ] 推进重构 [16:22]。')).toBe(false)
    expect(
      mergeContinuationText(
        '## 四、后续待办\n- [ ] 推进重构 [16:22]\n- [ ]',
        '- [ ] **完成接口联调** — 后端团队 [18:10]。'
      )
    ).toBe('## 四、后续待办\n- [ ] 推进重构 [16:22]\n- [ ] **完成接口联调** — 后端团队 [18:10]。')
    expect(
      mergeContinuationText(
        '## 四、后续待办\n- [ ]',
        '**完成压测报告** — QA [19:00]。'
      )
    ).toBe('## 四、后续待办\n- [ ] **完成压测报告** — QA [19:00]。')

    // 2. Adaptive HTTP 400 max_tokens ceiling recovery (e.g. DeepSeek 8192 cap) & max_completion_tokens fallback
    const seenMaxTokens: number[] = []
    const capFallbackFetch: FetchLike = async (_url, init) => {
      const payload = JSON.parse(String(init?.body)) as { max_tokens?: number }
      seenMaxTokens.push(payload.max_tokens ?? 0)
      if ((payload.max_tokens ?? 0) > 8192) {
        return new Response(
          JSON.stringify({ error: { message: 'Invalid max_tokens: must be between 1 and 8192' } }),
          { status: 400 }
        )
      }
      return makeSseResponse([
        'data: {"choices":[{"delta":{"content":"完整输出结束。"},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n'
      ])
    }
    const capClient = new AiClient({ fetchImpl: capFallbackFetch, baseRetryDelayMs: 1 })
    const capRes = await capClient.streamChatWithResult({
      provider: 'openai',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
      apiKey: 'sk-ds',
      systemPrompt: 'sys',
      userPrompt: 'usr',
      maxTokens: 16384
    })
    expect(seenMaxTokens).toEqual([16384, 8192])
    expect(capRes.text).toBe('完整输出结束。')
    expect(capRes.truncated).toBe(false)

    // 3. End-to-end PipelineManager auto-continuation when Gemini hits MAX_TOKENS mid-checkbox `- [ ]`
    const root = makeTempDir('meeting-relay-trunc-')
    const configStore = new ConfigStore({ dataRoot: root })
    configStore.update({
      ai: {
        presetId: 'gemini',
        provider: 'gemini',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        model: 'gemini-2.5-flash',
        defaultTemplateId: 'general-meeting',
        autoRenameTitle: false
      }
    })
    const secretStore = new SecretStore({ dataRoot: root, safeStorage: null })
    secretStore.set('aiApiKey', 'AIza-test')

    const db = new MeetingDatabase(join(root, 'meeting-relay.sqlite'))
    const repo = new MeetingRepo(db, root)
    const corpus = new CorpusService(db)
    const templates = new TemplateService(db)

    const meeting = repo.createMeeting({
      title: '2026-12-25 14:00 遥操作研发周会',
      appId: 'feishu',
      appName: '飞书 / Lark',
      status: 'transcribed'
    })
    repo.saveTranscript(meeting.id, [
      {
        id: 'seg-1',
        startSec: 982,
        endSec: 1013,
        track: 'mic',
        speaker: '我',
        text: '持续推进 TeleXperience 软件重构及机器人通用适配优化，同时下周完成测试台联调。',
        rawText: '持续推进 TeleXperience 软件重构及机器人通用适配优化，同时下周完成测试台联调。'
      }
    ])

    let streamRounds = 0
    const geminiTruncFetch: FetchLike = async (_url, init) => {
      streamRounds++
      const payload = JSON.parse(String(init?.body)) as {
        contents: Array<{ role: string; parts: Array<{ text: string }> }>
        generationConfig?: { maxOutputTokens?: number }
      }
      expect(payload.generationConfig?.maxOutputTokens).toBeGreaterThanOrEqual(16384)

      if (streamRounds === 1) {
        return makeSseResponse([
          `data: ${JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: '## 四、后续待办（Action Items）\n\n- [ ] **持续推进 TeleXperience 软件重构** — 研发团队 [16:22]\n- [ ]'
                    }
                  ]
                },
                finishReason: 'MAX_TOKENS'
              }
            ]
          })}\n\n`
        ])
      }

      // Round 2 MUST carry prior assistant output as `model` turn for seamless continuation
      expect(payload.contents).toHaveLength(3)
      expect(payload.contents[1].role).toBe('model')
      expect(payload.contents[1].parts[0].text).toContain('- [ ]')

      return makeSseResponse([
        `data: ${JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: '- [ ] **完成测试台联调验收** — 硬件与软件组 / 下周五 [16:53]。'
                  }
                ]
              },
              finishReason: 'STOP'
            }
          ]
        })}\n\n`
      ])
    }

    const mgr = new PipelineManager({
      configStore,
      secretStore,
      meetingRepo: repo,
      corpusService: corpus,
      templateService: templates,
      db,
      aiClient: new AiClient({ fetchImpl: geminiTruncFetch, baseRetryDelayMs: 1 })
    })

    const completed = await mgr.summarize({ meetingId: meeting.id })
    expect(streamRounds).toBe(2)
    expect(completed.status).toBe('completed')
    expect(completed.summaryMarkdown).toContain('持续推进 TeleXperience 软件重构')
    expect(completed.summaryMarkdown).toContain('- [ ] **完成测试台联调验收** — 硬件与软件组 / 下周五 [16:53]。')
    expect(completed.summaryMarkdown).not.toContain('- [ ]- [ ]')

    db.close()
  })
})

describe('ASR root-cause hardening & zero-config auto-adaptation', () => {
  it('immediately aborts sibling workers on first failure and prevents zombie progress or DB stage overwrite', async () => {
    const root = makeTempDir('meeting-relay-zombie-')
    const configStore = new ConfigStore({ dataRoot: root })
    configStore.update({
      asr: {
        provider: 'custom',
        protocol: 'openai',
        baseUrl: 'https://api.io-ai.tech/v1',
        model: 'Qwen3-ASR-1.7B',
        chunkSeconds: 20,
        asyncMode: 'off',
        concurrency: 3,
        autoTranscribe: false
      },
      ai: { autoSummarize: false }
    })
    const secretStore = new SecretStore({ dataRoot: root, safeStorage: null })
    secretStore.set('asrApiKey', 'sk-test')

    const db = new MeetingDatabase(join(root, 'meeting-relay.sqlite'))
    const repo = new MeetingRepo(db, root)
    const corpus = new CorpusService(db)
    const templates = new TemplateService(db)

    const meeting = repo.createMeeting({
      title: 'Zombie Worker Abort Test',
      appId: 'manual',
      appName: '手动录制',
      status: 'recorded'
    })

    // 55s continuous WAV at chunkSeconds=20 -> 3 chunks running concurrently
    const sr = 16000
    writeFileSync(
      join(meeting.dirPath, 'system.wav'),
      encodeWavPcm16(makeToneSamples(55, sr, 0.25), sr, 1)
    )
    repo.refreshAudioMetadata(meeting.id)

    let siblingWasAborted = false
    let resolveSiblingStarted!: () => void
    const siblingStarted = new Promise<void>((resolve) => {
      resolveSiblingStarted = resolve
    })

    const zombieCheckFetch: FetchLike = async (_url, init) => {
      const form = init?.body as FormData
      const file = form.get('file') as { name?: string } | null
      const fileName = file?.name ?? ''

      if (fileName.includes('001')) {
        // Wait until sibling chunk #002 is definitely in-flight before failing permanently with 429
        await siblingStarted
        return new Response(
          JSON.stringify({ error: { message: 'Quota exceeded on upstream node' } }),
          { status: 429, headers: { 'Retry-After': '0' } }
        )
      }
      if (fileName.includes('002')) {
        resolveSiblingStarted()
      }
      // Sibling worker stays in-flight until aborted; if NOT aborted, it would resolve later as a zombie!
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 5_000)
        init?.signal?.addEventListener(
          'abort',
          () => {
            siblingWasAborted = true
            clearTimeout(timer)
            reject(new DOMException('Sibling aborted', 'AbortError'))
          },
          { once: true }
        )
      })
      return new Response(JSON.stringify({ text: 'zombie response should never arrive' }), {
        status: 200
      })
    }

    const mgr = new PipelineManager({
      configStore,
      secretStore,
      meetingRepo: repo,
      corpusService: corpus,
      templateService: templates,
      db,
      asrClient: new AsrClient({ fetchImpl: zombieCheckFetch, baseRetryDelayMs: 1 })
    })

    const progressEvents: PipelineProgressEvent[] = []
    mgr.onProgress((evt) => {
      progressEvents.push(evt)
    })

    await expect(mgr.transcribe({ meetingId: meeting.id })).rejects.toThrow(
      /HTTP 429.*Quota exceeded on upstream node/
    )

    // Allow any stray timers/microtasks to flush
    await new Promise((r) => setTimeout(r, 30))

    expect(siblingWasAborted).toBe(true)
    expect(mgr.isRunning(meeting.id)).toBe(false)
    expect(repo.get(meeting.id)?.status).toBe('error')

    // Every emitted progress event must carry a jobId, and ZERO non-terminal events may occur after 'error'
    expect(progressEvents.length).toBeGreaterThan(0)
    expect(progressEvents.every((e) => typeof e.jobId === 'string' && e.jobId.length > 0)).toBe(true)
    const errorIdx = progressEvents.findIndex((e) => e.stage === 'error')
    expect(errorIdx).toBeGreaterThanOrEqual(0)
    expect(progressEvents.slice(errorIdx + 1)).toHaveLength(0)

    // Verify DB pipeline job stayed in failed/error state (never overwritten back to transcribing)
    const jobRow = db.connection
      .prepare('SELECT status, stage FROM pipeline_jobs WHERE meeting_id = ? ORDER BY rowid DESC LIMIT 1')
      .get(meeting.id) as { status: string; stage: string } | undefined
    expect(jobRow?.status).toBe('failed')
    expect(jobRow?.stage).toBe('error')

    // Verify summarize() Map-Reduce also immediately aborts sibling worker on first failure
    const longSegments = Array.from({ length: 80 }, (_, i) => ({
      id: `seg-${i}`,
      startSec: i * 10,
      endSec: i * 10 + 8,
      track: 'system' as const,
      speaker: '说话人 1',
      text: `第 ${i + 1} 段关于系统架构升级、预算核对与研发排期里程碑的完整记录内容。`,
      rawText: `第 ${i + 1} 段关于系统架构升级、预算核对与研发排期里程碑的完整记录内容。`
    }))
    repo.saveTranscript(meeting.id, longSegments)
    secretStore.set('aiApiKey', 'sk-ai-test')
    configStore.update({ ai: { defaultTemplateId: 'general-meeting' } })

    let mapReqCount = 0
    let mapSiblingAborted = false
    let resolveMapSiblingStarted!: () => void
    const mapSiblingStarted = new Promise<void>((resolve) => {
      resolveMapSiblingStarted = resolve
    })
    const zombieMapFetch: FetchLike = async (_url, init) => {
      const idx = ++mapReqCount
      if (idx === 1) {
        await mapSiblingStarted
        return new Response(JSON.stringify({ error: { message: 'Map AI failed' } }), { status: 400 })
      }
      if (idx === 2) {
        resolveMapSiblingStarted()
      }
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 5_000)
        init?.signal?.addEventListener(
          'abort',
          () => {
            mapSiblingAborted = true
            clearTimeout(timer)
            reject(new DOMException('Map sibling aborted', 'AbortError'))
          },
          { once: true }
        )
      })
      return new Response(JSON.stringify({ choices: [{ message: { content: 'zombie' } }] }), {
        status: 200
      })
    }
    const mapMgr = new PipelineManager({
      configStore,
      secretStore,
      meetingRepo: repo,
      corpusService: corpus,
      templateService: templates,
      db,
      aiClient: new AiClient({ fetchImpl: zombieMapFetch, baseRetryDelayMs: 1 }),
      mapConcurrency: 2,
      singlePassCharBudget: 4000,
      mapChunkCharSize: 2000
    })
    const sumEvents: PipelineProgressEvent[] = []
    mapMgr.onProgress((evt) => sumEvents.push(evt))
    await expect(mapMgr.summarize({ meetingId: meeting.id })).rejects.toThrow(/Map AI failed/)
    await new Promise((r) => setTimeout(r, 20))
    expect(mapSiblingAborted).toBe(true)
    const sumErrIdx = sumEvents.findIndex((e) => e.stage === 'error')
    expect(sumErrIdx).toBeGreaterThanOrEqual(0)
    expect(sumEvents.slice(sumErrIdx + 1)).toHaveLength(0)

    // Also test cancel() when NO active job exists (e.g., renderer stuck on stale 'transcribing' status)
    repo.updateState(meeting.id, { status: 'transcribing', errorMessage: null })
    const cleanupEvents: PipelineProgressEvent[] = []
    const offCleanup = mgr.onProgress((evt) => cleanupEvents.push(evt))
    mgr.cancel(meeting.id)
    offCleanup()
    expect(repo.get(meeting.id)?.status).toBe('transcribed')
    expect(cleanupEvents.some((e) => e.meetingId === meeting.id && e.stage === 'done')).toBe(true)

    db.close()
  })

  it('protects slow response.text() body reads under timeoutMs and caps TimeoutError retries at 2', async () => {
    let attempts = 0
    const slowBodyFetch: FetchLike = async () => {
      attempts++
      // Headers arrive immediately (HTTP 200), but body stream stalls forever
      const neverEndingStream = new ReadableStream<Uint8Array>({
        start() {
          // Intentionally never enqueue or close
        }
      })
      return new Response(neverEndingStream, { status: 200 })
    }

    const client = new AsrClient({ fetchImpl: slowBodyFetch, baseRetryDelayMs: 5 })
    const startedAt = Date.now()
    await expect(
      client.transcribeChunk(
        {
          index: 0,
          buffer: encodeWavPcm16(makeToneSamples(1, 16000, 0.2), 16000, 1),
          fileName: 'slow.wav',
          mimeType: 'audio/wav',
          offsetSec: 0,
          durationSec: 1,
          rms: 0.2
        },
        'system',
        {
          protocol: 'openai',
          baseUrl: 'https://api.io-ai.tech/v1',
          model: 'Qwen3-ASR-1.7B',
          apiKey: 'sk-test',
          timeoutMs: 60,
          maxRetries: 5
        }
      )
    ).rejects.toThrow(/timed out/i)

    const elapsedMs = Date.now() - startedAt
    // TimeoutError retries at most 2 times (3 total attempts, even when maxRetries=5)
    expect(attempts).toBe(3)
    expect(elapsedMs).toBeLessThan(2000)
  })

  it('preserves upstream detail on HTTP 401/403/404/429 and applies warmup-safe AIMD concurrency (custom WAN 1..2 & 429 lock, LAN 1->3->4 warmup, cloud 3..4)', async () => {
    // 1. Unit-test warmup-safe AIMD controller rules
    // Public custom WAN gateway (e.g. api.io-ai.tech): starts conservatively at 1, max 2 after 3 successes,
    // and permanently locks maxLimit = 1 for the job on ANY HTTP 429!
    const customAuto = createAdaptiveConcurrencyController({
      configuredConcurrency: 0,
      provider: 'custom',
      baseUrl: 'https://api.io-ai.tech/v1'
    })
    expect(customAuto.getInitialLimit()).toBe(1)
    expect(customAuto.getMaxLimit()).toBe(2)
    expect(customAuto.getLimit()).toBe(1)
    customAuto.onSuccess()
    customAuto.onSuccess()
    expect(customAuto.getLimit()).toBe(1)
    customAuto.onSuccess() // 3rd consecutive clean success -> ramps 1 -> 2
    expect(customAuto.getLimit()).toBe(2)
    customAuto.onSuccess()
    customAuto.onSuccess()
    customAuto.onSuccess()
    expect(customAuto.getLimit()).toBe(2) // capped at 2
    customAuto.onRateLimit(10)
    expect(customAuto.getLimit()).toBe(1) // immediately drops to 1 on 429
    expect(customAuto.getMaxLimit()).toBe(1) // permanently locked at 1 for the rest of the job
    for (let i = 0; i < 6; i++) {
      customAuto.onSuccess()
    }
    expect(customAuto.getLimit()).toBe(1)

    // Local / LAN private IP (e.g. 192.168.1.18, localhost, 10.x.x.x, 172.16-31.x.x):
    // starts with 1 warmup chunk, jumps immediately to 3 on first success, and up to 4 after 3 more successes!
    for (const lanUrl of [
      'http://192.168.1.18:8001/v1',
      'http://localhost:8080/v1',
      'http://10.0.0.5:8001/v1',
      'http://172.16.1.2:8001/v1',
      'http://gpu-box.local:8001/v1'
    ]) {
      const lanAuto = createAdaptiveConcurrencyController({
        configuredConcurrency: 0,
        provider: 'custom',
        baseUrl: lanUrl
      })
      expect(lanAuto.getInitialLimit()).toBe(1)
      expect(lanAuto.getMaxLimit()).toBe(4)
      expect(lanAuto.getLimit()).toBe(1)
      lanAuto.onSuccess() // chunk 1 warm -> jump immediately to 3
      expect(lanAuto.getLimit()).toBe(3)
      lanAuto.onSuccess()
      lanAuto.onSuccess()
      expect(lanAuto.getLimit()).toBe(3)
      lanAuto.onSuccess() // 3 more successes -> 4
      expect(lanAuto.getLimit()).toBe(4)
    }

    // High-concurrency cloud presets: initial=3, max=4, AIMD recovery after 429
    const cloudAuto = createAdaptiveConcurrencyController({
      configuredConcurrency: 0,
      provider: 'openai-whisper',
      baseUrl: 'https://api.openai.com/v1'
    })
    expect(cloudAuto.getInitialLimit()).toBe(3)
    expect(cloudAuto.getMaxLimit()).toBe(4)
    expect(cloudAuto.getLimit()).toBe(3)
    cloudAuto.onRateLimit(10)
    expect(cloudAuto.getLimit()).toBe(1) // immediately drops to 1 on 429
    cloudAuto.onSuccess()
    cloudAuto.onSuccess()
    expect(cloudAuto.getLimit()).toBe(1)
    cloudAuto.onSuccess() // 3rd consecutive clean success -> ramps up 1 -> 2
    expect(cloudAuto.getLimit()).toBe(2)
    cloudAuto.onSuccess()
    cloudAuto.onSuccess()
    cloudAuto.onSuccess() // 3 more -> ramps up 2 -> 3
    expect(cloudAuto.getLimit()).toBe(3)
    cloudAuto.onSuccess()
    cloudAuto.onSuccess()
    cloudAuto.onSuccess() // 3 more -> ramps up 3 -> 4 (cap)
    expect(cloudAuto.getLimit()).toBe(4)
    cloudAuto.onSuccess()
    cloudAuto.onSuccess()
    cloudAuto.onSuccess()
    expect(cloudAuto.getLimit()).toBe(4) // capped at 4

    // Explicit configured concurrency > 0 honors cap, AND on 429 still drops and locks maxLimit = 1!
    const explicitTwo = createAdaptiveConcurrencyController({
      configuredConcurrency: 2,
      provider: 'custom',
      baseUrl: 'https://api.io-ai.tech/v1'
    })
    expect(explicitTwo.getInitialLimit()).toBe(2)
    expect(explicitTwo.getMaxLimit()).toBe(2)
    expect(explicitTwo.getLimit()).toBe(2)
    explicitTwo.onRateLimit(10)
    expect(explicitTwo.getLimit()).toBe(1)
    expect(explicitTwo.getMaxLimit()).toBe(1)
    explicitTwo.onSuccess()
    explicitTwo.onSuccess()
    explicitTwo.onSuccess()
    expect(explicitTwo.getLimit()).toBe(1)

    // Explicit configured concurrency > 1 on LAN warms up chunk #1 with 1 request first, then opens to cap
    const explicitLanThree = createAdaptiveConcurrencyController({
      configuredConcurrency: 3,
      provider: 'custom',
      baseUrl: 'http://192.168.1.18:8001/v1'
    })
    expect(explicitLanThree.getInitialLimit()).toBe(1)
    expect(explicitLanThree.getMaxLimit()).toBe(3)
    expect(explicitLanThree.getLimit()).toBe(1)
    explicitLanThree.onSuccess()
    expect(explicitLanThree.getLimit()).toBe(3)

    // Explicit configured concurrency = 1 stays strictly at 1
    const explicitOne = createAdaptiveConcurrencyController({
      configuredConcurrency: 1,
      provider: 'custom',
      baseUrl: 'http://192.168.1.18:8001/v1'
    })
    expect(explicitOne.getLimit()).toBe(1)
    explicitOne.onSuccess()
    explicitOne.onSuccess()
    explicitOne.onSuccess()
    expect(explicitOne.getLimit()).toBe(1)

    // 2. Verify HTTP 401/403/404/429 diagnostics preserve real upstream detail
    for (const [status, detail] of [
      [401, 'Invalid token sk-xxx'],
      [403, 'Account suspended for billing'],
      [404, 'Model Qwen3-ASR-99B not deployed'],
      [429, 'RPM limit 5/min exceeded for tier free']
    ] as const) {
      const diagClient = new AsrClient({
        fetchImpl: async () =>
          new Response(JSON.stringify({ error: { message: detail } }), {
            status,
            headers: status === 429 ? { 'Retry-After': '0' } : undefined
          }),
        baseRetryDelayMs: 1
      })
      await expect(
        diagClient.transcribeChunk(
          {
            index: 0,
            buffer: encodeWavPcm16(makeToneSamples(1, 16000, 0.2), 16000, 1),
            fileName: 'c.wav',
            mimeType: 'audio/wav',
            offsetSec: 0,
            durationSec: 1,
            rms: 0.2
          },
          'mic',
          {
            protocol: 'openai',
            baseUrl: 'https://api.io-ai.tech/v1',
            model: 'Qwen3-ASR-1.7B',
            apiKey: 'sk-test',
            maxRetries: 1
          }
        )
      ).rejects.toThrow(detail)
    }

    // 3. End-to-end AIMD throttle in PipelineManager: starts at concurrency 3, drops to 1 after first 429
    const root = makeTempDir('meeting-relay-aimd-')
    const configStore = new ConfigStore({ dataRoot: root })
    configStore.update({
      asr: {
        provider: 'openai-whisper',
        protocol: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        model: 'whisper-1',
        chunkSeconds: 20,
        asyncMode: 'off',
        concurrency: 3,
        enableDiarization: false
      },
      ai: { autoSummarize: false }
    })
    const secretStore = new SecretStore({ dataRoot: root, safeStorage: null })
    secretStore.set('asrApiKey', 'sk-test')

    const db = new MeetingDatabase(join(root, 'meeting-relay.sqlite'))
    const repo = new MeetingRepo(db, root)
    const corpus = new CorpusService(db)
    const templates = new TemplateService(db)

    const meeting = repo.createMeeting({
      title: 'AIMD Rate Limit Test',
      appId: 'manual',
      appName: '手动录制',
      status: 'recorded'
    })
    // 110s continuous WAV at 20s chunks -> 6 chunks
    writeFileSync(
      join(meeting.dirPath, 'system.wav'),
      encodeWavPcm16(makeToneSamples(110, 16000, 0.25), 16000, 1)
    )
    repo.refreshAudioMetadata(meeting.id)

    let activeCount = 0
    let maxConcurrentAfter429 = 0
    let triggered429 = false
    let finishedAfter429 = 0
    let callSeq = 0

    const aimdFetch: FetchLike = async () => {
      const seq = ++callSeq
      activeCount++
      const observeAfter429 = triggered429 && finishedAfter429 >= 2
      if (observeAfter429 && activeCount > maxConcurrentAfter429) {
        maxConcurrentAfter429 = activeCount
      }

      if (seq === 1) {
        triggered429 = true
        activeCount--
        return new Response(JSON.stringify({ error: { message: 'Slow down' } }), {
          status: 429,
          headers: { 'Retry-After': '0' }
        })
      }

      await new Promise((r) => setTimeout(r, 12))
      activeCount--
      if (triggered429) {
        finishedAfter429++
      }
      return new Response(JSON.stringify({ text: `chunk-${seq}` }), { status: 200 })
    }

    const mgr = new PipelineManager({
      configStore,
      secretStore,
      meetingRepo: repo,
      corpusService: corpus,
      templateService: templates,
      db,
      asrClient: new AsrClient({ fetchImpl: aimdFetch, baseRetryDelayMs: 1 })
    })

    const detail = await mgr.transcribe({ meetingId: meeting.id })
    expect(detail.status).toBe('transcribed')
    expect(detail.segments.length).toBeGreaterThanOrEqual(5)
    // After initial in-flight workers drained following 429, subsequent waves stayed at concurrency 1
    expect(maxConcurrentAfter429).toBe(1)

    db.close()
  })

  it('auto-resplits oversized WAV chunks on HTTP 413, caches maxSyncChunkSec, and preserves timeline offsets', async () => {
    const sr = 16000
    const longWav = encodeWavPcm16(makeToneSamples(60, sr, 0.25), sr, 1)
    const uploadedByteSizes: number[] = []

    const resplitFetch: FetchLike = async (_url, init) => {
      const form = init?.body as FormData
      const blob = form.get('file') as Blob
      const byteSize = blob.size
      uploadedByteSizes.push(byteSize)
      // Reject any WAV longer than ~35s (~1.12 MB at 16kHz mono PCM16) with HTTP 413
      if (byteSize > 35 * sr * 2 + 100) {
        return new Response(
          JSON.stringify({ error: { message: 'Audio exceeds 40-second maximum duration limit' } }),
          { status: 413 }
        )
      }
      return new Response(
        JSON.stringify({
          segments: [{ start: 1.0, end: 5.0, text: `片段(${Math.round((byteSize - 44) / (sr * 2))}s)` }]
        }),
        { status: 200 }
      )
    }

    const client = new AsrClient({ fetchImpl: resplitFetch, baseRetryDelayMs: 1 })
    const segs = await client.transcribeChunk(
      {
        index: 0,
        buffer: longWav,
        fileName: 'system-chunk-001.wav',
        mimeType: 'audio/wav',
        offsetSec: 100,
        durationSec: 60,
        rms: 0.25
      },
      'system',
      {
        protocol: 'openai',
        baseUrl: 'https://api.io-ai.tech/v1',
        model: 'Qwen3-ASR-1.7B',
        apiKey: 'sk-test'
      }
    )

    // 1st attempt got 413, then resplit into >= 2 sub-chunks <= 30s (floor(40 * 0.75) = 30) and succeeded
    expect(uploadedByteSizes.length).toBeGreaterThanOrEqual(3)
    expect(segs.length).toBeGreaterThanOrEqual(2)
    expect(segs[0].startSec).toBeCloseTo(101.0, 1)
    expect(segs[1].startSec).toBeGreaterThan(120)

    const caps = client.getCachedCapabilities('https://api.io-ai.tech/v1', 'Qwen3-ASR-1.7B')
    expect(caps?.maxSyncChunkSec).toBe(30)
  })

  it('supports native async POST /v1/meetings/transcribe polling and maps SPEAKER_00/SPEAKER_01 without collision', async () => {
    // 1. Direct speaker normalization unit checks (no SPEAKER_00 == SPEAKER_01 collision!)
    expect(formatDiarizedSpeaker('SPEAKER_00', 'zh-CN')).toBe('说话人 1')
    expect(formatDiarizedSpeaker('SPEAKER_01', 'zh-CN')).toBe('说话人 2')
    expect(formatDiarizedSpeaker('SPEAKER_02', 'en-US')).toBe('Speaker 3')
    expect(formatDiarizedSpeaker('spk_0', 'zh-CN')).toBe('说话人 1')
    expect(formatDiarizedSpeaker('spk_1', 'zh-CN')).toBe('说话人 2')
    expect(formatDiarizedSpeaker('0', 'zh-CN')).toBe('说话人 1')
    expect(formatDiarizedSpeaker('Speaker 1', 'zh-CN')).toBe('说话人 1')
    expect(formatDiarizedSpeaker('Speaker 2', 'zh-CN')).toBe('说话人 2')
    expect(formatDiarizedSpeaker(1, 'zh-CN')).toBe('说话人 1')
    expect(formatDiarizedSpeaker(2, 'zh-CN')).toBe('说话人 2')

    // 2. End-to-end PipelineManager async meeting transcription with polling & progress mapping
    const root = makeTempDir('meeting-relay-async-')
    const configStore = new ConfigStore({ dataRoot: root })
    configStore.update({
      asr: {
        provider: 'custom',
        protocol: 'auto',
        baseUrl: 'https://api.io-ai.tech', // Bare host URL!
        model: 'Qwen3-ASR-1.7B',
        language: 'zh',
        asyncMode: 'always',
        enableDiarization: true,
        enableCorpusPrompt: true
      },
      ai: { autoSummarize: false }
    })
    const secretStore = new SecretStore({ dataRoot: root, safeStorage: null })
    secretStore.set('asrApiKey', 'sk-newapi')

    const db = new MeetingDatabase(join(root, 'meeting-relay.sqlite'))
    const repo = new MeetingRepo(db, root)
    const corpus = new CorpusService(db)
    const templates = new TemplateService(db)

    corpus.create({
      term: 'Qwen3-ASR',
      aliases: ['千问语音'],
      description: 'ASR model',
      category: '产品',
      enabled: true
    })

    const meeting = repo.createMeeting({
      title: 'Long Single Track Meeting',
      appId: 'manual',
      appName: '导入音频',
      status: 'recorded'
    })
    // 45s single-track WAV (> 30s with enableDiarization: true -> triggers async automatically)
    writeFileSync(
      join(meeting.dirPath, 'system.wav'),
      encodeWavPcm16(makeToneSamples(45, 16000, 0.2), 16000, 1)
    )
    repo.refreshAudioMetadata(meeting.id)

    let pollStep = 0
    let capturedSubmitUrl = ''
    let capturedPollUrl = ''
    let capturedSummarizeFlag = ''
    let capturedDiarizeFlag = ''
    let capturedContext = ''

    const asyncFetch: FetchLike = async (url, init) => {
      const urlStr = String(url)
      if (init?.method === 'POST' && urlStr.endsWith('/v1/meetings/transcribe')) {
        capturedSubmitUrl = urlStr
        const form = init.body as FormData
        capturedSummarizeFlag = String(form.get('summarize'))
        capturedDiarizeFlag = String(form.get('diarize'))
        capturedContext = String(form.get('context') ?? '')
        return new Response(
          JSON.stringify({ job_id: 'job_qwen_123', status: 'queued', stage: 'queued', progress: 0 }),
          { status: 202 }
        )
      }
      if (init?.method === 'GET' && urlStr.includes('/v1/meetings/job_qwen_123')) {
        capturedPollUrl = urlStr
        pollStep++
        if (pollStep === 1) {
          return new Response(
            JSON.stringify({
              job_id: 'job_qwen_123',
              status: 'processing',
              stage: 'diarizing',
              progress: 0.35
            }),
            { status: 200 }
          )
        }
        if (pollStep === 2) {
          return new Response(
            JSON.stringify({
              job_id: 'job_qwen_123',
              status: 'processing',
              stage: 'transcribing',
              progress: 0.72
            }),
            { status: 200 }
          )
        }
        return new Response(
          JSON.stringify({
            job_id: 'job_qwen_123',
            status: 'completed',
            stage: 'done',
            progress: 1.0,
            result: {
              segments: [
                { start: 0.5, end: 4.0, speaker: 'SPEAKER_00', text: '欢迎使用千问语音长音频转写。' },
                { start: 4.4, end: 8.2, speaker: 'SPEAKER_01', text: '收到，说话人分离很准确。' }
              ]
            }
          }),
          { status: 200 }
        )
      }
      return new Response('Unexpected endpoint', { status: 404 })
    }

    const asrClient = new AsrClient({ fetchImpl: asyncFetch, baseRetryDelayMs: 1 })
    const mgr = new PipelineManager({
      configStore,
      secretStore,
      meetingRepo: repo,
      corpusService: corpus,
      templateService: templates,
      db,
      asrClient,
      asyncPollInitialDelayMs: 2,
      asyncPollMaxDelayMs: 5
    })

    const progressStages: string[] = []
    mgr.onProgress((e) => {
      if (e.detail) progressStages.push(e.detail)
    })

    const detail = await mgr.transcribe({ meetingId: meeting.id })
    expect(capturedSubmitUrl).toBe('https://api.io-ai.tech/v1/meetings/transcribe')
    expect(capturedPollUrl).toBe('https://api.io-ai.tech/v1/meetings/job_qwen_123?include_text=true')
    expect(capturedSummarizeFlag).toBe('false')
    expect(capturedDiarizeFlag).toBe('true')
    expect(capturedContext).toContain('Qwen3-ASR')
    expect(pollStep).toBe(3)
    expect(progressStages).toContain('diarizing')
    expect(progressStages).toContain('transcribing')

    expect(detail.status).toBe('transcribed')
    expect(detail.segments).toHaveLength(2)
    expect(detail.segments[0].speaker).toBe('说话人 1')
    expect(detail.segments[0].text).toContain('Qwen3-ASR')
    expect(detail.segments[1].speaker).toBe('说话人 2')
    expect(detail.segments[1].text).toContain('说话人分离很准确')

    expect(
      asrClient.getCachedCapabilities('https://api.io-ai.tech', 'Qwen3-ASR-1.7B')
        ?.supportsAsyncMeetings
    ).toBe(true)

    db.close()
  })

  it('silently falls back from async 404 to local VAD-chunked sync /audio/transcriptions and caches capability', async () => {
    const root = makeTempDir('meeting-relay-async-fb-')
    const configStore = new ConfigStore({ dataRoot: root })
    configStore.update({
      asr: {
        provider: 'openai-whisper',
        protocol: 'auto',
        baseUrl: 'https://api.openai.com/v1',
        model: 'whisper-1',
        chunkSeconds: 85,
        asyncMode: 'always',
        enableDiarization: true
      },
      ai: { autoSummarize: false }
    })
    const secretStore = new SecretStore({ dataRoot: root, safeStorage: null })
    secretStore.set('asrApiKey', 'sk-openai')

    const db = new MeetingDatabase(join(root, 'meeting-relay.sqlite'))
    const repo = new MeetingRepo(db, root)
    const corpus = new CorpusService(db)
    const templates = new TemplateService(db)

    const createMeeting40s = (title: string) => {
      const m = repo.createMeeting({
        title,
        appId: 'manual',
        appName: '手动录制',
        status: 'recorded'
      })
      writeFileSync(
        join(m.dirPath, 'system.wav'),
        encodeWavPcm16(makeToneSamples(40, 16000, 0.2), 16000, 1)
      )
      repo.refreshAudioMetadata(m.id)
      return m
    }

    const m1 = createMeeting40s('First Meeting 40s')
    const m2 = createMeeting40s('Second Meeting 40s')

    let asyncRequests = 0
    let syncRequests = 0

    const fallbackFetch: FetchLike = async (url) => {
      const urlStr = String(url)
      if (urlStr.endsWith('/meetings/transcribe')) {
        asyncRequests++
        return new Response(JSON.stringify({ error: { message: 'Not Found' } }), { status: 404 })
      }
      if (urlStr.endsWith('/audio/transcriptions')) {
        syncRequests++
        return new Response(
          JSON.stringify({
            segments: [{ start: 0.2, end: 2.0, speaker: 'SPEAKER_00', text: '同步降级转写成功' }]
          }),
          { status: 200 }
        )
      }
      return new Response('Unexpected', { status: 500 })
    }

    const asrClient = new AsrClient({ fetchImpl: fallbackFetch, baseRetryDelayMs: 1 })
    const mgr = new PipelineManager({
      configStore,
      secretStore,
      meetingRepo: repo,
      corpusService: corpus,
      templateService: templates,
      db,
      asrClient
    })

    // First meeting probes /v1/meetings/transcribe -> 404 -> caches false -> falls back to sync
    const res1 = await mgr.transcribe({ meetingId: m1.id })
    expect(res1.status).toBe('transcribed')
    expect(res1.segments[0].text).toBe('同步降级转写成功')
    expect(res1.segments[0].speaker).toBe('说话人 1')
    expect(asyncRequests).toBe(1)
    expect(syncRequests).toBe(1)
    expect(
      asrClient.getCachedCapabilities('https://api.openai.com/v1', 'whisper-1')
        ?.supportsAsyncMeetings
    ).toBe(false)

    // Second meeting skips /v1/meetings/transcribe completely thanks to capability cache!
    const res2 = await mgr.transcribe({ meetingId: m2.id })
    expect(res2.status).toBe('transcribed')
    expect(asyncRequests).toBe(1)
    expect(syncRequests).toBe(2)

    db.close()
  })

  it('omits diarize on OpenAI sync fast-lane, progressively downgrades HTTP 400/422 parameters (verbose_json -> json -> bare), and caches learned params', async () => {
    const seenForms: Array<{
      hasDiarize: boolean
      format: string | null
      hasPrompt: boolean
      hasTemp: boolean
    }> = []

    const strictFetch: FetchLike = async (_url, init) => {
      const form = init?.body as FormData
      const snapshot = {
        hasDiarize: form.has('diarize'),
        format: form.get('response_format') as string | null,
        hasPrompt: form.has('prompt'),
        hasTemp: form.has('temperature')
      }
      seenForms.push(snapshot)

      if (snapshot.hasDiarize) {
        return new Response(JSON.stringify({ error: 'diarize param unsupported' }), { status: 422 })
      }
      if (snapshot.format === 'verbose_json') {
        return new Response(JSON.stringify({ error: 'verbose_json unsupported' }), { status: 400 })
      }
      if (snapshot.hasPrompt || snapshot.hasTemp || snapshot.format !== null) {
        return new Response(JSON.stringify({ error: 'extra params unsupported' }), { status: 400 })
      }
      return new Response(
        JSON.stringify({
          words: [
            { start: 0.1, end: 0.5, speaker: 'SPEAKER_00', word: '你好' },
            { start: 0.5, end: 0.9, speaker: 'SPEAKER_00', word: '世界。' },
            { start: 2.5, end: 3.0, speaker: 'SPEAKER_01', word: '收到。' }
          ]
        }),
        { status: 200 }
      )
    }

    const client = new AsrClient({ fetchImpl: strictFetch, baseRetryDelayMs: 1 })
    const chunk = {
      index: 0,
      buffer: encodeWavPcm16(makeToneSamples(3, 16000, 0.2), 16000, 1),
      fileName: 'c.wav',
      mimeType: 'audio/wav',
      offsetSec: 10,
      durationSec: 3,
      rms: 0.2
    }
    const reqCfg = {
      protocol: 'openai' as const,
      baseUrl: 'https://strict-asr.example.com/v1',
      model: 'strict-model',
      apiKey: 'sk-test',
      language: 'zh',
      prompt: '术语列表',
      requestVerboseJson: true,
      enableDiarization: true,
      locale: 'zh-CN' as const
    }

    // Chunk 1 never sends diarize on OpenAI sync, and walks through 3 progressive attempts: verbose_json -> json -> bare
    const segs1 = await client.transcribeChunk(chunk, 'system', reqCfg)
    expect(seenForms).toEqual([
      { hasDiarize: false, format: 'verbose_json', hasPrompt: true, hasTemp: true },
      { hasDiarize: false, format: 'json', hasPrompt: true, hasTemp: true },
      { hasDiarize: false, format: null, hasPrompt: false, hasTemp: false }
    ])
    expect(segs1).toHaveLength(2)
    expect(segs1[0].speaker).toBe('说话人 1')
    expect(segs1[0].text).toBe('你好世界。')
    expect(segs1[1].speaker).toBe('说话人 2')
    expect(segs1[1].text).toBe('收到。')

    // Chunk 2 immediately sends bare in 1 single request using cached capabilities
    const segs2 = await client.transcribeChunk(chunk, 'system', reqCfg)
    expect(seenForms).toHaveLength(4)
    expect(seenForms[3]).toEqual({
      hasDiarize: false,
      format: null,
      hasPrompt: false,
      hasTemp: false
    })
    expect(segs2).toHaveLength(2)
  })

  it('infers protocol: auto (Gemini vs OpenAI), normalizes URLs, probes /v1/meetings in testAsrConnection, and prioritizes ASR models', async () => {
    // 1. Auto protocol inference
    expect(inferAsrProtocol('auto', 'https://generativelanguage.googleapis.com/v1beta', 'anything')).toBe(
      'gemini'
    )
    expect(inferAsrProtocol('auto', 'https://my-proxy.test/v1beta/interactions', 'foo')).toBe('gemini')
    expect(inferAsrProtocol('auto', 'https://my-proxy.test/v1', 'gemini-transcribe-1')).toBe('gemini')
    expect(inferAsrProtocol('auto', 'https://api.io-ai.tech', 'Qwen3-ASR-1.7B')).toBe('openai')
    expect(inferAsrProtocol('openai', 'https://generativelanguage.googleapis.com', 'whisper-1')).toBe(
      'openai'
    )

    // 2. Robust URL normalization
    expect(resolveOpenAiApiBase('https://api.io-ai.tech')).toBe('https://api.io-ai.tech/v1')
    expect(resolveOpenAiApiBase('https://api.io-ai.tech/v1/')).toBe('https://api.io-ai.tech/v1')
    expect(resolveAsrEndpoint('https://api.io-ai.tech')).toBe(
      'https://api.io-ai.tech/v1/audio/transcriptions'
    )
    expect(resolveAsrEndpoint('https://api.io-ai.tech/v1/meetings/transcribe')).toBe(
      'https://api.io-ai.tech/v1/audio/transcriptions'
    )
    expect(resolveAsyncMeetingsTranscribeEndpoint('https://api.io-ai.tech')).toBe(
      'https://api.io-ai.tech/v1/meetings/transcribe'
    )
    expect(resolveAsyncMeetingsTranscribeEndpoint('https://api.io-ai.tech/v1/audio/transcriptions')).toBe(
      'https://api.io-ai.tech/v1/meetings/transcribe'
    )
    expect(resolveAsyncMeetingStatusEndpoint('https://api.io-ai.tech', 'job/1')).toBe(
      'https://api.io-ai.tech/v1/meetings/job%2F1?include_text=true'
    )

    // 3. testAsrConnection resolves 'auto' and probes GET /v1/meetings for capabilities
    const probeUrls: string[] = []
    const probeFetch: FetchLike = async (url, init) => {
      const urlStr = String(url)
      probeUrls.push(`${init?.method ?? 'GET'} ${urlStr}`)
      if (urlStr.endsWith('/v1/audio/transcriptions')) {
        return new Response(JSON.stringify({ text: '' }), { status: 200 })
      }
      if (urlStr.endsWith('/v1/meetings')) {
        return new Response(JSON.stringify({ jobs: [] }), { status: 200 })
      }
      return new Response('Not found', { status: 404 })
    }

    const client = new AsrClient({ fetchImpl: probeFetch, baseRetryDelayMs: 1 })
    const testRes = await client.testAsrConnection({
      protocol: 'auto',
      baseUrl: 'https://api.io-ai.tech',
      model: 'Qwen3-ASR-1.7B',
      apiKey: 'sk-test'
    })
    expect(testRes.ok).toBe(true)
    expect(testRes.capabilities?.protocol).toBe('openai')
    expect(testRes.capabilities?.supportsAsyncMeetings).toBe(true)
    expect(probeUrls).toEqual([
      'POST https://api.io-ai.tech/v1/audio/transcriptions',
      'GET https://api.io-ai.tech/v1/meetings'
    ])

    // 4. Custom proxy with gemini-* model auto-falls back from OpenAI 404 to Gemini protocol & caches it
    let proxyCalls = 0
    const geminiFallbackFetch: FetchLike = async (url) => {
      proxyCalls++
      const urlStr = String(url)
      if (urlStr.includes('/audio/transcriptions')) {
        return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 })
      }
      if (urlStr.includes(':generateContent')) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [{ text: '[{"start":0,"end":1,"speaker":"Speaker 1","text":"Gemini自动回退成功"}]' }]
                }
              }
            ]
          }),
          { status: 200 }
        )
      }
      return new Response('Not found', { status: 404 })
    }

    const fbClient = new AsrClient({ fetchImpl: geminiFallbackFetch, baseRetryDelayMs: 1 })
    const fbSegs = await fbClient.transcribeChunk(
      {
        index: 0,
        buffer: encodeWavPcm16(makeToneSamples(1, 16000, 0.2), 16000, 1),
        fileName: 'c.wav',
        mimeType: 'audio/wav',
        offsetSec: 0,
        durationSec: 1,
        rms: 0.2
      },
      'mic',
      {
        protocol: 'openai',
        baseUrl: 'https://custom-gateway.test/v1',
        model: 'gemini-2.5-flash',
        apiKey: 'sk-test'
      }
    )
    expect(proxyCalls).toBe(2)
    expect(fbSegs[0].text).toBe('Gemini自动回退成功')
    expect(
      fbClient.getCachedCapabilities('https://custom-gateway.test/v1', 'gemini-2.5-flash')
        ?.resolvedProtocol
    ).toBe('gemini')

    // 5. ASR model ordering prioritizes Qwen3-ASR / transcribe / Paraformer / FunASR / SenseVoice / Whisper
    const ordered = parseAsrModelListResponse(
      JSON.stringify({
        data: [
          { id: 'gpt-4o-mini' },
          { id: 'whisper-1' },
          { id: 'paraformer-v2' },
          { id: 'Qwen3-ASR-1.7B' },
          { id: 'FunAudioLLM/SenseVoiceSmall' },
          { id: 'funasr-nano' }
        ]
      }),
      'openai'
    )
    expect(ordered[0].id).toBe('Qwen3-ASR-1.7B')
    expect(ordered[ordered.length - 1].id).toBe('gpt-4o-mini')

    // 6. Regression: GET /v1/meetings returning HTTP 200 HTML SPA page must NOT false-positive supportsAsyncMeetings
    const htmlProbeFetch: FetchLike = async (url) => {
      const urlStr = String(url)
      if (urlStr.endsWith('/v1/audio/transcriptions')) {
        return new Response(JSON.stringify({ text: '' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      }
      if (urlStr.endsWith('/v1/meetings')) {
        return new Response('<!DOCTYPE html><html><body>SPA Fallback</body></html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' }
        })
      }
      return new Response('Not Found', { status: 404 })
    }
    const htmlProbeClient = new AsrClient({ fetchImpl: htmlProbeFetch, baseRetryDelayMs: 1 })
    const htmlProbeRes = await htmlProbeClient.testAsrConnection({
      protocol: 'auto',
      baseUrl: 'https://spa-proxy.example.com/v1',
      model: 'whisper-1',
      apiKey: 'sk-test'
    })
    expect(htmlProbeRes.ok).toBe(true)
    expect(htmlProbeRes.capabilities?.supportsAsyncMeetings).toBe(false)
    expect(
      htmlProbeClient.getCachedCapabilities('https://spa-proxy.example.com/v1', 'whisper-1')
        ?.supportsAsyncMeetings
    ).toBe(false)

    // 7. Regression: async polling checks failed BEFORE stage==='done' and does not return early on processing + stage==='done'
    const sampleWav = encodeWavPcm16(makeToneSamples(1, 16000, 0.2), 16000, 1)
    const failedDoneClient = new AsrClient({
      fetchImpl: async (url, init) => {
        const urlStr = String(url)
        if (init?.method === 'POST' && urlStr.endsWith('/v1/meetings/transcribe')) {
          return new Response(JSON.stringify({ job_id: 'job_fail_done', status: 'queued' }), {
            status: 202
          })
        }
        return new Response(
          JSON.stringify({
            job_id: 'job_fail_done',
            status: 'failed',
            stage: 'done',
            error: 'Upstream worker OOM'
          }),
          { status: 200 }
        )
      },
      baseRetryDelayMs: 1
    })
    await expect(
      failedDoneClient.transcribeMeetingAsync({
        baseUrl: 'https://api.io-ai.tech/v1',
        model: 'Qwen3-ASR-1.7B',
        apiKey: 'sk-test',
        fileBuffer: sampleWav,
        fileName: 'test.wav',
        mimeType: 'audio/wav',
        track: 'system',
        pollInitialDelayMs: 2,
        pollMaxDelayMs: 5
      })
    ).rejects.toThrow(/Upstream worker OOM/)

    let processingStagePolls = 0
    const processingStageDoneClient = new AsrClient({
      fetchImpl: async (url, init) => {
        const urlStr = String(url)
        if (init?.method === 'POST' && urlStr.endsWith('/v1/meetings/transcribe')) {
          return new Response(JSON.stringify({ job_id: 'job_proc_done', status: 'queued' }), {
            status: 202
          })
        }
        processingStagePolls++
        if (processingStagePolls === 1) {
          return new Response(
            JSON.stringify({
              job_id: 'job_proc_done',
              status: 'processing',
              stage: 'done',
              progress: 0.99
            }),
            { status: 200 }
          )
        }
        return new Response(
          JSON.stringify({
            job_id: 'job_proc_done',
            status: 'completed',
            stage: 'done',
            progress: 1.0,
            result: {
              segments: [{ start: 0, end: 1.2, speaker: 'SPEAKER_00', text: '完整结果已落盘' }]
            }
          }),
          { status: 200 }
        )
      },
      baseRetryDelayMs: 1
    })
    const procDoneRes = await processingStageDoneClient.transcribeMeetingAsync({
      baseUrl: 'https://api.io-ai.tech/v1',
      model: 'Qwen3-ASR-1.7B',
      apiKey: 'sk-test',
      fileBuffer: sampleWav,
      fileName: 'test.wav',
      mimeType: 'audio/wav',
      track: 'system',
      pollInitialDelayMs: 2,
      pollMaxDelayMs: 5
    })
    expect(processingStagePolls).toBe(2)
    expect(procDoneRes.supported).toBe(true)
    if (procDoneRes.supported) {
      expect(procDoneRes.segments).toHaveLength(1)
      expect(procDoneRes.segments[0].text).toBe('完整结果已落盘')
      expect(procDoneRes.segments[0].speaker).toBe('说话人 1')
    }
  })

  it('detects NewAPI async capability via OPTIONS /v1/meetings/transcribe without cache poisoning and distinguishes OpenAI 404', async () => {
    // 1. NewAPI v1.0.0-rc.51: GET /v1/meetings -> 404, OPTIONS /v1/meetings/transcribe -> 405 => supportsAsyncMeetings: true
    const newApiCalls: string[] = []
    const newApiFetch: FetchLike = async (url, init) => {
      const method = (init?.method ?? 'GET').toUpperCase()
      const urlStr = String(url)
      newApiCalls.push(`${method} ${urlStr}`)
      if (method === 'POST' && urlStr.endsWith('/v1/audio/transcriptions')) {
        return new Response(JSON.stringify({ text: '' }), { status: 200 })
      }
      if (method === 'GET' && urlStr.endsWith('/v1/meetings')) {
        return new Response(JSON.stringify({ error: { message: 'Invalid URL (GET /v1/meetings)' } }), {
          status: 404
        })
      }
      if (method === 'OPTIONS' && urlStr.endsWith('/v1/meetings/transcribe')) {
        return new Response('', { status: 405 })
      }
      return new Response('Not Found', { status: 404 })
    }

    const newApiClient = new AsrClient({ fetchImpl: newApiFetch, baseRetryDelayMs: 1 })
    const newApiRes = await newApiClient.testAsrConnection({
      protocol: 'auto',
      baseUrl: 'https://api.io-ai.tech',
      model: 'Qwen3-ASR-1.7B',
      apiKey: 'sk-newapi'
    })
    expect(newApiRes.ok).toBe(true)
    expect(newApiRes.capabilities?.supportsAsyncMeetings).toBe(true)
    expect(
      newApiClient.getCachedCapabilities('https://api.io-ai.tech', 'Qwen3-ASR-1.7B')
        ?.supportsAsyncMeetings
    ).toBe(true)
    expect(newApiCalls).toEqual([
      'POST https://api.io-ai.tech/v1/audio/transcriptions',
      'GET https://api.io-ai.tech/v1/meetings',
      'OPTIONS https://api.io-ai.tech/v1/meetings/transcribe'
    ])

    // 2. Standard OpenAI: GET /v1/meetings -> 404, OPTIONS /v1/meetings/transcribe -> 404 => supportsAsyncMeetings: false
    const openAiFetch: FetchLike = async (url, init) => {
      const method = (init?.method ?? 'GET').toUpperCase()
      const urlStr = String(url)
      if (method === 'POST' && urlStr.endsWith('/v1/audio/transcriptions')) {
        return new Response(JSON.stringify({ text: '' }), { status: 200 })
      }
      return new Response(JSON.stringify({ error: { message: 'Not Found' } }), { status: 404 })
    }

    const openAiClient = new AsrClient({ fetchImpl: openAiFetch, baseRetryDelayMs: 1 })
    const openAiRes = await openAiClient.testAsrConnection({
      protocol: 'auto',
      baseUrl: 'https://api.openai.com/v1',
      model: 'whisper-1',
      apiKey: 'sk-openai'
    })
    expect(openAiRes.ok).toBe(true)
    expect(openAiRes.capabilities?.supportsAsyncMeetings).toBe(false)
    expect(
      openAiClient.getCachedCapabilities('https://api.openai.com/v1', 'whisper-1')
        ?.supportsAsyncMeetings
    ).toBe(false)

    // 3. Inconclusive OPTIONS (network failure after GET /v1/meetings 404) must NOT poison cache to false
    const flakyProbeFetch: FetchLike = async (url, init) => {
      const method = (init?.method ?? 'GET').toUpperCase()
      const urlStr = String(url)
      if (method === 'POST' && urlStr.endsWith('/v1/audio/transcriptions')) {
        return new Response(JSON.stringify({ text: '' }), { status: 200 })
      }
      if (method === 'GET' && urlStr.endsWith('/v1/meetings')) {
        return new Response('Not Found', { status: 404 })
      }
      throw new TypeError('fetch failed')
    }
    const flakyClient = new AsrClient({ fetchImpl: flakyProbeFetch, baseRetryDelayMs: 1 })
    const flakyRes = await flakyClient.testAsrConnection({
      protocol: 'auto',
      baseUrl: 'https://hk.api.io-ai.tech/v1',
      model: 'Qwen3-ASR-1.7B',
      apiKey: 'sk-newapi'
    })
    expect(flakyRes.ok).toBe(true)
    expect(flakyRes.capabilities?.supportsAsyncMeetings).toBeUndefined()
    expect(
      flakyClient.getCachedCapabilities('https://hk.api.io-ai.tech/v1', 'Qwen3-ASR-1.7B')
        ?.supportsAsyncMeetings
    ).toBeUndefined()
  })

  it('retries minimal FormData on async 400/422, supports transient async fallback without poisoning cache, and hard-fails on 401/429 or always mode', async () => {
    // 1. Minimal FormData retry on HTTP 400/422 succeeds via async without falling back to sync
    const seenAsyncForms: Array<{ hasPrompt: boolean; hasContext: boolean; hasDiarize: boolean; hasModel: boolean; lang: string | null }> = []
    const minimalRetryFetch: FetchLike = async (url, init) => {
      const urlStr = String(url)
      if (init?.method === 'POST' && urlStr.endsWith('/v1/meetings/transcribe')) {
        const form = init.body as FormData
        const snapshot = {
          hasPrompt: form.has('prompt'),
          hasContext: form.has('context'),
          hasDiarize: form.has('diarize'),
          hasModel: form.has('model'),
          lang: form.get('language') as string | null
        }
        seenAsyncForms.push(snapshot)
        if (snapshot.hasPrompt || snapshot.hasDiarize || snapshot.hasContext) {
          return new Response(JSON.stringify({ error: { message: 'Unsupported optional param' } }), {
            status: 422
          })
        }
        return new Response(
          JSON.stringify({
            job_id: 'job_minimal_ok',
            status: 'completed',
            result: { segments: [{ start: 0, end: 2.0, text: '极简表单异步成功' }] }
          }),
          { status: 200 }
        )
      }
      return new Response('Unexpected', { status: 404 })
    }

    const minimalClient = new AsrClient({ fetchImpl: minimalRetryFetch, baseRetryDelayMs: 1 })
    const minimalRes = await minimalClient.transcribeMeetingAsync({
      baseUrl: 'https://api.io-ai.tech/v1',
      model: 'Qwen3-ASR-1.7B',
      apiKey: 'sk-test',
      language: 'zh',
      prompt: '专有名词列表',
      context: '专有名词列表',
      enableDiarization: true,
      fileBuffer: encodeWavPcm16(makeToneSamples(2, 16000, 0.2), 16000, 1),
      fileName: 'meeting.wav',
      mimeType: 'audio/wav',
      track: 'system',
      allowSyncFallback: true
    })
    expect(seenAsyncForms).toEqual([
      { hasPrompt: true, hasContext: true, hasDiarize: true, hasModel: true, lang: 'zh' },
      { hasPrompt: false, hasContext: false, hasDiarize: false, hasModel: true, lang: 'zh' }
    ])
    expect(minimalRes.supported).toBe(true)
    if (minimalRes.supported) {
      expect(minimalRes.segments[0].text).toBe('极简表单异步成功')
    }

    // 2. Direct transcribeMeetingAsync transient fallback tests (413, 502, 400, network) + shortened 2-attempt default
    const sampleWav = encodeWavPcm16(makeToneSamples(2, 16000, 0.2), 16000, 1)
    const runDirectAsync = async (
      allowSyncFallback: boolean,
      handler: () => Promise<Response>
    ) => {
      let calls = 0
      const client = new AsrClient({
        fetchImpl: async () => {
          calls++
          return handler()
        },
        baseRetryDelayMs: 1
      })
      const result = await client.transcribeMeetingAsync({
        baseUrl: 'https://api.io-ai.tech/v1',
        model: 'Qwen3-ASR-1.7B',
        apiKey: 'sk-newapi',
        fileBuffer: sampleWav,
        fileName: 'system.wav',
        mimeType: 'audio/wav',
        track: 'system',
        allowSyncFallback
      })
      const cachedAsync = client.getCachedCapabilities(
        'https://api.io-ai.tech/v1',
        'Qwen3-ASR-1.7B'
      )?.supportsAsyncMeetings
      return { result, calls, cachedAsync }
    }

    const res413 = await runDirectAsync(true, async () =>
      new Response(JSON.stringify({ error: { message: 'Request Entity Too Large' } }), { status: 413 })
    )
    expect(res413.result).toMatchObject({ supported: false, statusCode: 413, transientFallback: true })
    expect(res413.calls).toBe(1)
    expect(res413.cachedAsync).toBeUndefined()

    // 502 defaults to max 2 attempts (not 3) so dead async submit fails fast
    const res502 = await runDirectAsync(true, async () =>
      new Response(JSON.stringify({ error: { message: 'Bad Gateway' } }), { status: 502 })
    )
    expect(res502.result).toMatchObject({ supported: false, statusCode: 502, transientFallback: true })
    expect(res502.calls).toBe(2)
    expect(res502.cachedAsync).toBeUndefined()

    const res400 = await runDirectAsync(true, async () =>
      new Response(JSON.stringify({ error: { message: 'Invalid async request' } }), { status: 400 })
    )
    expect(res400.result).toMatchObject({ supported: false, statusCode: 400, transientFallback: true })
    expect(res400.calls).toBe(2) // full + minimal retry
    expect(res400.cachedAsync).toBeUndefined()

    const resNet = await runDirectAsync(true, async () => {
      throw new TypeError('socket hang up')
    })
    expect(resNet.result).toMatchObject({ supported: false, statusCode: 0, transientFallback: true })
    expect(resNet.calls).toBe(2)
    expect(resNet.cachedAsync).toBeUndefined()

    // 401 & 429 MUST still hard-fail even with allowSyncFallback: true
    await expect(
      runDirectAsync(true, async () =>
        new Response(JSON.stringify({ error: { message: '无效的令牌' } }), { status: 401 })
      )
    ).rejects.toThrow(/HTTP 401/)

    await expect(
      runDirectAsync(true, async () =>
        new Response(JSON.stringify({ error: { message: 'Rate limit exceeded' } }), {
          status: 429,
          headers: { 'Retry-After': '0' }
        })
      )
    ).rejects.toThrow(/HTTP 429/)

    // 3. PipelineManager in asyncMode: 'always' hitting HTTP 413 MUST still hard-fail
    const root = makeTempDir('meeting-relay-always-413-')
    const configStore = new ConfigStore({ dataRoot: root })
    configStore.update({
      asr: {
        provider: 'custom',
        protocol: 'openai',
        baseUrl: 'https://api.io-ai.tech/v1',
        model: 'Qwen3-ASR-1.7B',
        chunkSeconds: 30,
        asyncMode: 'always',
        enableDiarization: true
      },
      ai: { autoSummarize: false }
    })
    const secretStore = new SecretStore({ dataRoot: root, safeStorage: null })
    secretStore.set('asrApiKey', 'sk-newapi')
    const db = new MeetingDatabase(join(root, 'meeting-relay.sqlite'))
    const repo = new MeetingRepo(db, root)
    const corpus = new CorpusService(db)
    const templates = new TemplateService(db)
    const meeting = repo.createMeeting({
      title: 'Always Mode 413',
      appId: 'manual',
      appName: '导入音频',
      status: 'recorded'
    })
    writeFileSync(
      join(meeting.dirPath, 'system.wav'),
      encodeWavPcm16(makeToneSamples(45, 16000, 0.2), 16000, 1)
    )
    repo.refreshAudioMetadata(meeting.id)
    const alwaysMgr = new PipelineManager({
      configStore,
      secretStore,
      meetingRepo: repo,
      corpusService: corpus,
      templateService: templates,
      db,
      asrClient: new AsrClient({
        fetchImpl: async () =>
          new Response(JSON.stringify({ error: { message: 'Body too large' } }), { status: 413 }),
        baseRetryDelayMs: 1
      })
    })
    await expect(alwaysMgr.transcribe({ meetingId: meeting.id })).rejects.toThrow(/HTTP 413/)
    expect(alwaysMgr.hasAnyActiveJob()).toBe(false)
    db.close()
  })

  it('413 resplit guard accepts single MP3->shorter-WAV retry even when WAV byte size exceeds original MP3 size', async () => {
    const sr = 16000
    // Tiny 2 KB fake MP3 claiming 150s duration; decoded WAV is 20s (~640 KB >> 2 KB MP3!)
    const fakeMp3Buf = Buffer.alloc(2048, 0x55)
    const decoded20sWav = encodeWavPcm16(makeToneSamples(20, sr, 0.25), sr, 1)
    expect(decoded20sWav.length).toBeGreaterThan(fakeMp3Buf.length * 100)

    const uploadedMimes: string[] = []
    const mp3ToWavFetch: FetchLike = async (_url, init) => {
      const form = init?.body as FormData
      const file = form.get('file') as Blob
      uploadedMimes.push(file.type)
      if (file.type === 'audio/mpeg') {
        return new Response(
          JSON.stringify({ error: { message: 'Audio exceeds the 120-second synchronous limit' } }),
          { status: 413 }
        )
      }
      return new Response(
        JSON.stringify({
          segments: [{ start: 0.5, end: 4.0, text: 'MP3 解码单分段 WAV 重试成功' }]
        }),
        { status: 200 }
      )
    }

    const client = new AsrClient({ fetchImpl: mp3ToWavFetch, baseRetryDelayMs: 1 })
    const segs = await client.transcribeChunk(
      {
        index: 0,
        buffer: fakeMp3Buf,
        fileName: 'long-low-bitrate.mp3',
        mimeType: 'audio/mpeg',
        offsetSec: 0,
        durationSec: 150,
        rms: 0.2
      },
      'system',
      {
        protocol: 'openai',
        baseUrl: 'https://api.io-ai.tech/v1',
        model: 'Qwen3-ASR-1.7B',
        apiKey: 'sk-test',
        decodeFallback: async () => decoded20sWav
      }
    )

    expect(uploadedMimes).toEqual(['audio/mpeg', 'audio/wav'])
    expect(segs).toHaveLength(1)
    expect(segs[0].text).toBe('MP3 解码单分段 WAV 重试成功')
  })

  it('detects private/LAN endpoints accurately and computes adaptive sync chunk timeouts with clear diagnostics', async () => {
    // 1. isPrivateOrLanEndpointUrl
    for (const lanUrl of [
      'http://localhost:8001/v1',
      'http://LOCALHOST:8080',
      'http://127.0.0.1:8080/inference',
      'http://127.0.1.1:8001/v1',
      'http://[::1]:8001/v1',
      'http://0.0.0.0:8001/v1',
      'http://whisper-box.local:8001/v1',
      'http://10.0.0.1:8001/v1',
      'http://10.255.255.254/v1',
      'http://192.168.1.18:8001/v1',
      'http://192.168.0.100:9000',
      'http://172.16.0.1:8001/v1',
      'http://172.31.255.254:8001/v1'
    ]) {
      expect(isPrivateOrLanEndpointUrl(lanUrl), `expected LAN: ${lanUrl}`).toBe(true)
    }

    for (const wanUrl of [
      'https://api.io-ai.tech/v1',
      'https://hk.api.io-ai.tech/v1',
      'https://api.openai.com/v1',
      'http://172.15.255.254:8001/v1',
      'http://172.32.0.1:8001/v1',
      'http://192.169.1.1:8001/v1',
      'http://11.0.0.1:8001/v1',
      'https://local.example.com/v1',
      '',
      'not-a-valid-url'
    ]) {
      expect(isPrivateOrLanEndpointUrl(wanUrl), `expected WAN: ${wanUrl}`).toBe(false)
    }

    // 2. computeAdaptiveSyncTimeoutMs: floor 120s, proportional in between (1.5x), cap 180s
    expect(computeAdaptiveSyncTimeoutMs(0)).toBe(120_000)
    expect(computeAdaptiveSyncTimeoutMs(10)).toBe(120_000)
    expect(computeAdaptiveSyncTimeoutMs(45)).toBe(120_000)
    expect(computeAdaptiveSyncTimeoutMs(80)).toBe(120_000)
    expect(computeAdaptiveSyncTimeoutMs(90)).toBe(135_000)
    expect(computeAdaptiveSyncTimeoutMs(100)).toBe(150_000)
    expect(computeAdaptiveSyncTimeoutMs(120)).toBe(180_000)
    expect(computeAdaptiveSyncTimeoutMs(180)).toBe(180_000)

    // 3. Clear timeout diagnostic includes chunk filename & elapsed seconds
    const timeoutClient = new AsrClient({
      fetchImpl: async (_url, init) =>
        await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(init.signal?.reason ?? new DOMException('Aborted', 'AbortError')),
            { once: true }
          )
        }),
      baseRetryDelayMs: 1
    })

    await expect(
      timeoutClient.transcribeChunk(
        {
          index: 0,
          buffer: encodeWavPcm16(makeToneSamples(1, 16000, 0.2), 16000, 1),
          fileName: 'system-chunk-007.wav',
          mimeType: 'audio/wav',
          offsetSec: 0,
          durationSec: 1,
          rms: 0.2
        },
        'system',
        {
          protocol: 'openai',
          baseUrl: 'https://api.io-ai.tech/v1',
          model: 'Qwen3-ASR-1.7B',
          apiKey: 'sk-test',
          timeoutMs: 30,
          maxRetries: 1
        }
      )
    ).rejects.toThrow(/system-chunk-007\.wav.*timed out|\(system-chunk-007\.wav\).*\d+s/i)
  })

  it('prefers fast-lane sync chunking FIRST in asyncMode: auto and auto-falls back to /v1/meetings/transcribe ONLY when an unsplit non-WAV hits HTTP 413', async () => {
    const root = makeTempDir('meeting-relay-fastlane-')
    const configStore = new ConfigStore({ dataRoot: root })
    configStore.update({
      asr: {
        provider: 'custom',
        protocol: 'openai',
        baseUrl: 'https://api.io-ai.tech/v1',
        model: 'Qwen3-ASR-1.7B',
        chunkSeconds: 30,
        asyncMode: 'auto',
        enableDiarization: true
      },
      ai: { autoSummarize: false }
    })
    const secretStore = new SecretStore({ dataRoot: root, safeStorage: null })
    secretStore.set('asrApiKey', 'sk-newapi')

    const db = new MeetingDatabase(join(root, 'meeting-relay.sqlite'))
    const repo = new MeetingRepo(db, root)
    const corpus = new CorpusService(db)
    const templates = new TemplateService(db)

    // 1. Long 45s WAV in asyncMode: 'auto' MUST go straight to fast-lane sync (0 async calls, NO diarize=true)
    const wavMeeting = repo.createMeeting({
      title: 'Fast Lane WAV',
      appId: 'manual',
      appName: '手动录制',
      status: 'recorded'
    })
    writeFileSync(
      join(wavMeeting.dirPath, 'system.wav'),
      encodeWavPcm16(makeToneSamples(45, 16000, 0.2), 16000, 1)
    )
    repo.refreshAudioMetadata(wavMeeting.id)

    let asyncHits = 0
    let syncHits = 0
    let sawDiarizeOnSync = false
    const fastLaneFetch: FetchLike = async (url, init) => {
      const urlStr = String(url)
      if (urlStr.endsWith('/v1/meetings/transcribe')) {
        asyncHits++
        return new Response('Should not hit async for splittable WAV', { status: 500 })
      }
      if (urlStr.endsWith('/v1/audio/transcriptions')) {
        syncHits++
        const form = init?.body as FormData
        if (form.has('diarize')) sawDiarizeOnSync = true
        return new Response(
          JSON.stringify({ segments: [{ start: 0.2, end: 2.0, text: `极速同步-${syncHits}` }] }),
          { status: 200 }
        )
      }
      return new Response('Not Found', { status: 404 })
    }

    const wavMgr = new PipelineManager({
      configStore,
      secretStore,
      meetingRepo: repo,
      corpusService: corpus,
      templateService: templates,
      db,
      asrClient: new AsrClient({ fetchImpl: fastLaneFetch, baseRetryDelayMs: 1 }),
      wanChunkCompressor: async () => null
    })
    const wavRes = await wavMgr.transcribe({ meetingId: wavMeeting.id })
    expect(wavRes.status).toBe('transcribed')
    expect(asyncHits).toBe(0)
    expect(syncHits).toBeGreaterThanOrEqual(2)
    expect(sawDiarizeOnSync).toBe(false)

    // 2. Unsplit non-WAV MP3 (ffmpegPath='' and no decodeFallback) hitting sync HTTP 413 in asyncMode: 'auto'
    //    MUST automatically fall back to /v1/meetings/transcribe and succeed!
    const mp3Src = join(root, 'huge-unsplit.mp3')
    writeFileSync(mp3Src, Buffer.alloc(8192, 0xaa))
    const importedMp3 = repo.importAudio({ filePath: mp3Src })

    let mp3SyncCalls = 0
    let mp3AsyncCalls = 0
    let fallbackAsyncDiarize: string | null = null
    const mp3AutoFallbackFetch: FetchLike = async (url, init) => {
      const urlStr = String(url)
      if (init?.method === 'POST' && urlStr.endsWith('/v1/audio/transcriptions')) {
        mp3SyncCalls++
        return new Response(
          JSON.stringify({ error: { message: 'Payload Too Large' } }),
          { status: 413 }
        )
      }
      if (init?.method === 'POST' && urlStr.endsWith('/v1/meetings/transcribe')) {
        mp3AsyncCalls++
        const form = init.body as FormData
        fallbackAsyncDiarize = form.get('diarize') as string | null
        return new Response(
          JSON.stringify({
            job_id: 'job_rescue_413',
            status: 'completed',
            result: { segments: [{ start: 0.5, end: 5.0, text: '413 自动异步救援成功' }] }
          }),
          { status: 200 }
        )
      }
      return new Response('Unexpected', { status: 404 })
    }

    const rescueMgr = new PipelineManager({
      configStore,
      secretStore,
      meetingRepo: repo,
      corpusService: corpus,
      templateService: templates,
      db,
      asrClient: new AsrClient({ fetchImpl: mp3AutoFallbackFetch, baseRetryDelayMs: 1 }),
      ffmpegPath: ''
    })
    const rescued = await rescueMgr.transcribe({ meetingId: importedMp3.id })
    expect(rescued.status).toBe('transcribed')
    expect(mp3SyncCalls).toBe(1)
    expect(mp3AsyncCalls).toBe(1)
    expect(fallbackAsyncDiarize).toBe('false')
    expect(rescued.segments[0].text).toBe('413 自动异步救援成功')

    // 3. When asyncMode === 'off', unsplit non-WAV 413 MUST NOT hit /v1/meetings/transcribe
    configStore.update({ asr: { asyncMode: 'off' } })
    let offAsyncCalls = 0
    const offMgr = new PipelineManager({
      configStore,
      secretStore,
      meetingRepo: repo,
      corpusService: corpus,
      templateService: templates,
      db,
      asrClient: new AsrClient({
        fetchImpl: async (url) => {
          if (String(url).endsWith('/v1/meetings/transcribe')) {
            offAsyncCalls++
          }
          return new Response(JSON.stringify({ error: { message: 'Payload Too Large' } }), {
            status: 413
          })
        },
        baseRetryDelayMs: 1
      }),
      ffmpegPath: ''
    })
    await expect(offMgr.transcribe({ meetingId: importedMp3.id, force: true })).rejects.toThrow(
      /HTTP 413/
    )
    expect(offAsyncCalls).toBe(0)

    // 4. When asyncMode === 'auto' and /v1/meetings/transcribe returns 404, re-throws original HTTP 413 error
    configStore.update({ asr: { asyncMode: 'auto' } })
    const noAsyncMgr = new PipelineManager({
      configStore,
      secretStore,
      meetingRepo: repo,
      corpusService: corpus,
      templateService: templates,
      db,
      asrClient: new AsrClient({
        fetchImpl: async (url) => {
          if (String(url).endsWith('/v1/meetings/transcribe')) {
            return new Response(JSON.stringify({ error: { message: 'Not Found' } }), { status: 404 })
          }
          return new Response(JSON.stringify({ error: { message: 'Entity Too Large' } }), {
            status: 413
          })
        },
        baseRetryDelayMs: 1
      }),
      ffmpegPath: ''
    })
    await expect(noAsyncMgr.transcribe({ meetingId: importedMp3.id, force: true })).rejects.toThrow(
      /HTTP 413/
    )

    db.close()
  })

  it('compresses large WAN WAV chunks to MP3, falls back seamlessly to WAV, skips LAN endpoints, and resplits compressed MP3 on 413', async () => {
    const root = makeTempDir('meeting-relay-wan-mp3-')
    const configStore = new ConfigStore({ dataRoot: root })
    const secretStore = new SecretStore({ dataRoot: root, safeStorage: null })
    secretStore.set('asrApiKey', 'sk-wan-test')

    const db = new MeetingDatabase(join(root, 'meeting-relay.sqlite'))
    const repo = new MeetingRepo(db, root)
    const corpus = new CorpusService(db)
    const templates = new TemplateService(db)

    // 25s WAV (~800 KB > 512 KB threshold)
    const meeting = repo.createMeeting({
      title: 'WAN MP3 Compression Test',
      appId: 'manual',
      appName: '手动录制',
      status: 'recorded'
    })
    writeFileSync(
      join(meeting.dirPath, 'system.wav'),
      encodeWavPcm16(makeToneSamples(25, 16000, 0.25), 16000, 1)
    )
    repo.refreshAudioMetadata(meeting.id)

    // 1. Remote WAN OpenAI endpoint compresses WAV > 512 KB to MP3
    configStore.update({
      asr: {
        provider: 'custom',
        protocol: 'openai',
        baseUrl: 'https://api.io-ai.tech/v1',
        model: 'Qwen3-ASR-1.7B',
        chunkSeconds: 85,
        asyncMode: 'auto'
      },
      ai: { autoSummarize: false }
    })

    const wanUploaded: Array<{ name: string; type: string; size: number }> = []
    let compressorCalls = 0
    const wanMgr = new PipelineManager({
      configStore,
      secretStore,
      meetingRepo: repo,
      corpusService: corpus,
      templateService: templates,
      db,
      wanChunkCompressor: async (wavBuf) => {
        compressorCalls++
        expect(wavBuf.length).toBeGreaterThan(512 * 1024)
        return Buffer.alloc(120 * 1024, 0x33) // simulated ~120 KB MP3
      },
      asrClient: new AsrClient({
        fetchImpl: async (_url, init) => {
          const form = init?.body as FormData
          const file = form.get('file') as unknown as { name: string; type: string; size: number }
          wanUploaded.push({ name: file.name, type: file.type, size: file.size })
          return new Response(
            JSON.stringify({ segments: [{ start: 1.0, end: 4.0, text: 'WAN MP3 转写成功' }] }),
            { status: 200 }
          )
        },
        baseRetryDelayMs: 1
      })
    })
    const wanDetail = await wanMgr.transcribe({ meetingId: meeting.id })
    expect(compressorCalls).toBe(1)
    expect(wanUploaded).toHaveLength(1)
    expect(wanUploaded[0].name).toBe('system-chunk-001.mp3')
    expect(wanUploaded[0].type).toBe('audio/mpeg')
    expect(wanUploaded[0].size).toBe(120 * 1024)
    expect(wanDetail.segments[0].text).toBe('WAN MP3 转写成功')

    // 2. When compressor returns null (ffmpeg absent), seamlessly uploads WAV
    const fbUploaded: Array<{ name: string; type: string }> = []
    const fbMgr = new PipelineManager({
      configStore,
      secretStore,
      meetingRepo: repo,
      corpusService: corpus,
      templateService: templates,
      db,
      wanChunkCompressor: async () => null,
      asrClient: new AsrClient({
        fetchImpl: async (_url, init) => {
          const form = init?.body as FormData
          const file = form.get('file') as unknown as { name: string; type: string; size: number }
          fbUploaded.push({ name: file.name, type: file.type })
          return new Response(
            JSON.stringify({ segments: [{ start: 0.5, end: 3.0, text: 'WAV 回退成功' }] }),
            { status: 200 }
          )
        },
        baseRetryDelayMs: 1
      })
    })
    await fbMgr.transcribe({ meetingId: meeting.id, force: true })
    expect(fbUploaded).toEqual([{ name: 'system-chunk-001.wav', type: 'audio/wav' }])

    // 3. LAN endpoint (192.168.1.18) MUST NEVER invoke compressor and uploads WAV directly
    configStore.update({
      asr: { baseUrl: 'http://192.168.1.18:8001/v1' }
    })
    let lanCompressorCalls = 0
    const lanUploaded: Array<{ name: string; type: string }> = []
    const lanMgr = new PipelineManager({
      configStore,
      secretStore,
      meetingRepo: repo,
      corpusService: corpus,
      templateService: templates,
      db,
      wanChunkCompressor: async () => {
        lanCompressorCalls++
        return Buffer.alloc(1024, 0x11)
      },
      asrClient: new AsrClient({
        fetchImpl: async (_url, init) => {
          const form = init?.body as FormData
          const file = form.get('file') as unknown as { name: string; type: string; size: number }
          lanUploaded.push({ name: file.name, type: file.type })
          return new Response(
            JSON.stringify({ segments: [{ start: 0.5, end: 3.0, text: 'LAN 极速 WAV 成功' }] }),
            { status: 200 }
          )
        },
        baseRetryDelayMs: 1
      })
    })
    await lanMgr.transcribe({ meetingId: meeting.id, force: true })
    expect(lanCompressorCalls).toBe(0)
    expect(lanUploaded).toEqual([{ name: 'system-chunk-001.wav', type: 'audio/wav' }])

    // 4. Compressed MP3 chunk hitting HTTP 413 resplits losslessly via originalWavBuffer & preserves offsetSec
    const raw60sWav = encodeWavPcm16(makeToneSamples(60, 16000, 0.25), 16000, 1)
    let resplitCallCount = 0
    const resplitClient = new AsrClient({
      fetchImpl: async (_url, init) => {
        resplitCallCount++
        const form = init?.body as FormData
        const file = form.get('file') as unknown as { name: string; type: string; size: number }
        if (resplitCallCount === 1) {
          expect(file.name).toBe('system-chunk-002.mp3')
          return new Response(
            JSON.stringify({ error: { message: 'Audio exceeds 40-second maximum limit' } }),
            { status: 413 }
          )
        }
        return new Response(
          JSON.stringify({
            segments: [{ start: 1.0, end: 5.0, text: `子分段-${resplitCallCount}` }]
          }),
          { status: 200 }
        )
      },
      baseRetryDelayMs: 1
    })
    const resplitSegs = await resplitClient.transcribeChunk(
      {
        index: 1,
        buffer: Buffer.alloc(360 * 1024, 0x44),
        fileName: 'system-chunk-002.mp3',
        mimeType: 'audio/mpeg',
        offsetSec: 120,
        durationSec: 60,
        rms: 0.25,
        originalWavBuffer: raw60sWav
      },
      'system',
      {
        protocol: 'openai',
        baseUrl: 'https://api.io-ai.tech/v1',
        model: 'Qwen3-ASR-1.7B',
        apiKey: 'sk-wan-test'
      }
    )
    expect(resplitCallCount).toBeGreaterThanOrEqual(3)
    expect(resplitSegs.length).toBeGreaterThanOrEqual(2)
    expect(resplitSegs[0].startSec).toBeCloseTo(121.0, 1)
    expect(resplitSegs[1].startSec).toBeGreaterThan(140)

    db.close()
  })

  it('reports retry/downgrade/resplit via onStatus & console.warn without leaking API keys, and emits live elapsed-wait feedback without freezing at 23%', async () => {
    const secretApiKey = 'sk-super-secret-never-log-999'
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    try {
      // 1. Direct AsrClient onStatus + console.warn for 502 retry, 400 downgrade, and 413 resplit
      const statuses: AsrStatusUpdate[] = []
      let step = 0
      const observabilityFetch: FetchLike = async (_url, init) => {
        step++
        const form = init?.body as FormData
        if (step === 1) {
          return new Response(JSON.stringify({ error: { message: 'Bad Gateway' } }), {
            status: 502,
            headers: { 'X-Oneapi-Request-Id': 'req-ioai-502' }
          })
        }
        if (step === 2) {
          return new Response(JSON.stringify({ error: { message: 'verbose_json unsupported' } }), {
            status: 400,
            headers: { 'X-Request-Id': 'req-ioai-400' }
          })
        }
        if (step === 3) {
          expect(form.get('response_format')).toBe('json')
          return new Response(
            JSON.stringify({ error: { message: 'Audio exceeds 40 seconds limit' } }),
            { status: 413, headers: { 'X-Oneapi-Request-Id': 'req-ioai-413' } }
          )
        }
        return new Response(JSON.stringify({ text: `子段成功-${step}` }), { status: 200 })
      }

      const client = new AsrClient({ fetchImpl: observabilityFetch, baseRetryDelayMs: 1 })
      const segs = await client.transcribeChunk(
        {
          index: 0,
          buffer: encodeWavPcm16(makeToneSamples(60, 16000, 0.25), 16000, 1),
          fileName: 'system-chunk-001.wav',
          mimeType: 'audio/wav',
          offsetSec: 0,
          durationSec: 60,
          rms: 0.25
        },
        'system',
        {
          protocol: 'openai',
          baseUrl: 'https://api.io-ai.tech/v1',
          model: 'Qwen3-ASR-1.7B',
          apiKey: secretApiKey,
          requestVerboseJson: true,
          locale: 'zh-CN',
          onStatus: (info) => statuses.push(info)
        }
      )

      expect(segs.length).toBeGreaterThanOrEqual(2)
      expect(statuses.some((s) => s.phase === 'retrying' && s.statusCode === 502 && s.attempt === 2 && s.maxAttempts === 3 && s.requestId === 'req-ioai-502')).toBe(true)
      expect(statuses.some((s) => s.phase === 'downgrading' && s.statusCode === 400 && s.requestId === 'req-ioai-400')).toBe(true)
      expect(statuses.some((s) => s.phase === 'resplitting' && s.statusCode === 413 && s.requestId === 'req-ioai-413')).toBe(true)

      const loggedText = warnSpy.mock.calls.map((args) => args.join(' ')).join('\n')
      expect(loggedText).toContain('[meeting-relay:asr]')
      expect(loggedText).toContain('req-ioai-502')
      expect(loggedText).not.toContain(secretApiKey)

      // 2. End-to-end PipelineManager asrTicker live elapsed-wait & retry feedback + deduplication
      const root = makeTempDir('meeting-relay-ticker-')
      const configStore = new ConfigStore({ dataRoot: root })
      configStore.update({
        asr: {
          provider: 'custom',
          protocol: 'openai',
          baseUrl: 'https://api.io-ai.tech/v1',
          model: 'Qwen3-ASR-1.7B',
          chunkSeconds: 85,
          asyncMode: 'auto'
        },
        ai: { autoSummarize: false }
      })
      const secretStore = new SecretStore({ dataRoot: root, safeStorage: null })
      secretStore.set('asrApiKey', secretApiKey)
      const db = new MeetingDatabase(join(root, 'meeting-relay.sqlite'))
      const repo = new MeetingRepo(db, root)
      const corpus = new CorpusService(db)
      const templates = new TemplateService(db)

      const meeting = repo.createMeeting({
        title: 'Live Wait Ticker Test',
        appId: 'manual',
        appName: '手动录制',
        status: 'recorded'
      })
      writeFileSync(
        join(meeting.dirPath, 'system.wav'),
        encodeWavPcm16(makeToneSamples(2, 16000, 0.25), 16000, 1)
      )
      repo.refreshAudioMetadata(meeting.id)

      // 2a. Slow sync response -> hits progress ceiling in ~7 ticks (multi-chunk WAV), then emits live elapsed-wait message
      const multiChunkMeeting = repo.createMeeting({
        title: 'Live Wait Multi-Chunk Ticker Test',
        appId: 'manual',
        appName: '手动录制',
        status: 'recorded'
      })
      // 110s WAV at chunkSeconds=15 -> 8 chunks => ceiling at 18 + round((0.85/8)*64) = 25% (~7 ticks)
      writeFileSync(
        join(multiChunkMeeting.dirPath, 'system.wav'),
        encodeWavPcm16(makeToneSamples(110, 16000, 0.25), 16000, 1)
      )
      repo.refreshAudioMetadata(multiChunkMeeting.id)
      configStore.update({ asr: { chunkSeconds: 15, concurrency: 1 } })

      const waitEvents: PipelineProgressEvent[] = []
      let resolveWaitObserved!: () => void
      const waitObserved = new Promise<void>((resolve) => {
        resolveWaitObserved = resolve
      })
      let firstChunkBlocked = false
      const slowMgr = new PipelineManager({
        configStore,
        secretStore,
        meetingRepo: repo,
        corpusService: corpus,
        templateService: templates,
        db,
        asrTickerIntervalMs: 12,
        asrWaitFeedbackDelaySec: 0.05,
        asrWaitEmitThrottleMs: 25,
        wanChunkCompressor: async () => null,
        asrClient: new AsrClient({
          fetchImpl: async () => {
            if (!firstChunkBlocked) {
              firstChunkBlocked = true
              let safetyTimer: NodeJS.Timeout | undefined
              try {
                await Promise.race([
                  waitObserved,
                  new Promise<void>((r) => {
                    safetyTimer = setTimeout(r, 4000)
                  })
                ])
              } finally {
                if (safetyTimer) clearTimeout(safetyTimer)
              }
            }
            return new Response(JSON.stringify({ text: '慢响应完成' }), { status: 200 })
          },
          baseRetryDelayMs: 1
        })
      })
      slowMgr.onProgress((evt) => {
        waitEvents.push(evt)
        if (evt.message.includes('正在等待服务端响应')) {
          resolveWaitObserved()
        }
      })
      await slowMgr.transcribe({ meetingId: multiChunkMeeting.id })

      expect(
        waitEvents.some(
          (e) =>
            e.indeterminate === false &&
            e.upstreamStage === 'transcribing' &&
            e.message.includes('正在等待服务端响应')
        )
      ).toBe(true)
      // Determinate sync progress advances smoothly past 18%
      expect(
        waitEvents.some(
          (e) =>
            e.stage === 'transcribing' &&
            e.indeterminate === false &&
            e.upstreamStage === 'transcribing' &&
            e.progress > 18
        )
      ).toBe(true)
      // Verify no two consecutive non-terminal events have identical payload
      for (let i = 1; i < waitEvents.length; i++) {
        const a = waitEvents[i - 1]
        const b = waitEvents[i]
        if (a.stage !== 'done' && a.stage !== 'error' && b.stage !== 'done' && b.stage !== 'error') {
          const same =
            a.stage === b.stage &&
            a.progress === b.progress &&
            a.indeterminate === b.indeterminate &&
            a.upstreamStage === b.upstreamStage &&
            a.message === b.message &&
            a.detail === b.detail
          expect(same).toBe(false)
        }
      }

      // Restore single-chunk config for retry test below
      configStore.update({ asr: { chunkSeconds: 85, concurrency: 0 } })

      // 2b. HTTP 502 retry emits immediate retry status with chunk count
      const retryEvents: PipelineProgressEvent[] = []
      let retryAttempts = 0
      const retryMgr = new PipelineManager({
        configStore,
        secretStore,
        meetingRepo: repo,
        corpusService: corpus,
        templateService: templates,
        db,
        asrClient: new AsrClient({
          fetchImpl: async () => {
            retryAttempts++
            if (retryAttempts === 1) {
              return new Response('Bad Gateway', { status: 502 })
            }
            return new Response(JSON.stringify({ text: '重试成功' }), { status: 200 })
          },
          baseRetryDelayMs: 5
        })
      })
      retryMgr.onProgress((evt) => retryEvents.push(evt))
      await retryMgr.transcribe({ meetingId: meeting.id, force: true })
      expect(
        retryEvents.some(
          (e) =>
            e.message.includes('HTTP 502') &&
            e.message.includes('Bad Gateway') &&
            e.message.includes('2/3') &&
            e.message.includes('分段 0/1')
        )
      ).toBe(true)

      // 2c. Deterministic backend HTTP 500 (e.g. VRAM timeout / RuntimeError) fast-fails on attempt 1 with full detail
      let fatal500Attempts = 0
      const fatal500Mgr = new PipelineManager({
        configStore,
        secretStore,
        meetingRepo: repo,
        corpusService: corpus,
        templateService: templates,
        db,
        asrClient: new AsrClient({
          fetchImpl: async () => {
            fatal500Attempts++
            return new Response(
              JSON.stringify({
                detail:
                  "Timed out after 45s waiting for GPU compute VRAM release; still occupied by: [{'name': 'kuku-remote-app'}]"
              }),
              { status: 500, headers: { 'Content-Type': 'application/json' } }
            )
          },
          baseRetryDelayMs: 5
        })
      })
      await expect(fatal500Mgr.transcribe({ meetingId: meeting.id, force: true })).rejects.toThrow(
        /HTTP 500.*GPU compute VRAM release/
      )
      expect(fatal500Attempts).toBe(1)

      db.close()
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('emits indeterminate stage-driven preprocessing UI without fake % during async progress: 0, switches to real % once progress > 0, handles SUCCESS/nested data, and aligns 10-15s poll defaults', async () => {
    // 1. Verify upstream-aligned async default constants (10-15s polling, 60m total, 15m/30m stall guard)
    expect(DEFAULT_ASYNC_POLL_INITIAL_MS).toBe(10_000)
    expect(DEFAULT_ASYNC_POLL_MAX_MS).toBe(15_000)
    expect(DEFAULT_ASYNC_MAX_TOTAL_WAIT_MS).toBe(60 * 60_000)
    expect(DEFAULT_ASYNC_MAX_STALL_WAIT_MS).toBe(15 * 60_000)
    expect(DEFAULT_ASYNC_MAX_PREPROCESSING_STALL_WAIT_MS).toBe(30 * 60_000)

    const root = makeTempDir('meeting-relay-async-zero-')
    const configStore = new ConfigStore({ dataRoot: root })
    configStore.update({
      asr: {
        provider: 'custom',
        protocol: 'openai',
        baseUrl: 'https://api.io-ai.tech/v1',
        model: 'Qwen3-ASR-1.7B',
        asyncMode: 'always',
        enableDiarization: true
      },
      ai: { autoSummarize: false }
    })
    const secretStore = new SecretStore({ dataRoot: root, safeStorage: null })
    secretStore.set('asrApiKey', 'sk-async-test')

    const db = new MeetingDatabase(join(root, 'meeting-relay.sqlite'))
    const repo = new MeetingRepo(db, root)
    const corpus = new CorpusService(db)
    const templates = new TemplateService(db)

    const meeting = repo.createMeeting({
      title: 'Async Indeterminate Preprocessing Test',
      appId: 'manual',
      appName: '导入音频',
      status: 'recorded'
    })
    writeFileSync(
      join(meeting.dirPath, 'system.wav'),
      encodeWavPcm16(makeToneSamples(2, 16000, 0.25), 16000, 1)
    )
    repo.refreshAudioMetadata(meeting.id)

    let resolveQueuedWaitObserved!: () => void
    const queuedWaitObserved = new Promise<void>((resolve) => {
      resolveQueuedWaitObserved = resolve
    })

    let polls = 0
    const zeroProgressFetch: FetchLike = async (url, init) => {
      const urlStr = String(url)
      if (init?.method === 'POST' && urlStr.endsWith('/v1/meetings/transcribe')) {
        return new Response(
          JSON.stringify({ job_id: 'job_zero_1', status: 'queued', stage: 'queued', progress: 0 }),
          { status: 202 }
        )
      }
      polls++
      if (polls === 1) {
        let safetyTimer: NodeJS.Timeout | undefined
        try {
          await Promise.race([
            queuedWaitObserved,
            new Promise<void>((r) => {
              safetyTimer = setTimeout(r, 2000)
            })
          ])
        } finally {
          if (safetyTimer) clearTimeout(safetyTimer)
        }
        return new Response(
          JSON.stringify({ job_id: 'job_zero_1', status: 'running', stage: 'converting', progress: 0 }),
          { status: 200 }
        )
      }
      if (polls === 2) {
        return new Response(
          JSON.stringify({
            job_id: 'job_zero_1',
            data: { status: 'running', stage: 'diarizing', progress: 0 }
          }),
          { status: 200 }
        )
      }
      if (polls === 3) {
        return new Response(
          JSON.stringify({ job_id: 'job_zero_1', status: 'running', stage: 'transcribing', progress: 0 }),
          { status: 200 }
        )
      }
      if (polls === 4) {
        return new Response(
          JSON.stringify({ job_id: 'job_zero_1', status: 'running', stage: 'transcribing', progress: 0.5 }),
          { status: 200 }
        )
      }
      return new Response(
        JSON.stringify({
          job_id: 'job_zero_1',
          status: 'SUCCESS',
          stage: 'done',
          progress: 1,
          result: { segments: [{ start: 0.1, end: 1.5, text: '异步 SUCCESS 状态解析成功' }] }
        }),
        { status: 200 }
      )
    }

    const events: PipelineProgressEvent[] = []
    const mgr = new PipelineManager({
      configStore,
      secretStore,
      meetingRepo: repo,
      corpusService: corpus,
      templateService: templates,
      db,
      asrTickerIntervalMs: 15,
      asrWaitEmitThrottleMs: 25,
      asyncPollInitialDelayMs: 5,
      asyncPollMaxDelayMs: 10,
      asrClient: new AsrClient({ fetchImpl: zeroProgressFetch, baseRetryDelayMs: 1 })
    })
    mgr.onProgress((e) => {
      events.push(e)
      if (e.message.includes('服务端排队中（已等待')) {
        resolveQueuedWaitObserved()
      }
    })

    const detail = await mgr.transcribe({ meetingId: meeting.id })
    expect(detail.status).toBe('transcribed')
    expect(detail.segments[0].text).toBe('异步 SUCCESS 状态解析成功')

    // Every preprocessing phase with progress === 0 MUST emit indeterminate: true + accurate upstreamStage and NO fake %
    const queuedEvt = events.find((e) => e.upstreamStage === 'queued')
    const convertingEvt = events.find((e) => e.upstreamStage === 'converting')
    const diarizingEvt = events.find((e) => e.upstreamStage === 'diarizing')
    const transcribingZeroEvt = events.find(
      (e) => e.upstreamStage === 'transcribing' && e.indeterminate === true
    )
    const transcribingRealEvt = events.find(
      (e) => e.upstreamStage === 'transcribing' && e.indeterminate === false
    )

    expect(queuedEvt?.indeterminate).toBe(true)
    expect(queuedEvt?.progress).toBe(16)
    expect(convertingEvt?.indeterminate).toBe(true)
    expect(convertingEvt?.progress).toBe(16)
    expect(convertingEvt?.message).toContain('服务端正在解码音频')
    expect(diarizingEvt?.indeterminate).toBe(true)
    expect(diarizingEvt?.progress).toBe(16)
    expect(diarizingEvt?.message).toContain('服务端正在分离说话人')
    expect(transcribingZeroEvt?.indeterminate).toBe(true)
    expect(transcribingZeroEvt?.progress).toBe(16)
    expect(transcribingZeroEvt?.message).toContain('等待首批切片完成')

    // Once upstream progress > 0 (0.5), switches cleanly to indeterminate: false and real % = round(16 + 0.5*66) = 49
    expect(transcribingRealEvt?.indeterminate).toBe(false)
    expect(transcribingRealEvt?.progress).toBe(49)

    // Live elapsed-wait message was emitted while queued
    expect(events.some((e) => e.message.includes('服务端排队中（已等待') && e.indeterminate === true)).toBe(
      true
    )

    // 2. Verify WAN async upload compresses >2MB WAV to MP3 (and skips compression on LAN)
    const bigMeeting = repo.createMeeting({
      title: 'WAN Async WAV Compression Test',
      appId: 'manual',
      appName: '导入音频',
      status: 'recorded'
    })
    // 70s WAV (~2.24 MB > 2 MB threshold)
    writeFileSync(
      join(bigMeeting.dirPath, 'system.wav'),
      encodeWavPcm16(makeToneSamples(70, 16000, 0.2), 16000, 1)
    )
    repo.refreshAudioMetadata(bigMeeting.id)

    let asyncCompressorCalls = 0
    const uploadedAsyncFiles: Array<{ name: string; type: string; size: number }> = []
    const wanAsyncMgr = new PipelineManager({
      configStore,
      secretStore,
      meetingRepo: repo,
      corpusService: corpus,
      templateService: templates,
      db,
      asyncPollInitialDelayMs: 2,
      asyncPollMaxDelayMs: 4,
      wanChunkCompressor: async (wavBuf) => {
        asyncCompressorCalls++
        expect(wavBuf.length).toBeGreaterThan(2 * 1024 * 1024)
        return Buffer.alloc(400 * 1024, 0x22)
      },
      asrClient: new AsrClient({
        fetchImpl: async (_url, init) => {
          const form = init?.body as FormData
          const file = form.get('file') as unknown as { name: string; type: string; size: number }
          uploadedAsyncFiles.push({ name: file.name, type: file.type, size: file.size })
          return new Response(
            JSON.stringify({
              data: {
                status: 'SUCCESS',
                result: { segments: [{ start: 0, end: 2.0, text: 'WAN 异步压缩上传成功' }] }
              }
            }),
            { status: 200 }
          )
        },
        baseRetryDelayMs: 1
      })
    })
    const wanAsyncRes = await wanAsyncMgr.transcribe({ meetingId: bigMeeting.id })
    expect(asyncCompressorCalls).toBe(1)
    expect(uploadedAsyncFiles).toEqual([
      { name: 'system.mp3', type: 'audio/mpeg', size: 400 * 1024 }
    ])
    expect(wanAsyncRes.segments[0].text).toBe('WAN 异步压缩上传成功')

    db.close()
  })

  it('retries transient HTTP 429 ASR-is-busy (>3 times) with shared cooldown & locks maxLimit=1, while failing fast on fatal billing/quota 429', async () => {
    // 1. Unit check isFatalQuota429 classification
    expect(isFatalQuota429('ASR is busy; retry later')).toBe(false)
    expect(isFatalQuota429('Rate limit exceeded, try again later')).toBe(false)
    expect(isFatalQuota429('Too many requests')).toBe(false)
    expect(isFatalQuota429('Service overloaded, busy right now')).toBe(false)
    expect(isFatalQuota429('insufficient_quota')).toBe(true)
    expect(isFatalQuota429('quota_exceeded')).toBe(true)
    expect(isFatalQuota429('You exceeded your current quota, please check your plan and billing details.')).toBe(
      true
    )
    expect(isFatalQuota429('用户余额不足，请及时充值')).toBe(true)
    expect(isFatalQuota429('令牌额度不足')).toBe(true)
    expect(isFatalQuota429('本月配额已用尽')).toBe(true)

    // 2. Fatal billing 429 MUST fail fast on attempt 1 (zero retries)
    for (const fatalBody of [
      { error: { message: 'insufficient_quota: billing balance depleted' } },
      { error: { message: '账户余额不足，请充值' } }
    ]) {
      let fatalAttempts = 0
      const fatalClient = new AsrClient({
        fetchImpl: async () => {
          fatalAttempts++
          return new Response(JSON.stringify(fatalBody), { status: 429 })
        },
        baseRetryDelayMs: 1
      })
      await expect(
        fatalClient.transcribeChunk(
          {
            index: 0,
            buffer: encodeWavPcm16(makeToneSamples(1, 16000, 0.2), 16000, 1),
            fileName: 'c.wav',
            mimeType: 'audio/wav',
            offsetSec: 0,
            durationSec: 1,
            rms: 0.2
          },
          'system',
          {
            protocol: 'openai',
            baseUrl: 'https://api.io-ai.tech/v1',
            model: 'Qwen3-ASR-1.7B',
            apiKey: 'sk-test'
          }
        )
      ).rejects.toThrow(/HTTP 429/)
      expect(fatalAttempts).toBe(1)
    }

    // 3. Transient 429 ("ASR is busy; retry later"): 5 busy responses then 200 succeeds, awaits waitForCooldown, emits onStatus
    let busyCalls = 0
    let cooldownWaits = 0
    const rateLimitCallbacks: number[] = []
    const statusUpdates: AsrStatusUpdate[] = []
    const busyClient = new AsrClient({
      fetchImpl: async () => {
        busyCalls++
        if (busyCalls <= 5) {
          return new Response(
            JSON.stringify({ error: { message: 'ASR is busy; retry later' } }),
            { status: 429 }
          )
        }
        return new Response(JSON.stringify({ text: '第6次尝试成功' }), { status: 200 })
      },
      baseRetryDelayMs: 1
    })

    const busySegs = await busyClient.transcribeChunk(
      {
        index: 0,
        buffer: encodeWavPcm16(makeToneSamples(1, 16000, 0.2), 16000, 1),
        fileName: 'system-chunk-002.mp3',
        mimeType: 'audio/mpeg',
        offsetSec: 0,
        durationSec: 1,
        rms: 0.2
      },
      'system',
      {
        protocol: 'openai',
        baseUrl: 'https://api.io-ai.tech/v1',
        model: 'Qwen3-ASR-1.7B',
        apiKey: 'sk-test',
        locale: 'zh-CN',
        onRateLimit: (waitMs) => rateLimitCallbacks.push(waitMs),
        waitForCooldown: async () => {
          cooldownWaits++
        },
        onStatus: (info) => statusUpdates.push(info)
      }
    )
    expect(busyCalls).toBe(6)
    expect(rateLimitCallbacks).toHaveLength(5)
    expect(cooldownWaits).toBe(5)
    expect(
      statusUpdates.some(
        (s) =>
          s.phase === 'retrying' &&
          s.statusCode === 429 &&
          s.attempt === 5 &&
          s.maxAttempts === 8 &&
          s.message.includes('服务端繁忙 (HTTP 429)')
      )
    ).toBe(true)
    expect(busySegs[0].text).toBe('第6次尝试成功')

    // 4. End-to-end PipelineManager with explicit concurrency: 2 on custom WAN hitting 429 busy -> locks to 1 and SUCCEEDS!
    const root = makeTempDir('meeting-relay-busy429-')
    const configStore = new ConfigStore({ dataRoot: root })
    configStore.update({
      asr: {
        provider: 'custom',
        protocol: 'openai',
        baseUrl: 'https://api.io-ai.tech/v1',
        model: 'Qwen3-ASR-1.7B',
        chunkSeconds: 20,
        asyncMode: 'off',
        concurrency: 2
      },
      ai: { autoSummarize: false }
    })
    const secretStore = new SecretStore({ dataRoot: root, safeStorage: null })
    secretStore.set('asrApiKey', 'sk-ioai')
    const db = new MeetingDatabase(join(root, 'meeting-relay.sqlite'))
    const repo = new MeetingRepo(db, root)
    const corpus = new CorpusService(db)
    const templates = new TemplateService(db)

    const meeting = repo.createMeeting({
      title: 'Busy 429 Serialization Test',
      appId: 'manual',
      appName: '导入音频',
      status: 'recorded'
    })
    // 95s WAV at 20s chunks -> 5 chunks
    writeFileSync(
      join(meeting.dirPath, 'system.wav'),
      encodeWavPcm16(makeToneSamples(95, 16000, 0.25), 16000, 1)
    )
    repo.refreshAudioMetadata(meeting.id)

    let inFlight = 0
    let busyReturned = 0
    let maxConcurrentAfterLock = 0
    let completedCount = 0
    const singleSlotGpuFetch: FetchLike = async () => {
      inFlight++
      if (inFlight > 1 || busyReturned < 4) {
        busyReturned++
        inFlight--
        return new Response(
          JSON.stringify({ error: { message: 'ASR is busy; retry later' } }),
          { status: 429 }
        )
      }
      if (completedCount >= 2 && inFlight > maxConcurrentAfterLock) {
        maxConcurrentAfterLock = inFlight
      }
      await new Promise((r) => setTimeout(r, 2))
      inFlight--
      completedCount++
      return new Response(JSON.stringify({ text: `单卡串行成功-${completedCount}` }), { status: 200 })
    }

    const busyMgr = new PipelineManager({
      configStore,
      secretStore,
      meetingRepo: repo,
      corpusService: corpus,
      templateService: templates,
      db,
      wanChunkCompressor: async () => null,
      asrClient: new AsrClient({ fetchImpl: singleSlotGpuFetch, baseRetryDelayMs: 1 })
    })
    const busyDetail = await busyMgr.transcribe({ meetingId: meeting.id })
    expect(busyDetail.status).toBe('transcribed')
    expect(busyDetail.segments.length).toBeGreaterThanOrEqual(5)
    expect(busyReturned).toBeGreaterThanOrEqual(4)
    expect(maxConcurrentAfterLock).toBe(1)

    db.close()
  })

  it('warms up LAN private IP (192.168.1.18) with 1 chunk, then immediately jumps to 3 concurrent chunks once chunk 1 succeeds', async () => {
    const root = makeTempDir('meeting-relay-lan-warmup-')
    const configStore = new ConfigStore({ dataRoot: root })
    configStore.update({
      asr: {
        provider: 'custom',
        protocol: 'openai',
        baseUrl: 'http://192.168.1.18:8001/v1',
        model: 'qwen3-asr-1.7b',
        chunkSeconds: 20,
        asyncMode: 'off',
        concurrency: 0
      },
      ai: { autoSummarize: false }
    })
    const secretStore = new SecretStore({ dataRoot: root, safeStorage: null })
    secretStore.set('asrApiKey', 'sk-lan')
    const db = new MeetingDatabase(join(root, 'meeting-relay.sqlite'))
    const repo = new MeetingRepo(db, root)
    const corpus = new CorpusService(db)
    const templates = new TemplateService(db)

    const meeting = repo.createMeeting({
      title: 'LAN Warmup Concurrency Test',
      appId: 'manual',
      appName: '导入音频',
      status: 'recorded'
    })
    // 115s WAV at 20s chunks -> 6 chunks
    writeFileSync(
      join(meeting.dirPath, 'system.wav'),
      encodeWavPcm16(makeToneSamples(115, 16000, 0.25), 16000, 1)
    )
    repo.refreshAudioMetadata(meeting.id)

    let inFlight = 0
    let maxInFlightDuringChunk1 = 0
    let maxInFlightAfterChunk1 = 0
    let chunk1Completed = false
    let warmWaveCount = 0
    let callSeq = 0

    let releaseWarmWave!: () => void
    const warmWaveGate = new Promise<void>((resolve) => {
      releaseWarmWave = resolve
    })

    const lanWarmupFetch: FetchLike = async () => {
      const seq = ++callSeq
      inFlight++
      if (!chunk1Completed) {
        maxInFlightDuringChunk1 = Math.max(maxInFlightDuringChunk1, inFlight)
        // Yield several microtask/macrotask ticks to prove NO 2nd chunk launches while chunk 1 is still warming up
        await Promise.resolve()
        await new Promise((r) => setTimeout(r, 15))
        maxInFlightDuringChunk1 = Math.max(maxInFlightDuringChunk1, inFlight)
        inFlight--
        chunk1Completed = true
        return new Response(JSON.stringify({ text: 'chunk-1-warm' }), { status: 200 })
      }

      // After chunk 1 finishes, deterministic barrier waits for all 3 concurrent chunks to arrive together!
      warmWaveCount++
      maxInFlightAfterChunk1 = Math.max(maxInFlightAfterChunk1, inFlight)
      if (warmWaveCount >= 3) {
        releaseWarmWave()
      } else {
        let safetyTimer: NodeJS.Timeout | undefined
        try {
          await Promise.race([
            warmWaveGate,
            new Promise<void>((r) => {
              safetyTimer = setTimeout(r, 2000)
            })
          ])
        } finally {
          if (safetyTimer) clearTimeout(safetyTimer)
        }
      }
      maxInFlightAfterChunk1 = Math.max(maxInFlightAfterChunk1, inFlight)
      inFlight--
      return new Response(JSON.stringify({ text: `chunk-${seq}` }), { status: 200 })
    }

    const mgr = new PipelineManager({
      configStore,
      secretStore,
      meetingRepo: repo,
      corpusService: corpus,
      templateService: templates,
      db,
      asrClient: new AsrClient({ fetchImpl: lanWarmupFetch, baseRetryDelayMs: 1 })
    })

    const detail = await mgr.transcribe({ meetingId: meeting.id })
    expect(detail.status).toBe('transcribed')
    expect(detail.segments.length).toBeGreaterThanOrEqual(6)
    expect(maxInFlightDuringChunk1).toBe(1)
    expect(maxInFlightAfterChunk1).toBeGreaterThanOrEqual(3)

    db.close()
  })

  it('unwraps error.cause.code and target URL in network errors (never bare fetch failed) and clears capabilityCache cleanly', async () => {
    const hostUnreachErr = new TypeError('fetch failed', {
      cause: Object.assign(new Error('connect EHOSTUNREACH 192.168.0.1:80'), {
        code: 'EHOSTUNREACH'
      })
    })
    const netErrClient = new AsrClient({
      fetchImpl: async () => {
        throw hostUnreachErr
      },
      baseRetryDelayMs: 1
    })

    // 1. transcribeChunk unwraps cause + includes safe target URL (stripped of query/auth)
    await expect(
      netErrClient.transcribeChunk(
        {
          index: 0,
          buffer: encodeWavPcm16(makeToneSamples(1, 16000, 0.2), 16000, 1),
          fileName: 'mic-chunk-001.wav',
          mimeType: 'audio/wav',
          offsetSec: 0,
          durationSec: 1,
          rms: 0.2
        },
        'mic',
        {
          protocol: 'openai',
          baseUrl: 'http://user:secret@192.168.0.1/v1',
          model: 'qwen3-asr-1.7b',
          maxRetries: 1
        }
      )
    ).rejects.toThrow(/http:\/\/192\.168\.0\.1\/v1\/audio\/transcriptions.*EHOSTUNREACH/)

    // Verify user:secret is never leaked in the thrown error message
    try {
      await netErrClient.transcribeChunk(
        {
          index: 0,
          buffer: encodeWavPcm16(makeToneSamples(1, 16000, 0.2), 16000, 1),
          fileName: 'mic-chunk-001.wav',
          mimeType: 'audio/wav',
          offsetSec: 0,
          durationSec: 1,
          rms: 0.2
        },
        'mic',
        {
          protocol: 'openai',
          baseUrl: 'http://user:secret@192.168.0.1/v1',
          model: 'qwen3-asr-1.7b',
          maxRetries: 1
        }
      )
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      expect(msg).not.toBe('fetch failed')
      expect(msg).not.toContain('user:secret')
      expect(msg).toContain('http://192.168.0.1/v1/audio/transcriptions')
      expect(msg).toContain('EHOSTUNREACH')
    }

    // 2. testAsrConnection & listModels also unwrap cause + safe URL
    const testRes = await netErrClient.testAsrConnection({
      protocol: 'openai',
      baseUrl: 'http://192.168.0.1/v1',
      model: 'qwen3-asr-1.7b'
    })
    expect(testRes.ok).toBe(false)
    expect(testRes.message).toContain('http://192.168.0.1/v1/audio/transcriptions')
    expect(testRes.message).toContain('EHOSTUNREACH')

    const modelsRes = await netErrClient.listModels({
      protocol: 'openai',
      baseUrl: 'http://192.168.0.1/v1'
    })
    expect(modelsRes.ok).toBe(false)
    expect(modelsRes.message).toContain('http://192.168.0.1/v1/models')
    expect(modelsRes.message).toContain('EHOSTUNREACH')

    // 3. clearCapabilityCache() & pipelineManager.clearAsrCapabilityCache() wipe cached capabilities cleanly
    const root = makeTempDir('meeting-relay-cache-')
    const configStore = new ConfigStore({ dataRoot: root })
    const secretStore = new SecretStore({ dataRoot: root, safeStorage: null })
    const db = new MeetingDatabase(join(root, 'meeting-relay.sqlite'))
    const repo = new MeetingRepo(db, root)
    const corpus = new CorpusService(db)
    const templates = new TemplateService(db)

    const cacheClient = new AsrClient({ baseRetryDelayMs: 1 })
    cacheClient.updateCachedCapabilities('https://api.io-ai.tech/v1', 'Qwen3-ASR-1.7B', {
      supportsAsyncMeetings: false,
      supportsVerboseJson: false,
      maxSyncChunkSec: 30
    })
    expect(
      cacheClient.getCachedCapabilities('https://api.io-ai.tech/v1', 'Qwen3-ASR-1.7B')
    ).toEqual({
      supportsAsyncMeetings: false,
      supportsVerboseJson: false,
      maxSyncChunkSec: 30
    })

    const cacheMgr = new PipelineManager({
      configStore,
      secretStore,
      meetingRepo: repo,
      corpusService: corpus,
      templateService: templates,
      db,
      asrClient: cacheClient
    })
    cacheMgr.clearAsrCapabilityCache()
    expect(
      cacheClient.getCachedCapabilities('https://api.io-ai.tech/v1', 'Qwen3-ASR-1.7B')
    ).toBeUndefined()

    db.close()
  })
})
