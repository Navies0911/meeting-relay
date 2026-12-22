import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import {
  ConfigStore,
  CorpusService,
  MeetingDatabase,
  MeetingRepo,
  SecretStore,
  TemplateService,
  getConfigPath,
  getDatabasePath,
  getMeetingsRoot,
  getSecretsPath
} from '../src/main/storage'
import { PipelineManager, encodeWavPcm16 } from '../src/main/pipeline'
import {
  buildMeetingAudioUrl,
  handleMeetingAudioRequest,
  resolveSafeMeetingAudioPath
} from '../src/main/protocol'
import type { PipelineProgressEvent, SummaryStreamChunk } from '@shared/types'

interface CapturedMultipartFields {
  fields: Record<string, string>
  fileName: string | null
  fileSize: number
}

interface CapturedRequest {
  method: string
  url: string
  headers: IncomingMessage['headers']
  rawBody: Buffer
  json?: Record<string, unknown>
  multipart?: CapturedMultipartFields
}

function parseMultipartFormData(raw: Buffer, contentType: string): CapturedMultipartFields {
  const boundaryMatch = /boundary=([^;\s]+)/i.exec(contentType)
  const fields: Record<string, string> = {}
  let fileName: string | null = null
  let fileSize = 0

  if (!boundaryMatch) {
    return { fields, fileName, fileSize }
  }

  const boundary = boundaryMatch[1].replace(/^"|"$/g, '')
  const rawStr = raw.toString('latin1')
  const parts = rawStr.split(`--${boundary}`)

  for (const part of parts) {
    if (!part || part === '--' || part === '--\r\n') continue
    const headerEnd = part.indexOf('\r\n\r\n')
    if (headerEnd === -1) continue
    const headerSection = part.slice(0, headerEnd)
    // Strip trailing CRLF before next boundary
    const bodyLatin1 = part.slice(headerEnd + 4).replace(/\r\n$/, '')
    const nameMatch = /name="([^"]+)"/i.exec(headerSection)
    if (!nameMatch) continue
    const fieldName = nameMatch[1]
    const fileMatch = /filename="([^"]+)"/i.exec(headerSection)
    if (fileMatch) {
      fileName = fileMatch[1]
      fileSize = Buffer.byteLength(bodyLatin1, 'latin1')
    } else {
      fields[fieldName] = Buffer.from(bodyLatin1, 'latin1').toString('utf8')
    }
  }

  return { fields, fileName, fileSize }
}

function makeSpeechToneWav(durationSec: number, amp = 0.25, freq = 340, sampleRate = 16000): Buffer {
  const totalSamples = Math.floor(durationSec * sampleRate)
  const samples = new Float32Array(totalSamples)
  // Pad 0.25s silence at start & end so adaptive VAD noise floor stays low
  const pad = Math.min(Math.floor(sampleRate * 0.25), Math.floor(totalSamples / 4))
  for (let i = pad; i < totalSamples - pad; i++) {
    samples[i] = Math.sin((2 * Math.PI * freq * i) / sampleRate) * amp
  }
  return encodeWavPcm16(samples, sampleRate, 1)
}

function readRequestBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

