import { randomUUID } from 'node:crypto'
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statfsSync,
  statSync,
  unlinkSync
} from 'node:fs'
import { basename, extname, join } from 'node:path'
import type {
  AudioFileInfo,
  AudioTrackType,
  CorpusEntry,
  ExportMarkdownOptions,
  ExportResult,
  MeetingDetail,
  MeetingRecord,
  MeetingStatus,
  MeetingUpdatePatch,
  RetentionCleanupResult,
  SearchResult,
  SpeakerAliasMap,
  StorageStats,
  TranscriptSegment
} from '@shared/types'
import { type MeetingDatabase, type MeetingDbRow, normalizeRow, normalizeRows } from './database'
import { atomicWriteFileSync, createMeetingDir, ensureBaseDirectories, getMeetingsRoot } from './paths'

export const SUPPORTED_IMPORT_EXTENSIONS = new Set([
  '.wav',
  '.mp3',
  '.m4a',
  '.mp4',
  '.ogg',
  '.webm',
  '.flac',
  '.aac'
])

export interface CreateMeetingInput {
  id?: string
  title: string
  appId: string
  appName: string
  status?: MeetingStatus
  startedAt?: string
  endedAt?: string
  durationSec?: number
  speakerAliases?: SpeakerAliasMap
  tags?: string[]
  slugHint?: string
}

export interface MeetingStatePatch {
  title?: string
  status?: MeetingStatus
  endedAt?: string | null
  durationSec?: number
  hasMicAudio?: boolean
  hasSystemAudio?: boolean
  summaryTemplateId?: string | null
  errorMessage?: string | null
}

export interface SaveTranscriptOptions {
  vocabularySnapshot?: CorpusEntry[]
  speakerAliases?: SpeakerAliasMap
  status?: MeetingStatus
}

export interface SaveSummaryOptions {
  templateId?: string
  status?: MeetingStatus
}

export interface ImportAudioInput {
  filePath: string
  title?: string
  appName?: string
}

export interface WavHeaderInfo {
  audioFormat: number
  channels: number
  sampleRate: number
  byteRate: number
  blockAlign: number
  bitsPerSample: number
  dataOffset: number
  dataSize: number
  durationSec: number
}

interface StoredTranscriptFile {
  version: 1
  meetingId: string
  speakerAliases: SpeakerAliasMap
  segments: TranscriptSegment[]
  updatedAt: string
}

interface StoredMetaFile {
  version: 1
  id: string
  title: string
  appId: string
  appName: string
  status: MeetingStatus
  startedAt: string
  endedAt?: string
  durationSec: number
  hasMicAudio: boolean
  hasSystemAudio: boolean
  hasTranscript: boolean
  hasSummary: boolean
  segmentCount: number
  summaryTemplateId?: string
  errorMessage?: string
  tags: string[]
  speakerAliases: SpeakerAliasMap
  createdAt: string
  updatedAt: string
}

export function formatTimestampMmSs(seconds: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0))
  const hours = Math.floor(safe / 3600)
  const mins = Math.floor((safe % 3600) / 60)
  const secs = safe % 60
  if (hours > 0) {
    return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
}

export function formatDurationReadable(seconds: number): string {
  const safe = Math.max(0, Math.round(Number.isFinite(seconds) ? seconds : 0))
  const hours = Math.floor(safe / 3600)
  const mins = Math.floor((safe % 3600) / 60)
  const secs = safe % 60
  if (hours > 0) {
    return `${hours}h ${mins}m ${secs}s`
  }
  if (mins > 0) {
    return `${mins}m ${secs}s`
  }
  return `${secs}s`
}

/**
 * Parses a RIFF/WAVE file header using only a small header read (safe for multi-hour WAVs).
 */
export function parseWavFileHeader(filePath: string): WavHeaderInfo | null {
  if (!existsSync(filePath)) {
    return null
  }
  let fd: number | null = null
  try {
    const fileStat = statSync(filePath)
    if (fileStat.size < 44) {
      return null
    }
    fd = openSync(filePath, 'r')
    const headerBuf = Buffer.alloc(Math.min(fileStat.size, 65536))
    const bytesRead = readSync(fd, headerBuf, 0, headerBuf.length, 0)
    if (bytesRead < 44) {
      return null
    }
    if (
      headerBuf.toString('ascii', 0, 4) !== 'RIFF' ||
      headerBuf.toString('ascii', 8, 12) !== 'WAVE'
    ) {
      return null
    }

    let offset = 12
    let audioFormat = 0
    let channels = 0
    let sampleRate = 0
    let byteRate = 0
    let blockAlign = 0
    let bitsPerSample = 0
    let foundFmt = false
    let dataOffset = -1
    let dataSize = 0

    while (offset + 8 <= bytesRead) {
      const chunkId = headerBuf.toString('ascii', offset, offset + 4)
      const chunkSize = headerBuf.readUInt32LE(offset + 4)
      const chunkDataStart = offset + 8

      if (chunkId === 'fmt ' && chunkDataStart + 16 <= bytesRead) {
        audioFormat = headerBuf.readUInt16LE(chunkDataStart)
        channels = headerBuf.readUInt16LE(chunkDataStart + 2)
        sampleRate = headerBuf.readUInt32LE(chunkDataStart + 4)
        byteRate = headerBuf.readUInt32LE(chunkDataStart + 8)
        blockAlign = headerBuf.readUInt16LE(chunkDataStart + 12)
        bitsPerSample = headerBuf.readUInt16LE(chunkDataStart + 14)
        foundFmt = true
      } else if (chunkId === 'data') {
        dataOffset = chunkDataStart
        const maxPossibleData = Math.max(0, fileStat.size - dataOffset)
        // Tolerate unfinalized (0 or oversized) data chunk sizes after unexpected termination
        dataSize =
          chunkSize === 0 || chunkSize > maxPossibleData ? maxPossibleData : chunkSize
        break
      }

      const paddedSize = chunkSize + (chunkSize % 2)
      if (paddedSize <= 0 && chunkSize === 0 && chunkId !== 'data') {
        break
      }
      offset = chunkDataStart + paddedSize
    }

    if (!foundFmt || dataOffset < 0 || channels <= 0 || sampleRate <= 0 || bitsPerSample <= 0) {
      return null
    }

    const effectiveByteRate = byteRate > 0 ? byteRate : sampleRate * channels * (bitsPerSample / 8)
    const durationSec = effectiveByteRate > 0 ? dataSize / effectiveByteRate : 0

    return {
      audioFormat,
      channels,
      sampleRate,
      byteRate: effectiveByteRate,
      blockAlign: blockAlign || channels * (bitsPerSample / 8),
      bitsPerSample,
      dataOffset,
      dataSize,
      durationSec
    }
  } catch {
    return null
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // Ignore close failure
      }
    }
  }
}

