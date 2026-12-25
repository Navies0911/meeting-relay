import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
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