describe('Meeting Relay End-to-End Local HTTP Integration Suite', () => {
  let server: Server
  let baseUrl = ''
  let capturedRequests: CapturedRequest[] = []
  let forceAsrVerbose400 = false

  const tempDirs: string[] = []
  const openDbs: MeetingDatabase[] = []

  function createWorkspace(prefix = 'meeting-relay-int-'): {
    dataRoot: string
    configStore: ConfigStore
    secretStore: SecretStore
    db: MeetingDatabase
    meetingRepo: MeetingRepo
    corpusService: CorpusService
    templateService: TemplateService
  } {
    const dataRoot = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dataRoot)

    const configStore = new ConfigStore({ dataRoot })
    const secretStore = new SecretStore({ dataRoot, safeStorage: null })
    const db = new MeetingDatabase(getDatabasePath(dataRoot))
    openDbs.push(db)
    const meetingRepo = new MeetingRepo(db, () => configStore.getDataRoot())
    const corpusService = new CorpusService(db)
    const templateService = new TemplateService(db)

    return {
      dataRoot,
      configStore,
      secretStore,
      db,
      meetingRepo,
      corpusService,
      templateService
    }
  }

  beforeAll(async () => {
    server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      try {
        const rawBody = await readRequestBody(req)
        const contentType = String(req.headers['content-type'] ?? '')
        const url = req.url ?? '/'
        const record: CapturedRequest = {
          method: req.method ?? 'GET',
          url,
          headers: req.headers,
          rawBody
        }

        if (contentType.includes('multipart/form-data')) {
          record.multipart = parseMultipartFormData(rawBody, contentType)
        } else if (contentType.includes('application/json') && rawBody.length > 0) {
          try {
            record.json = JSON.parse(rawBody.toString('utf8')) as Record<string, unknown>
          } catch {
            // ignore
          }
        }
        capturedRequests.push(record)

        // 1. OpenAI-compatible ASR endpoint: /v1/audio/transcriptions
        if (url === '/v1/audio/transcriptions' && req.method === 'POST') {
          const fields = record.multipart?.fields ?? {}
          const fileName = record.multipart?.fileName ?? ''
          const responseFormat = fields.response_format ?? 'json'

          // Connection test ping
          if (fileName === 'test.wav') {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ text: '' }))
            return
          }

          if (forceAsrVerbose400 && responseFormat === 'verbose_json') {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(
              JSON.stringify({
                error: { message: 'response_format verbose_json is not supported by this model' }
              })
            )
            return
          }

          if (responseFormat === 'json') {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(
              JSON.stringify({
                text: '我们将在下周交付 欧神贝斯 与 飞书多维表 集成方案。'
              })
            )
            return
          }

          // verbose_json track-specific realistic mock output:
          // - system track: customer speech with misrecognized alias + clear remote audio
          // - mic track: includes PromptEcho hallucination, acoustic bleed duplicate of system track,
          //              plus genuine speaker utterance containing aliases and a standalone canonical term
          if (fileName.startsWith('system')) {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(
              JSON.stringify({
                text: '客户希望下季度上线欧神贝斯集群并核对最终报价单。',
                segments: [
                  {
                    start: 0.4,
                    end: 2.1,
                    text: '客户希望下季度上线欧神贝斯集群并核对最终报价单。',
                    avg_logprob: -0.15,
                    no_speech_prob: 0.02
                  }
                ]
              })
            )
            return
          }

          // mic track
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              text: 'mic transcript',
              segments: [
                {
                  // PromptEcho hallucination repeating injected vocabulary list -> MUST be stripped
                  start: 0.0,
                  end: 0.3,
                  text: '领域术语与专有名词参考：OceanBase、飞书多维表格、极光星云',
                  avg_logprob: -0.4,
                  no_speech_prob: 0.3
                },
                {
                  // Cross-track acoustic bleed duplicate of system track (lower RMS on mic) -> MUST be dropped
                  start: 0.45,
                  end: 2.05,
                  text: '客户希望下季度上线欧神贝斯集群并核对最终报价单',
                  avg_logprob: -0.35,
                  no_speech_prob: 0.05
                },
                {
                  // Genuine mic utterance with misrecognized aliases -> MUST be kept and normalized
                  start: 2.3,
                  end: 3.7,
                  text: '收到，我们明天用飞书多维表整理极光星云部署排期。',
                  avg_logprob: -0.12,
                  no_speech_prob: 0.01
                },
                {
                  // Standalone single canonical term -> MUST NOT be dropped by PromptEcho
                  start: 3.8,
                  end: 4.1,
                  text: 'OceanBase',
                  avg_logprob: -0.1,
                  no_speech_prob: 0.01
                }
              ]
            })
          )
          return
        }

        // 2. OpenAI-compatible Chat Completions: /v1/chat/completions
        if (url === '/v1/chat/completions' && req.method === 'POST') {
          const body = record.json ?? {}
          const isStream = Boolean(body.stream)
          const messages = (body.messages as Array<{ role: string; content: string }>) ?? []
          const userMsg = messages.find((m) => m.role === 'user')?.content ?? ''

          if (!isStream) {
            const reply = userMsg.includes('Reply with OK')
              ? 'OK'
              : `Map提取要点：客户确认 OceanBase 部署方案与预算范围 [00:02]。`
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(
              JSON.stringify({
                id: 'chatcmpl-test',
                object: 'chat.completion',
                choices: [{ index: 0, message: { role: 'assistant', content: reply } }]
              })
            )
            return
          }

          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive'
          })
          const deltas = [
            '## 一、会议摘要\n',
            '双方确认下季度推进 **OceanBase** 集群与 **极光星云** 方案落地 [00:00]，',
            '我方将于明日通过 **飞书多维表格** 同步报价与排期 [00:02]。\n\n',
            '## 二、下一步行动项\n',
            '- 整理排期并发送客户确认 [00:02]\n'
          ]
          for (const delta of deltas) {
            res.write(
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: delta } }] })}\n\n`
            )
          }
          res.write('data: [DONE]\n\n')
          res.end()
          return
        }

        // 3. Anthropic Messages API: /v1/messages
        if (url === '/v1/messages' && req.method === 'POST') {
          const body = record.json ?? {}
          const isStream = Boolean(body.stream)

          if (!isStream) {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(
              JSON.stringify({
                id: 'msg-test',
                type: 'message',
                content: [{ type: 'text', text: 'OK' }]
              })
            )
            return
          }

          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive'
          })
          const chunks = [
            '## Anthropic Claude 纪要\n',
            '- 客户重点关注 **OceanBase** 集群稳定性 [00:00]\n',
            '- 明日交付 **飞书多维表格** 排期表 [00:02]\n'
          ]
          res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start' })}\n\n`)
          for (const text of chunks) {
            res.write(
              `event: content_block_delta\ndata: ${JSON.stringify({
                type: 'content_block_delta',
                delta: { type: 'text_delta', text }
              })}\n\n`
            )
          }
          res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`)
          res.end()
          return
        }

        // 4. OpenAI-compatible GET /v1/models
        if (url === '/v1/models' && req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              data: [
                { id: 'gpt-4.1' },
                { id: 'gpt-4o-mini' },
                { id: 'whisper-1' },
                { id: 'gpt-4o-transcribe' }
              ]
            })
          )
          return
        }

        // 5. Google Gemini GET /v1beta/models
        if (url.startsWith('/v1beta/models') && req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              models: [
                {
                  name: 'models/gemini-transcribe-1',
                  displayName: 'Gemini Transcribe 1',
                  supportedGenerationMethods: ['generateContent']
                },
                {
                  name: 'models/gemini-3.8-flash',
                  displayName: 'Gemini 3.8 Flash',
                  supportedGenerationMethods: ['generateContent']
                },
                {
                  name: 'models/gemini-2.5-pro',
                  displayName: 'Gemini 2.5 Pro',
                  supportedGenerationMethods: ['generateContent']
                }
              ]
            })
          )
          return
        }

        // 6. Google Gemini Interactions API: POST /v1beta/interactions (gemini-transcribe-1)
        if (url === '/v1beta/interactions' && req.method === 'POST') {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              model: 'models/gemini-transcribe-1',
              output_text: 'Speaker 1: 我们今天确认 OceanBase 私有化报价。\nSpeaker 2: 好的，周五前发出正式方案。',
              outputs: [
                {
                  annotations: [
                    { start_offset_sec: 0.1, end_offset_sec: 0.9, speaker_tag: 1, text: '我们今天确认' },
                    { start_offset_sec: 0.9, end_offset_sec: 1.6, speaker_tag: 1, text: 'OceanBase私有化报价。' },
                    { start_offset_sec: 2.0, end_offset_sec: 2.9, speaker_tag: 2, text: '好的，周五前发出正式方案。' }
                  ]
                }
              ]
            })
          )
          return
        }

        // 7. Google Gemini generateContent / streamGenerateContent
        if (url.startsWith('/v1beta/models/') && req.method === 'POST') {
          if (url.includes(':streamGenerateContent')) {
            res.writeHead(200, {
              'Content-Type': 'text/event-stream; charset=utf-8',
              'Cache-Control': 'no-cache'
            })
            res.write(
              `data: ${JSON.stringify({
                candidates: [{ content: { parts: [{ text: '## 一、会议摘要\n双方对齐 OceanBase 私有化报价 [00:00]。' }] } }]
              })}\n\n`
            )
            res.end()
            return
          }
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              candidates: [{ content: { parts: [{ text: 'OceanBase私有化报价对齐' }] } }]
            })
          )
          return
        }

        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: `Unhandled route: ${url}` } }))
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: String(err) } }))
      }
    })

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve())
    })
    const addr = server.address()
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to bind local mock server')
    }
    baseUrl = `http://127.0.0.1:${addr.port}`
  })

  afterEach(() => {
    capturedRequests = []
    forceAsrVerbose400 = false
    while (openDbs.length > 0) {
      try {
        openDbs.pop()!.close()
      } catch {
        // ignore
      }
    }
    while (tempDirs.length > 0) {
      try {
        rmSync(tempDirs.pop()!, { recursive: true, force: true })
      } catch {
        // ignore
      }
    }
  })

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  it('runs full dual-track ASR -> PromptEcho -> cross-track dedup -> alias correction -> OpenAI & Anthropic SSE summaries with corpus injection', async () => {
    const ws = createWorkspace()
    const asrSecret = 'sk-asr-super-secret-token-987654'
    const aiSecret = 'sk-ai-super-secret-token-123456'

    ws.secretStore.set('asrApiKey', asrSecret)
    ws.secretStore.set('aiApiKey', aiSecret)

    ws.configStore.update({
      asr: {
        provider: 'custom',
        baseUrl: `${baseUrl}/v1`,
        model: 'whisper-1',
        language: 'zh',
        autoTranscribe: false,
        enableCorpusPrompt: true,
        enablePostCorrection: true,
        enableCrossTrackDedup: true,
        requestVerboseJson: true
      },
      ai: {
        presetId: 'custom',
        provider: 'openai',
        baseUrl: `${baseUrl}/v1`,
        model: 'gpt-4o-mini',
        autoSummarize: false,
        enableCorpusGlossary: true
      }
    })

    // Verify secrets live encrypted in secrets.enc and NEVER appear in config.json
    const rawConfigJson = readFileSync(getConfigPath(ws.dataRoot), 'utf8')
    const rawSecretsEnc = readFileSync(getSecretsPath(ws.dataRoot), 'utf8')
    expect(rawConfigJson).not.toContain(asrSecret)
    expect(rawConfigJson).not.toContain(aiSecret)
    expect(rawConfigJson).not.toContain('asrApiKey')
    expect(rawConfigJson).not.toContain('aiApiKey')
    expect(rawSecretsEnc).not.toContain(asrSecret)
    expect(rawSecretsEnc).not.toContain(aiSecret)
    expect(ws.secretStore.get('asrApiKey')).toBe(asrSecret)
    expect(ws.secretStore.get('aiApiKey')).toBe(aiSecret)

    // Populate domain corpus
    const entry1 = ws.corpusService.create({
      term: 'OceanBase',
      aliases: ['欧神贝斯', 'Ocean Base'],
      description: '原生分布式关系数据库',
      category: '产品术语',
      enabled: true
    })
    const entry2 = ws.corpusService.create({
      term: '飞书多维表格',
      aliases: ['飞书多维表'],
      description: '项目进度与客户数据协同平台',
      category: '产品术语',
      enabled: true
    })
    ws.corpusService.create({
      term: '极光星云',
      aliases: ['极光星雲'],
      description: '大客户专属私有云部署项目',
      category: '客户名称',
      enabled: true
    })

    // Create dual-track meeting where system track is louder than mic track (simulating speaker bleed into mic)
    const meeting = ws.meetingRepo.createMeeting({
      title: '华东大客户 OceanBase 方案对齐会',
      appId: 'feishu',
      appName: '飞书 / Lark',
      status: 'recorded'
    })
    writeFileSync(join(meeting.dirPath, 'mic.wav'), makeSpeechToneWav(4.5, 0.08, 300))
    writeFileSync(join(meeting.dirPath, 'system.wav'), makeSpeechToneWav(4.5, 0.35, 420))
    ws.meetingRepo.refreshAudioMetadata(meeting.id)

    const pipeline = new PipelineManager({
      configStore: ws.configStore,
      secretStore: ws.secretStore,
      meetingRepo: ws.meetingRepo,
      corpusService: ws.corpusService,
      templateService: ws.templateService,
      db: ws.db
    })

    // Test connection helpers against real HTTP server
    const asrTest = await pipeline.testAsr()
    expect(asrTest.ok).toBe(true)
    const aiTestOpenAi = await pipeline.testAi()
    expect(aiTestOpenAi.ok).toBe(true)

    const progressEvents: PipelineProgressEvent[] = []
    const streamChunks: SummaryStreamChunk[] = []
    pipeline.onProgress((e) => progressEvents.push(e))
    pipeline.onSummaryStream((c) => streamChunks.push(c))

    // 1. Run ASR transcription
    capturedRequests = []
    const transcribed = await pipeline.transcribe({ meetingId: meeting.id })

    // Verify ASR HTTP requests carried auth header AND corpus prompt
    const asrReqs = capturedRequests.filter((r) => r.url === '/v1/audio/transcriptions')
    expect(asrReqs.length).toBe(2) // mic + system
    for (const req of asrReqs) {
      expect(req.headers.authorization).toBe(`Bearer ${asrSecret}`)
      expect(req.multipart?.fields.prompt).toContain('OceanBase')
      expect(req.multipart?.fields.prompt).toContain('飞书多维表格')
      expect(req.multipart?.fields.prompt).toContain('极光星云')
      expect(req.multipart?.fields.response_format).toBe('verbose_json')
    }

    // Verify PromptEcho stripped, cross-track bleed removed, standalone canonical term kept, aliases corrected
    expect(transcribed.status).toBe('transcribed')
    expect(transcribed.segments.length).toBe(3)
    expect(transcribed.segments.some((s) => s.text.includes('领域术语与专有名词参考'))).toBe(false)

    // System segment: '欧神贝斯' -> 'OceanBase'
    const sysSeg = transcribed.segments.find((s) => s.track === 'system')
    expect(sysSeg).toBeDefined()
    expect(sysSeg?.rawText).toContain('欧神贝斯')
    expect(sysSeg?.text).toContain('OceanBase')
    expect(sysSeg?.corrections).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          from: '欧神贝斯',
          to: 'OceanBase',
          corpusEntryId: entry1.id
        })
      ])
    )

    // Mic bleed duplicate of system segment was suppressed; genuine mic utterance was normalized
    const micSegs = transcribed.segments.filter((s) => s.track === 'mic')
    expect(micSegs).toHaveLength(2)
    expect(micSegs.some((s) => s.text.includes('核对最终报价单'))).toBe(false)
    const normalizedMic = micSegs.find((s) => s.text.includes('飞书多维表格'))
    expect(normalizedMic?.rawText).toContain('飞书多维表')
    expect(normalizedMic?.corrections).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          from: '飞书多维表',
          to: '飞书多维表格',
          corpusEntryId: entry2.id
        })
      ])
    )
    expect(micSegs.some((s) => s.text === 'OceanBase')).toBe(true)

    // 2. Run OpenAI SSE summarization & verify glossary injection
    capturedRequests = []
    const openAiSummary = await pipeline.summarize({ meetingId: meeting.id })
    expect(openAiSummary.status).toBe('completed')
    expect(openAiSummary.summaryTemplateId).toBeTruthy()
    expect(openAiSummary.summaryTemplateId).not.toBe('auto')
    expect(openAiSummary.summaryMarkdown).toContain('**OceanBase**')
    expect(openAiSummary.summaryMarkdown).toContain('[00:02]')
    expect(streamChunks.filter((c) => !c.done).length).toBeGreaterThanOrEqual(3)
    expect(streamChunks[streamChunks.length - 1]?.done).toBe(true)

    const openAiReq = capturedRequests.find(
      (r) => r.url === '/v1/chat/completions' && r.json?.stream === true
    )
    expect(openAiReq?.headers.authorization).toBe(`Bearer ${aiSecret}`)
    const openAiMessages = openAiReq?.json?.messages as Array<{ role: string; content: string }>
    expect(openAiMessages[0].role).toBe('system')
    expect(openAiMessages[0].content).toContain('OceanBase')
    expect(openAiMessages[0].content).toContain('原生分布式关系数据库')
    expect(openAiMessages[0].content).toContain('飞书多维表格')

    // 3. Switch to Anthropic provider & verify Anthropic SSE + glossary in `system` field + testAi
    ws.configStore.update({
      ai: {
        presetId: 'anthropic',
        provider: 'anthropic',
        baseUrl,
        model: 'claude-3-7-sonnet-latest',
        enableCorpusGlossary: true
      }
    })
    const aiTestAnthropic = await pipeline.testAi()
    expect(aiTestAnthropic.ok).toBe(true)

    capturedRequests = []
    const anthropicSummary = await pipeline.summarize({ meetingId: meeting.id })
    expect(anthropicSummary.status).toBe('completed')
    expect(anthropicSummary.summaryMarkdown).toContain('Anthropic Claude 纪要')
    expect(anthropicSummary.summaryMarkdown).toContain('**OceanBase**')

    const anthropicReq = capturedRequests.find(
      (r) => r.url === '/v1/messages' && r.json?.stream === true
    )
    expect(anthropicReq?.headers['x-api-key']).toBe(aiSecret)
    expect(anthropicReq?.headers['anthropic-version']).toBe('2023-06-01')
    expect(String(anthropicReq?.json?.system ?? '')).toContain('OceanBase')
    expect(String(anthropicReq?.json?.system ?? '')).toContain('原生分布式关系数据库')
    expect(String(anthropicReq?.json?.system ?? '')).toContain('极光星云')
    expect(progressEvents.some((e) => e.stage === 'done')).toBe(true)
  })

  it('automatically falls back from verbose_json HTTP 400 to json and runs Map-Reduce on long transcripts', async () => {
    const ws = createWorkspace('meeting-relay-mr-')
    ws.secretStore.set('asrApiKey', 'sk-asr-key')
    ws.secretStore.set('aiApiKey', 'sk-ai-key')
    ws.configStore.update({
      asr: {
        provider: 'openai-gpt4o-transcribe',
        baseUrl: `${baseUrl}/v1`,
        model: 'gpt-4o-transcribe',
        autoTranscribe: false,
        requestVerboseJson: true,
        enableCorpusPrompt: true,
        enablePostCorrection: true
      },
      ai: {
        presetId: 'openai',
        provider: 'openai',
        baseUrl: `${baseUrl}/v1`,
        model: 'gpt-4o-mini',
        autoSummarize: false,
        enableCorpusGlossary: true
      }
    })
    ws.corpusService.create({
      term: 'OceanBase',
      aliases: ['欧神贝斯'],
      description: '分布式数据库',
      category: '产品术语',
      enabled: true
    })
    ws.corpusService.create({
      term: '飞书多维表格',
      aliases: ['飞书多维表'],
      description: '协同表格',
      category: '产品术语',
      enabled: true
    })

    const meeting = ws.meetingRepo.createMeeting({
      title: '超长架构评审会议',
      appId: 'tencent-meeting',
      appName: '腾讯会议',
      status: 'recorded'
    })
    writeFileSync(join(meeting.dirPath, 'system.wav'), makeSpeechToneWav(2.5, 0.25))
    ws.meetingRepo.refreshAudioMetadata(meeting.id)

    const pipeline = new PipelineManager({
      configStore: ws.configStore,
      secretStore: ws.secretStore,
      meetingRepo: ws.meetingRepo,
      corpusService: ws.corpusService,
      templateService: ws.templateService,
      db: ws.db,
      singlePassCharBudget: 4000,
      mapChunkCharSize: 2000
    })

    // Force HTTP 400 on verbose_json -> verify automatic fallback to json
    forceAsrVerbose400 = true
    capturedRequests = []
    const transcribed = await pipeline.transcribe({ meetingId: meeting.id })
    const asrCalls = capturedRequests.filter((r) => r.url === '/v1/audio/transcriptions')
    expect(asrCalls).toHaveLength(2)
    expect(asrCalls[0].multipart?.fields.response_format).toBe('verbose_json')
    expect(asrCalls[1].multipart?.fields.response_format).toBe('json')
    expect(transcribed.segments).toHaveLength(1)
    expect(transcribed.segments[0].text).toContain('OceanBase')
    expect(transcribed.segments[0].text).toContain('飞书多维表格')

    // Populate long transcript (> 4000 chars) to exercise 2-stage Map-Reduce over real HTTP
    const longSegments = Array.from({ length: 120 }, (_, i) => ({
      id: `seg-${String(i + 1).padStart(4, '0')}`,
      startSec: i * 10,
      endSec: i * 10 + 9,
      track: (i % 2 === 0 ? 'system' : 'mic') as 'system' | 'mic',
      speaker: i % 2 === 0 ? '对方' : '我',
      text: `第 ${i + 1} 轮沟通讨论了 OceanBase 分布式集群架构、预算评审与高可用容灾指标细节。`,
      rawText: `第 ${i + 1} 轮沟通讨论了 OceanBase 分布式集群架构、预算评审与高可用容灾指标细节。`
    }))
    ws.meetingRepo.saveTranscript(meeting.id, longSegments)

    capturedRequests = []
    const reduced = await pipeline.summarize({ meetingId: meeting.id })
    expect(reduced.status).toBe('completed')

    const chatCalls = capturedRequests.filter((r) => r.url === '/v1/chat/completions')
    const mapCalls = chatCalls.filter((c) => c.json?.stream === false)
    const reduceCalls = chatCalls.filter((c) => c.json?.stream === true)
    expect(mapCalls.length).toBeGreaterThanOrEqual(2)
    expect(reduceCalls).toHaveLength(1)
    expect(
      ((reduceCalls[0].json?.messages as Array<{ content: string }>)[1]?.content ?? '').includes(
        '分段提炼'
      )
    ).toBe(true)
  })

  it('supports Chinese 1-char, 2-char, 3+-char, and English search via MeetingRepo.search()', () => {
    const ws = createWorkspace('meeting-relay-search-')
    const m1 = ws.meetingRepo.createMeeting({
      title: '华南渠道合作推进会',
      appId: 'wechat',
      appName: '微信',
      status: 'completed'
    })
    ws.meetingRepo.saveTranscript(m1.id, [
      {
        id: 'seg-0001',
        startSec: 12.5,
        endSec: 18.0,
        track: 'system',
        speaker: '张总',
        text: '我们准备引入 Kubernetes 集群并评估私有化报价方案。',
        rawText: '我们准备引入 Kubernetes 集群并评估私有化报价方案。'
      }
    ])
    ws.meetingRepo.update(m1.id, {
      notesMarkdown: '客户重点关注信创认证与年度维保费用'
    })

    const m2 = ws.meetingRepo.createMeeting({
      title: 'Q4 Roadmap Sync',
      appId: 'zoom',
      appName: 'Zoom',
      status: 'completed'
    })
    ws.meetingRepo.saveSummary(m2.id, 'Agreed on Enterprise SLA targets and OceanBase migration.')

    // 1-char Chinese search
    const hit1 = ws.meetingRepo.search('张')
    expect(hit1.map((h) => h.meetingId)).toContain(m1.id)

    // 2-char Chinese search (LIKE fallback)
    const hit2 = ws.meetingRepo.search('报价')
    expect(hit2).toHaveLength(1)
    expect(hit2[0].meetingId).toBe(m1.id)
    expect(hit2[0].matchSource).toBe('transcript')
    expect(hit2[0].segmentId).toBe('seg-0001')
    expect(hit2[0].startSec).toBe(12.5)

    // 3+-char Chinese search (FTS5 trigram)
    const hit3 = ws.meetingRepo.search('信创认证')
    expect(hit3).toHaveLength(1)
    expect(hit3[0].meetingId).toBe(m1.id)
    expect(hit3[0].matchSource).toBe('notes')

    // Case-insensitive English search (FTS5 trigram)
    const hitEn1 = ws.meetingRepo.search('kubernetes')
    expect(hitEn1).toHaveLength(1)
    expect(hitEn1[0].meetingId).toBe(m1.id)

    const hitEn2 = ws.meetingRepo.search('oceanbase')
    expect(hitEn2).toHaveLength(1)
    expect(hitEn2[0].meetingId).toBe(m2.id)
    expect(hitEn2[0].matchSource).toBe('summary')
  })

  it('serves meeting-audio:// with 206 Partial Content seeking and blocks path traversal', async () => {
    const ws = createWorkspace('meeting-relay-proto-')
    const meeting = ws.meetingRepo.createMeeting({
      title: 'Audio Protocol Verification',
      appId: 'manual',
      appName: '手动录制',
      status: 'recorded'
    })
    const wavBuf = makeSpeechToneWav(1.5, 0.2)
    const sysWavPath = join(meeting.dirPath, 'system.wav')
    writeFileSync(sysWavPath, wavBuf)

    const meetingsRoot = getMeetingsRoot(ws.dataRoot)
    const url = buildMeetingAudioUrl(meetingsRoot, sysWavPath)
    expect(url).toMatch(/^meeting-audio:\/\/local\//)

    // 206 Partial Content range request
    const rangeRes = await handleMeetingAudioRequest(
      new Request(url!, { headers: { Range: 'bytes=0-1023' } }),
      meetingsRoot
    )
    expect(rangeRes.status).toBe(206)
    expect(rangeRes.headers.get('content-type')).toBe('audio/wav')
    expect(rangeRes.headers.get('accept-ranges')).toBe('bytes')
    expect(rangeRes.headers.get('content-range')).toBe(`bytes 0-1023/${wavBuf.length}`)
    const rangeBytes = Buffer.from(await rangeRes.arrayBuffer())
    expect(rangeBytes.length).toBe(1024)
    expect(rangeBytes.subarray(0, 4).toString('ascii')).toBe('RIFF')

    // 416 Range Not Satisfiable
    const badRange = await handleMeetingAudioRequest(
      new Request(url!, { headers: { Range: `bytes=${wavBuf.length + 100}-` } }),
      meetingsRoot
    )
    expect(badRange.status).toBe(416)

    // 403 Path traversal attempts (raw resolver rejects dot segments, encoded traversal, and backslashes)
    for (const malicious of [
      'meeting-audio://local/../../config.json',
      'meeting-audio://local/%2e%2e/%2e%2e/secrets.enc',
      'meeting-audio://local/2026\\..\\secrets.enc'
    ]) {
      expect(resolveSafeMeetingAudioPath(meetingsRoot, malicious)).toBeNull()
    }
    const encodedSlashBlocked = await handleMeetingAudioRequest(
      new Request('meeting-audio://local/2026/%2f..%2fsecrets.enc'),
      meetingsRoot
    )
    expect(encodedSlashBlocked.status).toBe(403)
    const rawDotBlocked = await handleMeetingAudioRequest(
      {
        method: 'GET',
        url: 'meeting-audio://local/%2e%2e/%2e%2e/secrets.enc',
        headers: new Headers()
      } as unknown as Request,
      meetingsRoot
    )
    expect(rawDotBlocked.status).toBe(403)
    const normalizedBlocked = await handleMeetingAudioRequest(
      new Request('meeting-audio://local/../../config.json'),
      meetingsRoot
    )
    expect([403, 404]).toContain(normalizedBlocked.status)
  })

  it('runs end-to-end Google Gemini (gemini-transcribe-1 + Gemini AI + model fetch + auto-rename + no-transcript Markdown export)', async () => {
    const ws = createWorkspace('meeting-relay-gemini-')
    ws.secretStore.set('asrApiKey', 'AIza-asr-secret')
    ws.secretStore.set('aiApiKey', 'AIza-ai-secret')
    ws.configStore.update({
      asr: {
        provider: 'google-gemini',
        protocol: 'gemini',
        baseUrl: `${baseUrl}/v1beta`,
        model: 'gemini-transcribe-1',
        language: 'zh',
        enableDiarization: true,
        requestVerboseJson: true,
        autoTranscribe: false
      },
      ai: {
        presetId: 'gemini',
        provider: 'gemini',
        baseUrl: `${baseUrl}/v1beta`,
        model: 'gemini-3.8-flash',
        autoSummarize: true,
        autoRenameTitle: true
      }
    })

    const pipeline = new PipelineManager({
      configStore: ws.configStore,
      secretStore: ws.secretStore,
      meetingRepo: ws.meetingRepo,
      corpusService: ws.corpusService,
      templateService: ws.templateService,
      db: ws.db
    })

    // 1. Model discovery over HTTP for both Gemini ASR & Gemini AI
    const asrModels = await pipeline.listAsrModels()
    expect(asrModels.ok).toBe(true)
    expect(asrModels.models[0]?.id).toBe('gemini-transcribe-1')

    const aiModels = await pipeline.listAiModels()
    expect(aiModels.ok).toBe(true)
    expect(aiModels.models.map((m) => m.id)).toContain('gemini-3.8-flash')
    expect(aiModels.models.map((m) => m.id)).not.toContain('gemini-transcribe-1')

    // 2. Import audio & run Gemini Transcribe -> Gemini Summarize -> Auto-rename
    const srcWav = join(ws.dataRoot, 'weekly-sync.wav')
    writeFileSync(srcWav, makeSpeechToneWav(3.5, 0.25))
    const imported = ws.meetingRepo.importAudio({ filePath: srcWav })
    expect(imported.dirPath.replace(/\\/g, '/')).toMatch(/\/meetings\/\d{4}-\d{2}-\d{2}\//)

    const completed = await pipeline.transcribe({ meetingId: imported.id })
    expect(completed.status).toBe('completed')
    expect(completed.summaryTemplateId).toBe('general-meeting')
    expect(completed.segments).toHaveLength(2)
    expect(completed.segments[0].speaker).toBe('说话人 1')
    expect(completed.segments[1].speaker).toBe('说话人 2')

    // Auto-updated title with YYYY-MM-DD HH:mm + topic, and renamed audio file & folder under date dir
    expect(completed.title).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2} OceanBase私有化报价对齐$/)
    expect(completed.dirPath.replace(/\\/g, '/')).toMatch(
      /\/meetings\/\d{4}-\d{2}-\d{2}\/\d{4}-\d{2}-\d{2} \d{2}-\d{2} OceanBase私有化报价对齐$/
    )
    const renamedAudio = ws.meetingRepo.getAudioFilePath(imported.id, 'system')
    expect(renamedAudio).toBeTruthy()
    expect(renamedAudio!.replace(/\\/g, '/')).toMatch(/OceanBase私有化报价对齐\.wav$/)

    // Audio playback URL works cleanly after rename
    const meetingsRoot = getMeetingsRoot(ws.dataRoot)
    const audioUrl = buildMeetingAudioUrl(meetingsRoot, renamedAudio!)
    expect(audioUrl).toBeTruthy()
    const rangeRes = await handleMeetingAudioRequest(
      new Request(audioUrl!, { headers: { Range: 'bytes=0-255' } }),
      meetingsRoot
    )
    expect(rangeRes.status).toBe(206)

    // Markdown export contains AI summary and NEVER includes raw transcript content
    const exportPath = join(ws.dataRoot, 'summary-only.md')
    const expRes = ws.meetingRepo.exportMarkdown({ meetingId: imported.id, outputPath: exportPath })
    expect(expRes.ok).toBe(true)
    const exportedMd = readFileSync(exportPath, 'utf8')
    expect(exportedMd).toContain(`# ${completed.title}`)
    expect(exportedMd).toContain('双方对齐 OceanBase 私有化报价')
    expect(exportedMd).not.toContain('对话转写记录')
    expect(exportedMd).not.toContain('周五前发出正式方案')
  })
})