function estimateMp3DurationSec(filePath: string, fileSize: number): number {
  const BITRATES_V1_L3 = [
    0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0
  ]
  const BITRATES_V2_L3 = [
    0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0
  ]

  let fd: number | null = null
  try {
    fd = openSync(filePath, 'r')
    const probeSize = Math.min(fileSize, 32768)
    const buf = Buffer.alloc(probeSize)
    const n = readSync(fd, buf, 0, probeSize, 0)

    let pos = 0
    if (n >= 10 && buf.toString('ascii', 0, 3) === 'ID3') {
      const id3Size =
        ((buf[6] & 0x7f) << 21) |
        ((buf[7] & 0x7f) << 14) |
        ((buf[8] & 0x7f) << 7) |
        (buf[9] & 0x7f)
      pos = Math.min(n, 10 + id3Size)
    }

    for (let i = pos; i + 4 <= n; i++) {
      if (buf[i] === 0xff && (buf[i + 1] & 0xe0) === 0xe0) {
        const versionBits = (buf[i + 1] >> 3) & 0x03
        const layerBits = (buf[i + 1] >> 1) & 0x03
        const bitrateIndex = (buf[i + 2] >> 4) & 0x0f
        if (versionBits === 1 || layerBits !== 1 || bitrateIndex === 0 || bitrateIndex === 15) {
          continue
        }
        const kbps =
          versionBits === 3 ? BITRATES_V1_L3[bitrateIndex] : BITRATES_V2_L3[bitrateIndex]
        if (kbps > 0) {
          const audioBytes = Math.max(0, fileSize - i)
          return (audioBytes * 8) / (kbps * 1000)
        }
      }
    }
  } catch {
    // Fall back to default estimate below
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // Ignore
      }
    }
  }
  return fileSize / 16000 // ~128 kbps fallback
}

function estimateMp4M4aDurationSec(filePath: string, fileSize: number): number {
  try {
    const readSize = Math.min(fileSize, 256 * 1024)
    const fd = openSync(filePath, 'r')
    try {
      const buf = Buffer.alloc(readSize)
      const n = readSync(fd, buf, 0, readSize, 0)
      const idx = buf.indexOf(Buffer.from('mvhd', 'ascii'))
      if (idx !== -1 && idx + 28 <= n) {
        const version = buf[idx + 4]
        if (version === 0 && idx + 24 <= n) {
          const timescale = buf.readUInt32BE(idx + 16)
          const duration = buf.readUInt32BE(idx + 20)
          if (timescale > 0 && duration > 0) {
            return duration / timescale
          }
        } else if (version === 1 && idx + 36 <= n) {
          const timescale = buf.readUInt32BE(idx + 24)
          const duration = Number(buf.readBigUInt64BE(idx + 28))
          if (timescale > 0 && duration > 0) {
            return duration / timescale
          }
        }
      }
    } finally {
      closeSync(fd)
    }
  } catch {
    // Fall through
  }
  return fileSize / 16000
}

export function inspectAudioFile(filePath: string, track: AudioTrackType): AudioFileInfo | null {
  if (!existsSync(filePath)) {
    return null
  }
  try {
    const stat = statSync(filePath)
    if (!stat.isFile()) {
      return null
    }
    const ext = extname(filePath).toLowerCase()
    if (ext === '.wav') {
      const header = parseWavFileHeader(filePath)
      if (header) {
        return {
          track,
          exists: true,
          filePath,
          sizeBytes: stat.size,
          durationSec: Number(header.durationSec.toFixed(3)),
          sampleRate: header.sampleRate,
          channels: header.channels
        }
      }
    }

    let durationSec = 0
    if (ext === '.mp3') {
      durationSec = estimateMp3DurationSec(filePath, stat.size)
    } else if (ext === '.m4a' || ext === '.mp4') {
      durationSec = estimateMp4M4aDurationSec(filePath, stat.size)
    } else if (ext === '.flac') {
      durationSec = stat.size / 64000
    } else {
      durationSec = stat.size / 14000
    }

    return {
      track,
      exists: true,
      filePath,
      sizeBytes: stat.size,
      durationSec: Number(Math.max(0, durationSec).toFixed(3)),
      sampleRate: 16000,
      channels: 1
    }
  } catch {
    return null
  }
}

/**
 * Computes a normalized `0..1` peak amplitude array for waveform UI rendering.
 * Streams PCM WAV data without loading the entire file into memory, and gracefully
 * produces a deterministic fallback waveform for compressed non-WAV formats.
 */
