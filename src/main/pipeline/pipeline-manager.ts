import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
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
import { formatMeetingTitleWithDateTime, stripLeadingDateTimePrefix } from '../storage/paths'
import type { SecretStore } from '../storage/secret-store'
import type { TemplateService } from '../storage/template-service'
import { AiClient } from './ai-client'
import { AsrClient, isAbortError, isLocalEndpointUrl } from './asr-client'
import {
  mergeAndPostProcessTranscript,
  type RawAsrSegment
} from './transcript-postprocess'
import { type AudioChunk, prepareAudioChunks } from './wav-chunker'

export interface PipelineManagerDeps {
  configStore: ConfigStore
  secretStore: SecretStore
  meetingRepo: MeetingRepo
  corpusService: CorpusService
  templateService: TemplateService
  db?: MeetingDatabase
  asrClient?: AsrClient
  aiClient?: AiClient
  /** Max concurrent ASR chunk uploads (default 3). */
  asrConcurrency?: number
  /** Max concurrent Map-stage summarization requests (default 2). */
  mapConcurrency?: number
  /** Max formatted transcript length for single-pass summarization (default 48,000 chars). */
  singlePassCharBudget?: number
  /** Target chunk length in chars for Map-Reduce stage 1 (default 32,000 chars). */
  mapChunkCharSize?: number
}

interface ActiveJobEntry {
  jobId: string
  type: 'transcribe' | 'summarize'
  controller: AbortController
}

const DEFAULT_ASR_CONCURRENCY = 3
const DEFAULT_MAP_CONCURRENCY = 2
const DEFAULT_SINGLE_PASS_CHAR_BUDGET = 48_000
const DEFAULT_MAP_CHUNK_CHAR_SIZE = 32_000