export function computeWavPeaks(filePath: string, buckets = 120): number[] {
  const safeBuckets = Math.min(1000, Math.max(8, Math.floor(buckets)))
  if (!existsSync(filePath)) {
    return []
  }

  const header = parseWavFileHeader(filePath)
  if (!header || header.dataSize <= 0 || header.blockAlign <= 0) {
    return computeFallbackPeaks(filePath, safeBuckets)
  }

  const totalFrames = Math.floor(header.dataSize / header.blockAlign)
  if (totalFrames <= 0) {
    return new Array<number>(safeBuckets).fill(0)
  }

  const bytesPerSample = Math.max(1, Math.floor(header.bitsPerSample / 8))
  const peaks = new Float64Array(safeBuckets)
  let fd: number | null = null

  try {
    fd = openSync(filePath, 'r')
    const framesPerRead = 16384
    const readBuf = Buffer.alloc(framesPerRead * header.blockAlign)
    let frameIndex = 0
    let filePos = header.dataOffset
    const dataEnd = header.dataOffset + header.dataSize

    while (frameIndex < totalFrames && filePos < dataEnd) {
      const remainingBytes = dataEnd - filePos
      const toRead = Math.min(readBuf.length, remainingBytes)
      const bytesRead = readSync(fd, readBuf, 0, toRead, filePos)
      if (bytesRead < header.blockAlign) {
        break
      }

      const framesRead = Math.floor(bytesRead / header.blockAlign)
      for (let f = 0; f < framesRead; f++) {
        const bucketIdx = Math.min(
          safeBuckets - 1,
          Math.floor(((frameIndex + f) * safeBuckets) / totalFrames)
        )
        const frameByteOffset = f * header.blockAlign
        let frameAbsMax = 0

        for (let ch = 0; ch < header.channels; ch++) {
          const sampleOffset = frameByteOffset + ch * bytesPerSample
          let amp = 0
          if (header.audioFormat === 3 && header.bitsPerSample === 32) {
            amp = Math.abs(readBuf.readFloatLE(sampleOffset))
          } else if (header.bitsPerSample === 16) {
            amp = Math.abs(readBuf.readInt16LE(sampleOffset)) / 32768
          } else if (header.bitsPerSample === 8) {
            amp = Math.abs(readBuf.readUInt8(sampleOffset) - 128) / 128
          } else if (header.bitsPerSample === 24) {
            const b0 = readBuf[sampleOffset]
            const b1 = readBuf[sampleOffset + 1]
            const b2 = readBuf[sampleOffset + 2]
            let val = b0 | (b1 << 8) | (b2 << 16)
            if (val & 0x800000) val |= ~0xffffff
            amp = Math.abs(val) / 8388608
          } else if (header.bitsPerSample === 32) {
            amp = Math.abs(readBuf.readInt32LE(sampleOffset)) / 2147483648
          }
          if (amp > frameAbsMax) {
            frameAbsMax = amp
          }
        }

        if (frameAbsMax > peaks[bucketIdx]) {
          peaks[bucketIdx] = Math.min(1, frameAbsMax)
        }
      }

      frameIndex += framesRead
      filePos += framesRead * header.blockAlign
    }
  } catch {
    return computeFallbackPeaks(filePath, safeBuckets)
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // Ignore
      }
    }
  }

  let globalMax = 0
  for (let i = 0; i < safeBuckets; i++) {
    if (peaks[i] > globalMax) globalMax = peaks[i]
  }

  // Normalize gently when quiet, without amplifying pure near-zero digital silence
  const scale = globalMax > 0.02 ? 1 / globalMax : 1
  const normalized: number[] = new Array(safeBuckets)
  for (let i = 0; i < safeBuckets; i++) {
    const val = Math.min(1, Math.max(0, peaks[i] * scale))
    normalized[i] = Number(val.toFixed(4))
  }
  return normalized
}

function computeFallbackPeaks(filePath: string, buckets: number): number[] {
  let fd: number | null = null
  try {
    const stat = statSync(filePath)
    if (stat.size <= 0) {
      return new Array<number>(buckets).fill(0)
    }
    fd = openSync(filePath, 'r')
    const sampleBuf = Buffer.alloc(256)
    const raw: number[] = []
    let maxVal = 0

    for (let i = 0; i < buckets; i++) {
      const offset = Math.floor((i * stat.size) / buckets)
      const bytesRead = readSync(fd, sampleBuf, 0, Math.min(256, stat.size - offset), offset)
      if (bytesRead <= 0) {
        raw.push(0.15)
        continue
      }
      let sumDev = 0
      for (let j = 0; j < bytesRead; j++) {
        sumDev += Math.abs(sampleBuf[j] - 128)
      }
      const avg = sumDev / (bytesRead * 128)
      raw.push(avg)
      if (avg > maxVal) maxVal = avg
    }

    return raw.map((v) => {
      const scaled = maxVal > 0 ? 0.14 + (v / maxVal) * 0.72 : 0.2
      return Number(Math.min(1, Math.max(0, scaled)).toFixed(4))
    })
  } catch {
    return new Array<number>(buckets).fill(0.2)
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // Ignore
      }
    }
  }
}

function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function resolveSpeakerLabel(
  segment: TranscriptSegment,
  speakerAliases: SpeakerAliasMap
): string {
  const byTrack = speakerAliases[segment.track]?.trim()
  if (byTrack) return byTrack
  const bySpeaker = speakerAliases[segment.speaker]?.trim()
  if (bySpeaker) return bySpeaker
  if (segment.speaker?.trim()) return segment.speaker.trim()
  return segment.track === 'mic' ? '我' : '对方'
}

export function renderTranscriptMarkdown(
  segments: TranscriptSegment[],
  speakerAliases: SpeakerAliasMap
): string {
  if (segments.length === 0) {
    return ''
  }
  const lines: string[] = []
  for (const seg of segments) {
    const ts = formatTimestampMmSs(seg.startSec)
    const speaker = resolveSpeakerLabel(seg, speakerAliases)
    lines.push(`[${ts}] **${speaker}**: ${seg.text.trim()}`)
  }
  return `${lines.join('\n\n')}\n`
}