async function runWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
  signal?: AbortSignal
): Promise<R[]> {
  if (items.length === 0) {
    return []
  }
  const safeConcurrency = Math.max(1, Math.min(concurrency, items.length))
  const results = new Array<R>(items.length)
  let nextIndex = 0
  let firstError: unknown = null

  const runWorker = async (): Promise<void> => {
    while (firstError === null) {
      if (signal?.aborted) {
        throw new DOMException('The operation was aborted.', 'AbortError')
      }
      const currentIndex = nextIndex
      if (currentIndex >= items.length) {
        return
      }
      nextIndex++
      try {
        results[currentIndex] = await worker(items[currentIndex], currentIndex)
      } catch (error) {
        if (firstError === null) {
          firstError = error
        }
        throw error
      }
    }
  }

  const workers = Array.from({ length: safeConcurrency }, () => runWorker())
  await Promise.all(workers)
  return results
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
    .replace(/^["'“”‘’「」『』《》【】\[\]()（）]+|["'“”‘’「」『』《》【】\[\]()（）]+$/g, '')
    .replace(/[。！？!?,，；;：:.]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()

  cleaned = stripLeadingDateTimePrefix(cleaned)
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
  private readonly asrConcurrency: number
  private readonly mapConcurrency: number
  private readonly singlePassCharBudget: number
  private readonly mapChunkCharSize: number
  private readonly activeJobs = new Map<string, ActiveJobEntry>()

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
    this.asrConcurrency = Math.max(1, deps.asrConcurrency ?? DEFAULT_ASR_CONCURRENCY)
    this.mapConcurrency = Math.max(1, deps.mapConcurrency ?? DEFAULT_MAP_CONCURRENCY)
    this.singlePassCharBudget = Math.max(
      4000,
      deps.singlePassCharBudget ?? DEFAULT_SINGLE_PASS_CHAR_BUDGET
    )
    this.mapChunkCharSize = Math.max(2000, deps.mapChunkCharSize ?? DEFAULT_MAP_CHUNK_CHAR_SIZE)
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

  cancel(meetingId: string): void {
    const active = this.activeJobs.get(meetingId)
    if (active) {
      active.controller.abort(new DOMException('Canceled by user', 'AbortError'))
    }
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

      // 2. VAD chunking per available track
      this.emitProgress(meetingId, jobId, 'vad', 14, '正在执行自适应静音检测与语义分段…')

      const tasks: Array<{ track: AudioTrackType; chunk: AudioChunk }> = []
      if (micPath) {
        const micChunks = prepareAudioChunks(micPath, {
          targetChunkSec: config.asr.chunkSeconds,
          fileNamePrefix: 'mic'
        })
        for (const chunk of micChunks) {
          tasks.push({ track: 'mic', chunk })
        }
      }
      if (sysPath) {
        const sysChunks = prepareAudioChunks(sysPath, {
          targetChunkSec: config.asr.chunkSeconds,
          fileNamePrefix: 'system'
        })
        for (const chunk of sysChunks) {
          tasks.push({ track: 'system', chunk })
        }
      }

      if (tasks.length === 0) {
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

      // 3. Upload chunks with bounded concurrency
      const injectedPrompt = config.asr.enableCorpusPrompt ? injection.asrPrompt : ''
      const customVocabulary = config.asr.enableCorpusPrompt
        ? enabledCorpus.map((e) => e.term.trim()).filter(Boolean)
        : []
      const hasDualTracks = Boolean(micPath && sysPath)
      let completedChunks = 0
      this.emitProgress(
        meetingId,
        jobId,
        'transcribing',
        18,
        `正在调用 ASR 转写（共 ${tasks.length} 个音频分段）…`,
        `0 / ${tasks.length}`
      )

      const chunkSegmentLists = await runWithConcurrency(
        tasks,
        this.asrConcurrency,
        async (task) => {
          const segs = await this.asrClient.transcribeChunk(task.chunk, task.track, {
            protocol: config.asr.protocol,
            baseUrl: config.asr.baseUrl,
            model: config.asr.model,
            apiKey: asrApiKey,
            language: config.asr.language,
            prompt: injectedPrompt,
            customVocabulary,
            customHeaders: config.asr.customHeaders,
            requestVerboseJson: config.asr.requestVerboseJson,
            enableDiarization: config.asr.enableDiarization && !(hasDualTracks && task.track === 'mic'),
            locale: config.locale,
            signal: controller.signal
          })
          completedChunks++
          const pct = Math.round(18 + (completedChunks / tasks.length) * 64)
          this.emitProgress(
            meetingId,
            jobId,
            'transcribing',
            pct,
            `正在转写音频分段（${completedChunks}/${tasks.length}）…`,
            task.chunk.fileName
          )
          return segs
        },
        controller.signal
      )

      const allRawSegments: RawAsrSegment[] = chunkSegmentLists.flat()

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

    const requestedTemplateId = options.templateId?.trim() || config.ai.defaultTemplateId
    const template =
      this.templateService.get(requestedTemplateId) ??
      this.templateService.get('business-client') ??
      this.templateService.list()[0]

    if (!template) {
      throw new Error('No summary templates available')
    }

    const controller = new AbortController()
    const jobId = randomUUID()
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
      this.emitProgress(meetingId, jobId, 'summarizing', 10, `正在使用「${template.name}」生成 AI 纪要…`)

      const defaultSpeakers =
        config.locale === 'en-US'
          ? { mic: 'Me', system: 'Remote' }
          : { mic: '我', system: '对方' }

      const formattedTranscript =
        meeting.segments.length > 0
          ? formatTranscriptForLlm(meeting.segments, meeting.speakerAliases, defaultSpeakers)
          : '(无语音转写文本，请结合用户备注生成纪要)'

      const corpusPreview = config.ai.enableCorpusGlossary
        ? this.corpusService.previewInjection()
        : { asrPrompt: '', aiGlossary: '', enabledCount: 0, aliasMap: {} }

      const systemPrompt = buildSummarySystemPrompt(
        template,
        corpusPreview.aiGlossary,
        config.ai.language
      )

      let finalSummary = ''

      if (formattedTranscript.length <= this.singlePassCharBudget) {
        // Single-pass streaming summarization
        const userPrompt = renderSummaryUserPrompt(template.userPromptTemplate, {
          title: meeting.title,
          appName: meeting.appName,
          startedAt: meeting.startedAt,
          duration: formatDurationReadable(meeting.durationSec),
          notes: meeting.notesMarkdown,
          transcript: formattedTranscript,
          customPrompt: options.customPrompt
        })

        let lastProgressEmit = Date.now()
        finalSummary = await this.aiClient.streamChat(
          {
            provider: config.ai.provider,
            baseUrl: config.ai.baseUrl,
            model: config.ai.model,
            apiKey: aiApiKey,
            systemPrompt,
            userPrompt,
            maxTokens: config.ai.maxTokens,
            customHeaders: config.ai.customHeaders,
            signal: controller.signal
          },
          {
            onDelta: (delta, accumulated) => {
              this.emitSummaryStream({
                meetingId,
                templateId: template.id,
                delta,
                accumulated,
                done: false
              })
              const now = Date.now()
              if (now - lastProgressEmit >= 400) {
                lastProgressEmit = now
                const estProgress = Math.min(95, 20 + Math.floor(accumulated.length / 60))
                this.emitProgress(meetingId, jobId, 'summarizing', estProgress, '正在流式生成 AI 纪要…')
              }
            }
          }
        )
      } else {
        // 2-Stage Map-Reduce for long meetings (> 48,000 chars)
        const chunks = splitTranscriptForMapReduce(formattedTranscript, this.mapChunkCharSize)
        this.emitProgress(
          meetingId,
          jobId,
          'summarizing',
          15,
          `检测到超长会议，正在启动分段提炼（共 ${chunks.length} 段）…`,
          `Map 0 / ${chunks.length}`
        )

        const mapSystemPrompt = [
          '你是一位严谨的商务会议分析师。你正在执行超长会议纪要的第一阶段（分段提炼）。',
          '请从当前转写片段中完整、客观地提取：核心议题、客户诉求、报价/排期/数字细节、关键共识与决策、风险阻塞项、以及带负责人的行动项。',
          '务必保留所有关键事实对应的 [MM:SS] 时间戳引用，切勿遗漏或编造事实。',
          corpusPreview.aiGlossary
            ? `## 领域术语表\n${corpusPreview.aiGlossary}`
            : ''
        ]
          .filter(Boolean)
          .join('\n\n')

        let completedMaps = 0
        const partialSummaries = await runWithConcurrency(
          chunks,
          this.mapConcurrency,
          async (chunkText, idx) => {
            const partPrompt = `会议标题：${meeting.title}\n当前片段：第 ${idx + 1} / ${chunks.length} 段\n\n请提炼本段的结构化会议要点（保留所有 [MM:SS] 时间戳）：\n\n${chunkText}`
            const extracted = await this.aiClient.completeChat({
              provider: config.ai.provider,
              baseUrl: config.ai.baseUrl,
              model: config.ai.model,
              apiKey: aiApiKey,
              systemPrompt: mapSystemPrompt,
              userPrompt: partPrompt,
              maxTokens: Math.min(2048, config.ai.maxTokens),
              customHeaders: config.ai.customHeaders,
              signal: controller.signal
            })
            completedMaps++
            const pct = Math.round(15 + (completedMaps / chunks.length) * 50)
            this.emitProgress(
              meetingId,
              jobId,
              'summarizing',
              pct,
              `正在提炼超长会议分段（${completedMaps}/${chunks.length}）…`,
              `Map ${completedMaps} / ${chunks.length}`
            )
            return `### 分段提炼 ${idx + 1} / ${chunks.length}\n${extracted.trim()}`
          },
          controller.signal
        )

        this.emitProgress(meetingId, jobId, 'summarizing', 68, '正在汇总所有分段并流式生成最终纪要…')

        const combinedExtracts = partialSummaries.join('\n\n')
        const reduceUserPrompt = renderSummaryUserPrompt(template.userPromptTemplate, {
          title: meeting.title,
          appName: meeting.appName,
          startedAt: meeting.startedAt,
          duration: formatDurationReadable(meeting.durationSec),
          notes: meeting.notesMarkdown,
          transcript: combinedExtracts,
          customPrompt: options.customPrompt
        })

        let lastProgressEmit = Date.now()
        finalSummary = await this.aiClient.streamChat(
          {
            provider: config.ai.provider,
            baseUrl: config.ai.baseUrl,
            model: config.ai.model,
            apiKey: aiApiKey,
            systemPrompt,
            userPrompt: reduceUserPrompt,
            maxTokens: config.ai.maxTokens,
            customHeaders: config.ai.customHeaders,
            signal: controller.signal
          },
          {
            onDelta: (delta, accumulated) => {
              this.emitSummaryStream({
                meetingId,
                templateId: template.id,
                delta,
                accumulated,
                done: false
              })
              const now = Date.now()
              if (now - lastProgressEmit >= 400) {
                lastProgressEmit = now
                const estProgress = Math.min(96, 70 + Math.floor(accumulated.length / 80))
                this.emitProgress(meetingId, jobId, 'summarizing', estProgress, '正在流式输出最终汇总纪要…')
              }
            }
          }
        )
      }

      const trimmedSummary = finalSummary.trim()
      this.assertMeetingStillExists(meetingId)
      let savedDetail = this.meetingRepo.saveSummary(meetingId, trimmedSummary, {
        templateId: template.id,
        status: 'completed'
      })

      // Auto-generate concise meeting topic and synchronize title (`YYYY-MM-DD HH:mm 主题`) + audio filenames on disk
      if (config.ai.autoRenameTitle !== false && trimmedSummary.length > 0 && !controller.signal.aborted) {
        try {
          this.emitProgress(meetingId, jobId, 'summarizing', 97, '正在根据纪要自动更新会议主题与录音文件名…')
          const topic = await this.generateMeetingTopic(
            trimmedSummary,
            config,
            aiApiKey,
            controller.signal
          )
          if (topic && this.meetingRepo.getRecord(meetingId)) {
            const unifiedTitle = formatMeetingTitleWithDateTime(meeting.startedAt, topic)
            savedDetail = this.meetingRepo.renameMeetingWithFiles(meetingId, unifiedTitle)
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
    }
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
        maxTokens: 64,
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
    error?: string
  ): void {
    const safeProgress = Math.min(100, Math.max(0, Math.round(progress)))
    if (stage !== 'done' && stage !== 'error') {
      this.safeUpdatePipelineJob(jobId, { stage, progress: safeProgress })
    }
    const event: PipelineProgressEvent = {
      meetingId,
      stage,
      progress: safeProgress,
      message,
      detail,
      error
    }
    this.emit('progress', event)
  }

  private emitSummaryStream(chunk: SummaryStreamChunk): void {
    this.emit('summary-stream', chunk)
  }

  private emitMeetingUpdated(meeting: MeetingRecord): void {
    this.emit('meeting-updated', meeting)
  }
}