export function renderTranscriptPlainText(
  segments: TranscriptSegment[],
  speakerAliases: SpeakerAliasMap
): string {
  return segments
    .map((seg) => `${resolveSpeakerLabel(seg, speakerAliases)}: ${seg.text.trim()}`)
    .join('\n')
}

function findImportedAudioInDir(dirPath: string): string | null {
  if (!existsSync(dirPath)) {
    return null
  }
  try {
    const entries = readdirSync(dirPath)
    for (const name of entries) {
      if (name.startsWith('imported.')) {
        const ext = extname(name).toLowerCase()
        if (SUPPORTED_IMPORT_EXTENSIONS.has(ext)) {
          return join(dirPath, name)
        }
      }
    }
  } catch {
    // Ignore read error
  }
  return null
}

function rowToMeetingRecord(row: MeetingDbRow): MeetingRecord {
  const tags = parseJsonSafe<string[]>(row.tags_json, [])
  return {
    id: row.id,
    title: row.title,
    appId: row.app_id,
    appName: row.app_name,
    status: row.status,
    startedAt: row.started_at,
    endedAt: row.ended_at ?? undefined,
    durationSec: row.duration_sec,
    dirPath: row.dir_path,
    hasMicAudio: row.has_mic_audio === 1,
    hasSystemAudio: row.has_system_audio === 1,
    hasTranscript: row.has_transcript === 1,
    hasSummary: row.has_summary === 1,
    segmentCount: row.segment_count,
    summaryTemplateId: row.summary_template_id ?? undefined,
    errorMessage: row.error_message ?? undefined,
    tags: tags.length > 0 ? tags : undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

export class MeetingRepo {
  private readonly db: MeetingDatabase
  private readonly getDataRoot: () => string

  constructor(db: MeetingDatabase, dataRootOrGetter: string | (() => string)) {
    this.db = db
    this.getDataRoot =
      typeof dataRootOrGetter === 'function' ? dataRootOrGetter : () => dataRootOrGetter
  }

  createMeeting(input: CreateMeetingInput): MeetingRecord {
    const dataRoot = this.getDataRoot()
    ensureBaseDirectories(dataRoot)

    const id = input.id?.trim() || randomUUID()
    const now = new Date().toISOString()
    const startedAt = input.startedAt ?? now
    const status: MeetingStatus = input.status ?? 'recording'
    const slugHint = input.slugHint || input.appId || input.appName || input.title
    const dirPath = createMeetingDir(dataRoot, startedAt, slugHint, id)
    const speakerAliases: SpeakerAliasMap = { ...(input.speakerAliases ?? {}) }
    const tags = Array.isArray(input.tags)
      ? input.tags.map((t) => t.trim()).filter(Boolean)
      : []

    const row: MeetingDbRow = {
      id,
      title: input.title.trim() || '未命名会议',
      app_id: input.appId.trim() || 'manual',
      app_name: input.appName.trim() || '手动录制',
      status,
      started_at: startedAt,
      ended_at: input.endedAt ?? null,
      duration_sec: input.durationSec ?? 0,
      dir_path: dirPath,
      has_mic_audio: 0,
      has_system_audio: 0,
      has_transcript: 0,
      has_summary: 0,
      segment_count: 0,
      summary_template_id: null,
      error_message: null,
      tags_json: JSON.stringify(tags),
      speaker_aliases_json: JSON.stringify(speakerAliases),
      transcript_text: '',
      summary_text: '',
      notes_text: '',
      created_at: now,
      updated_at: now
    }

    this.db.transaction(() => {
      this.db.connection
        .prepare(
          `INSERT INTO meetings (
             id, title, app_id, app_name, status, started_at, ended_at, duration_sec, dir_path,
             has_mic_audio, has_system_audio, has_transcript, has_summary, segment_count,
             summary_template_id, error_message, tags_json, speaker_aliases_json,
             transcript_text, summary_text, notes_text, created_at, updated_at
           ) VALUES (
             ?, ?, ?, ?, ?, ?, ?, ?, ?,
             ?, ?, ?, ?, ?,
             ?, ?, ?, ?,
             ?, ?, ?, ?, ?
           )`
        )
        .run(
          row.id,
          row.title,
          row.app_id,
          row.app_name,
          row.status,
          row.started_at,
          row.ended_at,
          row.duration_sec,
          row.dir_path,
          row.has_mic_audio,
          row.has_system_audio,
          row.has_transcript,
          row.has_summary,
          row.segment_count,
          row.summary_template_id,
          row.error_message,
          row.tags_json,
          row.speaker_aliases_json,
          row.transcript_text,
          row.summary_text,
          row.notes_text,
          row.created_at,
          row.updated_at
        )

      this.db.upsertMeetingFts({
        meetingId: row.id,
        title: row.title,
        appName: row.app_name,
        transcriptText: '',
        summaryText: '',
        notesText: ''
      })
    })

    this.writeMetaFile(row)
    return rowToMeetingRecord(row)
  }

  list(options?: { limit?: number; offset?: number }): MeetingRecord[] {
    const limit = Math.min(500, Math.max(1, Math.floor(options?.limit ?? 100)))
    const offset = Math.max(0, Math.floor(options?.offset ?? 0))

    const rawRows = this.db.connection
      .prepare(
        `SELECT * FROM meetings
         ORDER BY started_at DESC, created_at DESC
         LIMIT ? OFFSET ?`
      )
      .all(limit, offset)

    return normalizeRows<MeetingDbRow>(rawRows).map(rowToMeetingRecord)
  }

  getRecord(meetingId: string): MeetingRecord | null {
    const row = this.getRow(meetingId)
    return row ? rowToMeetingRecord(row) : null
  }

  get(meetingId: string): MeetingDetail | null {
    const row = this.getRow(meetingId)
    if (!row) {
      return null
    }
    return this.hydrateDetail(row)
  }

  search(query: string, limit = 30): SearchResult[] {
    const hits = this.db.search(query, limit)
    const tokens = query
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map((t) => t.toLowerCase())

    return hits.map((hit) => {
      if (hit.matchSource !== 'transcript' || tokens.length === 0) {
        return hit
      }
      const row = this.getRow(hit.meetingId)
      if (!row) return hit
      const segments = this.readTranscriptSegments(row.dir_path)
      const matchedSeg = segments.find((seg) => {
        const lower = seg.text.toLowerCase()
        return tokens.some((tok) => lower.includes(tok))
      })
      if (!matchedSeg) return hit
      return {
        ...hit,
        segmentId: matchedSeg.id,
        startSec: matchedSeg.startSec
      }
    })
  }

  update(meetingId: string, patch: MeetingUpdatePatch): MeetingDetail {
    const existing = this.getRow(meetingId)
    if (!existing) {
      throw new Error(`Meeting not found: ${meetingId}`)
    }

    mkdirSync(existing.dir_path, { recursive: true })
    const now = new Date().toISOString()

    const title = patch.title !== undefined ? patch.title.trim() || existing.title : existing.title
    const tags =
      patch.tags !== undefined
        ? patch.tags.map((t) => t.trim()).filter(Boolean)
        : parseJsonSafe<string[]>(existing.tags_json, [])
    const speakerAliases =
      patch.speakerAliases !== undefined
        ? { ...patch.speakerAliases }
        : parseJsonSafe<SpeakerAliasMap>(existing.speaker_aliases_json, {})

    let notesText = existing.notes_text
    if (patch.notesMarkdown !== undefined) {
      notesText = patch.notesMarkdown
      atomicWriteFileSync(join(existing.dir_path, 'notes.md'), notesText)
    }

    let summaryText = existing.summary_text
    let hasSummary = existing.has_summary
    if (patch.summaryMarkdown !== undefined) {
      summaryText = patch.summaryMarkdown
      hasSummary = summaryText.trim().length > 0 ? 1 : 0
      atomicWriteFileSync(join(existing.dir_path, 'summary.md'), summaryText)
    }

    let transcriptText = existing.transcript_text
    let hasTranscript = existing.has_transcript
    let segmentCount = existing.segment_count

    if (patch.segments !== undefined) {
      const segments = patch.segments
      segmentCount = segments.length
      hasTranscript = segments.length > 0 ? 1 : 0
      transcriptText = renderTranscriptPlainText(segments, speakerAliases)
      this.writeTranscriptFiles(existing.dir_path, existing.id, segments, speakerAliases, now)
    } else if (patch.speakerAliases !== undefined && existing.has_transcript === 1) {
      const segments = this.readTranscriptSegments(existing.dir_path)
      transcriptText = renderTranscriptPlainText(segments, speakerAliases)
      this.writeTranscriptFiles(existing.dir_path, existing.id, segments, speakerAliases, now)
    }

    const updatedRow: MeetingDbRow = {
      ...existing,
      title,
      tags_json: JSON.stringify(tags),
      speaker_aliases_json: JSON.stringify(speakerAliases),
      notes_text: notesText,
      summary_text: summaryText,
      has_summary: hasSummary,
      transcript_text: transcriptText,
      has_transcript: hasTranscript,
      segment_count: segmentCount,
      updated_at: now
    }

    this.persistRowAndFts(updatedRow)
    this.writeMetaFile(updatedRow)
    return this.hydrateDetail(updatedRow)
  }

  updateState(meetingId: string, patch: MeetingStatePatch): MeetingRecord {
    const existing = this.getRow(meetingId)
    if (!existing) {
      throw new Error(`Meeting not found: ${meetingId}`)
    }

    const now = new Date().toISOString()
    const updatedRow: MeetingDbRow = {
      ...existing,
      title: patch.title !== undefined ? patch.title.trim() || existing.title : existing.title,
      status: patch.status ?? existing.status,
      ended_at: patch.endedAt !== undefined ? patch.endedAt : existing.ended_at,
      duration_sec:
        patch.durationSec !== undefined
          ? Math.max(0, Number(patch.durationSec.toFixed(3)))
          : existing.duration_sec,
      has_mic_audio:
        patch.hasMicAudio !== undefined ? (patch.hasMicAudio ? 1 : 0) : existing.has_mic_audio,
      has_system_audio:
        patch.hasSystemAudio !== undefined
          ? patch.hasSystemAudio
            ? 1
            : 0
          : existing.has_system_audio,
      summary_template_id:
        patch.summaryTemplateId !== undefined
          ? patch.summaryTemplateId
          : existing.summary_template_id,
      error_message: patch.errorMessage !== undefined ? patch.errorMessage : existing.error_message,
      updated_at: now
    }

    this.persistRowAndFts(updatedRow)
    this.writeMetaFile(updatedRow)
    return rowToMeetingRecord(updatedRow)
  }

  refreshAudioMetadata(meetingId: string): MeetingRecord {
    const existing = this.getRow(meetingId)
    if (!existing) {
      throw new Error(`Meeting not found: ${meetingId}`)
    }
    const audioFiles = this.inspectMeetingAudioFiles(existing.dir_path)
    const maxDuration = Math.max(
      existing.duration_sec,
      audioFiles.mic?.durationSec ?? 0,
      audioFiles.system?.durationSec ?? 0
    )
    return this.updateState(meetingId, {
      hasMicAudio: Boolean(audioFiles.mic?.exists),
      hasSystemAudio: Boolean(audioFiles.system?.exists),
      durationSec: maxDuration
    })
  }

  saveVocabularySnapshot(meetingId: string, entries: CorpusEntry[]): void {
    const existing = this.getRow(meetingId)
    if (!existing) {
      throw new Error(`Meeting not found: ${meetingId}`)
    }
    mkdirSync(existing.dir_path, { recursive: true })
    atomicWriteFileSync(
      join(existing.dir_path, 'vocabulary-snapshot.json'),
      `${JSON.stringify(entries, null, 2)}\n`
    )
  }

  saveTranscript(
    meetingId: string,
    segments: TranscriptSegment[],
    options?: SaveTranscriptOptions
  ): MeetingDetail {
    const existing = this.getRow(meetingId)
    if (!existing) {
      throw new Error(`Meeting not found: ${meetingId}`)
    }

    mkdirSync(existing.dir_path, { recursive: true })
    const now = new Date().toISOString()
    const speakerAliases = options?.speakerAliases
      ? { ...options.speakerAliases }
      : parseJsonSafe<SpeakerAliasMap>(existing.speaker_aliases_json, {})

    this.writeTranscriptFiles(existing.dir_path, existing.id, segments, speakerAliases, now)

    if (options?.vocabularySnapshot !== undefined) {
      atomicWriteFileSync(
        join(existing.dir_path, 'vocabulary-snapshot.json'),
        `${JSON.stringify(options.vocabularySnapshot, null, 2)}\n`
      )
    }

    const transcriptText = renderTranscriptPlainText(segments, speakerAliases)
    const maxSegEnd = segments.reduce((max, seg) => Math.max(max, seg.endSec), 0)
    const updatedRow: MeetingDbRow = {
      ...existing,
      status: options?.status ?? 'transcribed',
      duration_sec: Math.max(existing.duration_sec, Number(maxSegEnd.toFixed(3))),
      has_transcript: segments.length > 0 ? 1 : 0,
      segment_count: segments.length,
      speaker_aliases_json: JSON.stringify(speakerAliases),
      transcript_text: transcriptText,
      error_message: null,
      updated_at: now
    }

    this.persistRowAndFts(updatedRow)
    this.writeMetaFile(updatedRow)
    return this.hydrateDetail(updatedRow)
  }

  saveSummary(
    meetingId: string,
    summaryMarkdown: string,
    options?: SaveSummaryOptions
  ): MeetingDetail {
    const existing = this.getRow(meetingId)
    if (!existing) {
      throw new Error(`Meeting not found: ${meetingId}`)
    }

    mkdirSync(existing.dir_path, { recursive: true })
    const now = new Date().toISOString()
    atomicWriteFileSync(join(existing.dir_path, 'summary.md'), summaryMarkdown)

    const updatedRow: MeetingDbRow = {
      ...existing,
      status: options?.status ?? 'completed',
      has_summary: summaryMarkdown.trim().length > 0 ? 1 : 0,
      summary_template_id: options?.templateId ?? existing.summary_template_id,
      summary_text: summaryMarkdown,
      error_message: null,
      updated_at: now
    }

    this.persistRowAndFts(updatedRow)
    this.writeMetaFile(updatedRow)
    return this.hydrateDetail(updatedRow)
  }

  delete(meetingId: string): void {
    const existing = this.getRow(meetingId)
    if (!existing) {
      return
    }

    this.db.transaction(() => {
      this.db.deleteMeetingFts(meetingId)
      this.db.connection.prepare('DELETE FROM meetings WHERE id = ?').run(meetingId)
    })

    if (existing.dir_path && existsSync(existing.dir_path)) {
      rmSync(existing.dir_path, { recursive: true, force: true })
    }
  }

  deleteAudio(meetingId: string): MeetingDetail {
    const existing = this.getRow(meetingId)
    if (!existing) {
      throw new Error(`Meeting not found: ${meetingId}`)
    }

    const candidates = [join(existing.dir_path, 'mic.wav'), join(existing.dir_path, 'system.wav')]
    const imported = findImportedAudioInDir(existing.dir_path)
    if (imported) {
      candidates.push(imported)
    }

    for (const filePath of candidates) {
      if (existsSync(filePath)) {
        try {
          unlinkSync(filePath)
        } catch {
          // Ignore already removed
        }
      }
    }

    const now = new Date().toISOString()
    const updatedRow: MeetingDbRow = {
      ...existing,
      has_mic_audio: 0,
      has_system_audio: 0,
      updated_at: now
    }

    this.persistRowAndFts(updatedRow)
    this.writeMetaFile(updatedRow)
    return this.hydrateDetail(updatedRow)
  }

  importAudio(input: ImportAudioInput): MeetingRecord {
    const sourcePath = input.filePath.trim()
    if (!sourcePath || !existsSync(sourcePath)) {
      throw new Error(`Audio file does not exist: ${sourcePath}`)
    }

    const ext = extname(sourcePath).toLowerCase()
    if (!SUPPORTED_IMPORT_EXTENSIONS.has(ext)) {
      throw new Error(
        `Unsupported audio format "${ext}". Supported formats: ${Array.from(SUPPORTED_IMPORT_EXTENSIONS).join(', ')}`
      )
    }

    const baseName = basename(sourcePath, ext)
    const now = new Date().toISOString()
    const meeting = this.createMeeting({
      title: input.title?.trim() || baseName || '导入音频会议',
      appId: 'import',
      appName: input.appName?.trim() || '本地音频导入',
      status: 'recorded',
      startedAt: now,
      endedAt: now,
      slugHint: baseName || 'import'
    })

    const targetPath = join(meeting.dirPath, `imported${ext}`)
    copyFileSync(sourcePath, targetPath)

    const info = inspectAudioFile(targetPath, 'system')
    return this.updateState(meeting.id, {
      status: 'recorded',
      hasMicAudio: false,
      hasSystemAudio: true,
      durationSec: info?.durationSec ?? 0,
      endedAt: now
    })
  }

  getAudioFilePath(meetingId: string, track: AudioTrackType): string | null {
    const row = this.getRow(meetingId)
    if (!row || !existsSync(row.dir_path)) {
      return null
    }
    if (track === 'mic') {
      const micPath = join(row.dir_path, 'mic.wav')
      return existsSync(micPath) ? micPath : null
    }
    const sysPath = join(row.dir_path, 'system.wav')
    if (existsSync(sysPath)) {
      return sysPath
    }
    return findImportedAudioInDir(row.dir_path)
  }

  getAudioPeaks(meetingId: string, track: AudioTrackType, buckets = 120): number[] {
    const filePath = this.getAudioFilePath(meetingId, track)
    if (!filePath) {
      return []
    }
    return computeWavPeaks(filePath, buckets)
  }

  buildExportMarkdown(options: ExportMarkdownOptions): string {
    const detail = this.get(options.meetingId)
    if (!detail) {
      throw new Error(`Meeting not found: ${options.meetingId}`)
    }

    const includeSummary = options.includeSummary !== false
    const includeNotes = options.includeNotes !== false
    const includeTranscript = options.includeTranscript !== false

    const parts: string[] = []
    parts.push(`# ${detail.title}`)
    parts.push(
      [
        `- **来源应用 / Source**: ${detail.appName}`,
        `- **开始时间 / Started At**: ${detail.startedAt}`,
        `- **总时长 / Duration**: ${formatDurationReadable(detail.durationSec)}`,
        ...(detail.tags && detail.tags.length > 0
          ? [`- **标签 / Tags**: ${detail.tags.join(', ')}`]
          : [])
      ].join('\n')
    )

    if (includeSummary && detail.summaryMarkdown.trim()) {
      parts.push(`## AI 会议纪要\n\n${detail.summaryMarkdown.trim()}`)
    }

    if (includeNotes && detail.notesMarkdown.trim()) {
      parts.push(`## 手写备注\n\n${detail.notesMarkdown.trim()}`)
    }

    if (includeTranscript && detail.segments.length > 0) {
      const transcriptMd = renderTranscriptMarkdown(detail.segments, detail.speakerAliases).trim()
      parts.push(`## 对话转写记录\n\n${transcriptMd}`)
    }

    return `${parts.join('\n\n---\n\n')}\n`
  }

  exportMarkdown(options: ExportMarkdownOptions & { outputPath: string }): ExportResult {
    try {
      const markdown = this.buildExportMarkdown(options)
      atomicWriteFileSync(options.outputPath, markdown)
      return {
        ok: true,
        filePath: options.outputPath
      }
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      }
    }
  }

  getStorageStats(): StorageStats {
    const storageRoot = this.getDataRoot()
    ensureBaseDirectories(storageRoot)

    const countRow = normalizeRow<{ cnt: number }>(
      this.db.connection.prepare('SELECT COUNT(*) AS cnt FROM meetings').get()
    )

    const totalAudioBytes = this.sumAudioBytesUnder(getMeetingsRoot(storageRoot))
    const totalDbBytes = this.db.getDbFileSize()

    let freeDiskBytes = 0
    try {
      const fsStat = statfsSync(storageRoot)
      freeDiskBytes = Number(fsStat.bavail) * Number(fsStat.bsize)
    } catch {
      freeDiskBytes = 0
    }

    return {
      storageRoot,
      totalMeetings: Number(countRow.cnt ?? 0),
      totalAudioBytes,
      totalDbBytes,
      freeDiskBytes
    }
  }

  runAudioRetention(days: number): RetentionCleanupResult {
    const retentionDays = Math.max(1, Math.floor(days))
    const cutoffMs = Date.now() - retentionDays * 24 * 60 * 60 * 1000
    const cutoffIso = new Date(cutoffMs).toISOString()

    const rows = normalizeRows<MeetingDbRow>(
      this.db.connection
        .prepare(
          `SELECT * FROM meetings
           WHERE (has_mic_audio = 1 OR has_system_audio = 1)
             AND status NOT IN ('recording', 'transcribing', 'summarizing')
             AND COALESCE(ended_at, started_at) < ?`
        )
        .all(cutoffIso)
    )

    let cleanedMeetings = 0
    let freedBytes = 0

    for (const row of rows) {
      const audioFiles = this.inspectMeetingAudioFiles(row.dir_path)
      let meetingBytes = 0
      if (audioFiles.mic?.exists) meetingBytes += audioFiles.mic.sizeBytes
      if (audioFiles.system?.exists) meetingBytes += audioFiles.system.sizeBytes

      this.deleteAudio(row.id)
      if (meetingBytes > 0) {
        cleanedMeetings++
        freedBytes += meetingBytes
      }
    }

    return {
      cleanedMeetings,
      freedBytes
    }
  }

  private getRow(meetingId: string): MeetingDbRow | null {
    const raw = this.db.connection.prepare('SELECT * FROM meetings WHERE id = ?').get(meetingId)
    if (!raw) {
      return null
    }
    return normalizeRow<MeetingDbRow>(raw)
  }

  private persistRowAndFts(row: MeetingDbRow): void {
    this.db.transaction(() => {
      this.db.connection
        .prepare(
          `UPDATE meetings SET
             title = ?,
             status = ?,
             ended_at = ?,
             duration_sec = ?,
             has_mic_audio = ?,
             has_system_audio = ?,
             has_transcript = ?,
             has_summary = ?,
             segment_count = ?,
             summary_template_id = ?,
             error_message = ?,
             tags_json = ?,
             speaker_aliases_json = ?,
             transcript_text = ?,
             summary_text = ?,
             notes_text = ?,
             updated_at = ?
           WHERE id = ?`
        )
        .run(
          row.title,
          row.status,
          row.ended_at,
          row.duration_sec,
          row.has_mic_audio,
          row.has_system_audio,
          row.has_transcript,
          row.has_summary,
          row.segment_count,
          row.summary_template_id,
          row.error_message,
          row.tags_json,
          row.speaker_aliases_json,
          row.transcript_text,
          row.summary_text,
          row.notes_text,
          row.updated_at,
          row.id
        )

      this.db.upsertMeetingFts({
        meetingId: row.id,
        title: row.title,
        appName: row.app_name,
        transcriptText: row.transcript_text,
        summaryText: row.summary_text,
        notesText: row.notes_text
      })
    })
  }

  private writeMetaFile(row: MeetingDbRow): void {
    const meta: StoredMetaFile = {
      version: 1,
      id: row.id,
      title: row.title,
      appId: row.app_id,
      appName: row.app_name,
      status: row.status,
      startedAt: row.started_at,
      endedAt: row.ended_at ?? undefined,
      durationSec: row.duration_sec,
      hasMicAudio: row.has_mic_audio === 1,
      hasSystemAudio: row.has_system_audio === 1,
      hasTranscript: row.has_transcript === 1,
      hasSummary: row.has_summary === 1,
      segmentCount: row.segment_count,
      summaryTemplateId: row.summary_template_id ?? undefined,
      errorMessage: row.error_message ?? undefined,
      tags: parseJsonSafe<string[]>(row.tags_json, []),
      speakerAliases: parseJsonSafe<SpeakerAliasMap>(row.speaker_aliases_json, {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }
    atomicWriteFileSync(join(row.dir_path, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`)
  }

  private writeTranscriptFiles(
    dirPath: string,
    meetingId: string,
    segments: TranscriptSegment[],
    speakerAliases: SpeakerAliasMap,
    updatedAt: string
  ): void {
    const payload: StoredTranscriptFile = {
      version: 1,
      meetingId,
      speakerAliases,
      segments,
      updatedAt
    }
    atomicWriteFileSync(join(dirPath, 'transcript.json'), `${JSON.stringify(payload, null, 2)}\n`)
    atomicWriteFileSync(
      join(dirPath, 'transcript.md'),
      renderTranscriptMarkdown(segments, speakerAliases)
    )
  }

  private readTranscriptSegments(dirPath: string): TranscriptSegment[] {
    const filePath = join(dirPath, 'transcript.json')
    if (!existsSync(filePath)) {
      return []
    }
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as
        | Partial<StoredTranscriptFile>
        | TranscriptSegment[]
      if (Array.isArray(parsed)) {
        return parsed
      }
      if (parsed && Array.isArray(parsed.segments)) {
        return parsed.segments
      }
    } catch {
      // Ignore corrupt transcript file
    }
    return []
  }

  private readOptionalTextFile(filePath: string, fallback: string): string {
    if (!existsSync(filePath)) {
      return fallback
    }
    try {
      return readFileSync(filePath, 'utf8')
    } catch {
      return fallback
    }
  }

  private readVocabularySnapshot(dirPath: string): CorpusEntry[] | undefined {
    const filePath = join(dirPath, 'vocabulary-snapshot.json')
    if (!existsSync(filePath)) {
      return undefined
    }
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
      return Array.isArray(parsed) ? (parsed as CorpusEntry[]) : undefined
    } catch {
      return undefined
    }
  }

  private inspectMeetingAudioFiles(dirPath: string): {
    mic: AudioFileInfo | null
    system: AudioFileInfo | null
  } {
    if (!existsSync(dirPath)) {
      return { mic: null, system: null }
    }
    const micPath = join(dirPath, 'mic.wav')
    const mic = inspectAudioFile(micPath, 'mic')

    const sysPath = join(dirPath, 'system.wav')
    let system = inspectAudioFile(sysPath, 'system')
    if (!system) {
      const imported = findImportedAudioInDir(dirPath)
      if (imported) {
        system = inspectAudioFile(imported, 'system')
      }
    }

    return { mic, system }
  }

  private hydrateDetail(row: MeetingDbRow): MeetingDetail {
    const record = rowToMeetingRecord(row)
    const audioFiles = this.inspectMeetingAudioFiles(row.dir_path)
    const segments = this.readTranscriptSegments(row.dir_path)
    const summaryMarkdown = this.readOptionalTextFile(
      join(row.dir_path, 'summary.md'),
      row.summary_text
    )
    const notesMarkdown = this.readOptionalTextFile(
      join(row.dir_path, 'notes.md'),
      row.notes_text
    )
    const vocabularySnapshot = this.readVocabularySnapshot(row.dir_path)
    const speakerAliases = parseJsonSafe<SpeakerAliasMap>(row.speaker_aliases_json, {})

    return {
      ...record,
      hasMicAudio: Boolean(audioFiles.mic?.exists),
      hasSystemAudio: Boolean(audioFiles.system?.exists),
      segments,
      speakerAliases,
      summaryMarkdown,
      notesMarkdown,
      audioFiles,
      vocabularySnapshot
    }
  }

  private sumAudioBytesUnder(rootDir: string): number {
    if (!existsSync(rootDir)) {
      return 0
    }
    let total = 0
    const stack: string[] = [rootDir]
    while (stack.length > 0) {
      const current = stack.pop()!
      let entries
      try {
        entries = readdirSync(current, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        const fullPath = join(current, entry.name)
        if (entry.isDirectory()) {
          stack.push(fullPath)
        } else if (entry.isFile()) {
          const ext = extname(entry.name).toLowerCase()
          if (SUPPORTED_IMPORT_EXTENSIONS.has(ext)) {
            try {
              total += statSync(fullPath).size
            } catch {
              // Ignore disappearing file
            }
          }
        }
      }
    }
    return total
  }
}
