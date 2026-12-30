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
  renameSync,
  rmdirSync,
  rmSync,
  statfsSync,
  statSync,
  unlinkSync
} from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { formatMarkdownForExport } from '@shared/markdown'
import { normalizeAndSortTags } from '@shared/tags'
import {
  buildStorageFileTitle,
  getDisplayMeetingTitle,
  stripTitlePrefixes
} from '@shared/title'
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
import {
  atomicWriteFileSync,
  buildAudioFileName,
  buildMeetingDirPath,
  createMeetingDir,
  ensureBaseDirectories,
  formatDateTimePrefix,
  getMeetingsRoot,
  resolveUniqueDirPath
} from './paths'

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
  audioFileNames?: {
    mic?: string
    system?: string
    systemIsImported?: boolean
  }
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
  const SAMPLE_RATES: Record<number, readonly number[]> = {
    3: [44100, 48000, 32000], // MPEG 1
    2: [22050, 24000, 16000], // MPEG 2
    0: [11025, 12000, 8000] // MPEG 2.5
  }

  let fd: number | null = null
  try {
    fd = openSync(filePath, 'r')
    let baseOffset = 0
    let probeSize = Math.min(fileSize, 32768)
    let buf = Buffer.alloc(probeSize)
    let n = readSync(fd, buf, 0, probeSize, 0)

    let pos = 0
    if (n >= 10 && buf.toString('ascii', 0, 3) === 'ID3') {
      const id3Size =
        ((buf[6] & 0x7f) << 21) |
        ((buf[7] & 0x7f) << 14) |
        ((buf[8] & 0x7f) << 7) |
        (buf[9] & 0x7f)
      const hasFooter = (buf[5] & 0x10) !== 0
      const id3End = 10 + id3Size + (hasFooter ? 10 : 0)
      if (id3End < n) {
        pos = id3End
      } else if (id3End < fileSize) {
        baseOffset = id3End
        probeSize = Math.min(fileSize - baseOffset, 32768)
        buf = Buffer.alloc(probeSize)
        n = readSync(fd, buf, 0, probeSize, baseOffset)
        pos = 0
      } else {
        pos = n
      }
    }

    for (let i = pos; i + 4 <= n; i++) {
      if (buf[i] === 0xff && (buf[i + 1] & 0xe0) === 0xe0) {
        const versionBits = (buf[i + 1] >> 3) & 0x03
        const layerBits = (buf[i + 1] >> 1) & 0x03
        const bitrateIndex = (buf[i + 2] >> 4) & 0x0f
        const sampleRateIndex = (buf[i + 2] >> 2) & 0x03
        if (
          versionBits === 1 ||
          layerBits !== 1 ||
          bitrateIndex === 0 ||
          bitrateIndex === 15 ||
          sampleRateIndex === 3
        ) {
          continue
        }

        const sampleRate = SAMPLE_RATES[versionBits]?.[sampleRateIndex] ?? 0
        if (sampleRate > 0) {
          const samplesPerFrame = versionBits === 3 ? 1152 : 576
          const channelMode = (buf[i + 3] >> 6) & 0x03
          const isMono = channelMode === 3
          const sideInfoSize = versionBits === 3 ? (isMono ? 17 : 32) : isMono ? 9 : 17
          const hasCrc = (buf[i + 1] & 0x01) === 0

          // 1. Parse Xing / Info VBR header located right after side-info in first MPEG frame
          const xingOffsets = hasCrc
            ? [i + 4 + 2 + sideInfoSize, i + 4 + sideInfoSize]
            : [i + 4 + sideInfoSize]
          for (const xingOff of xingOffsets) {
            if (xingOff + 12 <= n) {
              const tag = buf.toString('ascii', xingOff, xingOff + 4)
              if (tag === 'Xing' || tag === 'Info') {
                const flags = buf.readUInt32BE(xingOff + 4)
                if ((flags & 0x01) !== 0) {
                  const totalFrames = buf.readUInt32BE(xingOff + 8)
                  if (totalFrames > 0) {
                    return (totalFrames * samplesPerFrame) / sampleRate
                  }
                }
              }
            }
          }

          // 2. Parse Fraunhofer VBRI header (always at fixed offset 36 from start of first frame)
          const vbriOff = i + 36
          if (vbriOff + 18 <= n && buf.toString('ascii', vbriOff, vbriOff + 4) === 'VBRI') {
            const totalFrames = buf.readUInt32BE(vbriOff + 14)
            if (totalFrames > 0) {
              return (totalFrames * samplesPerFrame) / sampleRate
            }
          }
        }

        // 3. Fallback to CBR bitrate estimate when no VBR frame count header exists
        const kbps =
          versionBits === 3 ? BITRATES_V1_L3[bitrateIndex] : BITRATES_V2_L3[bitrateIndex]
        if (kbps > 0) {
          const audioBytes = Math.max(0, fileSize - (baseOffset + i))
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

function isGenericTrackSpeakerLabel(label: string): boolean {
  return label === '我' || label === '对方' || label === 'Me' || label === 'Remote'
}

function resolveSpeakerLabel(
  segment: TranscriptSegment,
  speakerAliases: SpeakerAliasMap
): string {
  const rawSpeaker = segment.speaker?.trim()
  if (rawSpeaker) {
    const bySpeaker = speakerAliases[rawSpeaker]?.trim()
    if (bySpeaker) return bySpeaker
    if (!isGenericTrackSpeakerLabel(rawSpeaker)) {
      return rawSpeaker
    }
  }
  const byTrack = speakerAliases[segment.track]?.trim()
  if (byTrack) return byTrack
  if (rawSpeaker) return rawSpeaker
  return segment.track === 'mic' ? '我' : '对方'
}

export function renderTranscriptMarkdown(
  segments: TranscriptSegment[],
  speakerAliases: SpeakerAliasMap,
  options?: { includeTimestamps?: boolean }
): string {
  if (segments.length === 0) {
    return ''
  }
  const includeTimestamps = options?.includeTimestamps !== false
  const lines: string[] = []
  for (const seg of segments) {
    const speaker = resolveSpeakerLabel(seg, speakerAliases)
    if (includeTimestamps) {
      const ts = formatTimestampMmSs(seg.startSec)
      lines.push(`[${ts}] **${speaker}**: ${seg.text.trim()}`)
    } else {
      lines.push(`**${speaker}**: ${seg.text.trim()}`)
    }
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

interface LocatedAudioFiles {
  mic: string | null
  system: string | null
  systemIsImported: boolean
}

function isSupportedAudioFileName(fileName: string): boolean {
  return SUPPORTED_IMPORT_EXTENSIONS.has(extname(fileName).toLowerCase())
}

function readMetaAudioFileNames(dirPath: string): StoredMetaFile['audioFileNames'] | undefined {
  const metaPath = join(dirPath, 'meta.json')
  if (!existsSync(metaPath)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(metaPath, 'utf8')) as Partial<StoredMetaFile>
    return parsed?.audioFileNames
  } catch {
    return undefined
  }
}

/**
 * Discovers mic & system/imported audio files inside a meeting folder, seamlessly supporting:
 * - New date+topic naming: `<title>_mic.wav`, `<title>_system.wav`, `<title>.<ext>`
 * - Legacy v0.1.0 naming: `mic.wav`, `system.wav`, `imported.<ext>`
 */
function locateAudioFilesInDir(dirPath: string): LocatedAudioFiles {
  if (!existsSync(dirPath)) {
    return { mic: null, system: null, systemIsImported: false }
  }

  let micPath: string | null = null
  let sysPath: string | null = null
  let systemIsImported = false

  const metaHints = readMetaAudioFileNames(dirPath)
  if (metaHints?.mic) {
    const candidate = join(dirPath, basename(metaHints.mic))
    if (existsSync(candidate)) micPath = candidate
  }
  if (metaHints?.system) {
    const candidate = join(dirPath, basename(metaHints.system))
    if (existsSync(candidate)) {
      sysPath = candidate
      systemIsImported = Boolean(metaHints.systemIsImported)
    }
  }

  let entries: string[] = []
  try {
    entries = readdirSync(dirPath).sort()
  } catch {
    return { mic: micPath, system: sysPath, systemIsImported }
  }

  const otherAudioFiles: string[] = []
  for (const name of entries) {
    if (!isSupportedAudioFileName(name)) continue
    const fullPath = join(dirPath, name)
    const lower = name.toLowerCase()

    if (!micPath && (lower === 'mic.wav' || /_mic\.[a-z0-9]+$/i.test(lower))) {
      micPath = fullPath
      continue
    }
    if (!sysPath && (lower === 'system.wav' || /_system\.[a-z0-9]+$/i.test(lower))) {
      sysPath = fullPath
      systemIsImported = false
      continue
    }
    if (fullPath !== micPath && fullPath !== sysPath) {
      otherAudioFiles.push(fullPath)
    }
  }

  if (!sysPath && otherAudioFiles.length > 0) {
    // Prefer legacy `imported.*` if present, otherwise pick the single imported audio file
    const legacyImported = otherAudioFiles.find((p) => basename(p).toLowerCase().startsWith('imported.'))
    sysPath = legacyImported ?? otherAudioFiles[0]
    systemIsImported = true
  }

  return { mic: micPath, system: sysPath, systemIsImported }
}

function safeRenameSync(fromPath: string, toPath: string): boolean {
  if (resolve(fromPath) === resolve(toPath)) {
    return true
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      renameSync(fromPath, toPath)
      return true
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') {
        return false
      }
    }
  }
  return false
}

function cleanupEmptyParentDirsWithin(childPath: string, stopAtRoot: string): void {
  const rootResolved = resolve(stopAtRoot)
  let current = dirname(resolve(childPath))

  for (let depth = 0; depth < 3; depth++) {
    const rel = relative(rootResolved, current)
    if (!rel || rel === '.' || rel.startsWith('..') || isAbsolute(rel)) {
      break
    }
    try {
      const items = readdirSync(current)
      if (items.length === 0) {
        rmdirSync(current)
        current = dirname(current)
      } else {
        break
      }
    } catch {
      break
    }
  }
}

function normalizeTagsList(rawTags?: readonly string[] | null): string[] {
  return normalizeAndSortTags(rawTags)
}

function areStringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function rowToMeetingRecord(row: MeetingDbRow): MeetingRecord {
  const tags = normalizeTagsList(parseJsonSafe<string[]>(row.tags_json, []))
  return {
    id: row.id,
    title: getDisplayMeetingTitle(row.title, row.app_name),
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
    const appName = input.appName.trim() || '手动录制'
    const cleanTitle = getDisplayMeetingTitle(input.title, appName)
    const slugHint = (input.slugHint ? stripTitlePrefixes(input.slugHint) : '') || cleanTitle
    const tags = normalizeTagsList(input.tags)
    const dirPath = createMeetingDir(dataRoot, startedAt, slugHint, id, tags)
    const speakerAliases: SpeakerAliasMap = { ...(input.speakerAliases ?? {}) }

    const row: MeetingDbRow = {
      id,
      title: cleanTitle,
      app_id: input.appId.trim() || 'manual',
      app_name: appName,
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
        tagsText: tags.join(' '),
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
      const normalizedHit: SearchResult = {
        ...hit,
        title: getDisplayMeetingTitle(hit.title, hit.appName)
      }
      if (normalizedHit.matchSource !== 'transcript' || tokens.length === 0) {
        return normalizedHit
      }
      const row = this.getRow(normalizedHit.meetingId)
      if (!row) return normalizedHit
      const segments = this.readTranscriptSegments(row.dir_path)
      const matchedSeg = segments.find((seg) => {
        const lower = seg.text.toLowerCase()
        return tokens.some((tok) => lower.includes(tok))
      })
      if (!matchedSeg) return normalizedHit
      return {
        ...normalizedHit,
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

    const existingCleanTitle = getDisplayMeetingTitle(existing.title, existing.app_name)
    const nextCleanTitle =
      patch.title !== undefined
        ? stripTitlePrefixes(patch.title) || existingCleanTitle
        : existingCleanTitle
    const rawExistingTags = parseJsonSafe<string[]>(existing.tags_json, [])
    const existingTags = normalizeTagsList(rawExistingTags)
    const tags = patch.tags !== undefined ? normalizeTagsList(patch.tags) : existingTags
    const titleChanged =
      (patch.title !== undefined && nextCleanTitle !== existing.title) ||
      nextCleanTitle !== existing.title
    const tagsChanged =
      (patch.tags !== undefined && !areStringArraysEqual(existingTags, tags)) ||
      !areStringArraysEqual(rawExistingTags, tags)

    let activeDirPath = existing.dir_path
    if ((titleChanged || tagsChanged) && existing.status !== 'recording') {
      activeDirPath = this.syncMeetingStoragePaths(existing, nextCleanTitle, tags)
    }

    const title = nextCleanTitle

    const speakerAliases =
      patch.speakerAliases !== undefined
        ? { ...patch.speakerAliases }
        : parseJsonSafe<SpeakerAliasMap>(existing.speaker_aliases_json, {})

    let notesText = existing.notes_text
    if (patch.notesMarkdown !== undefined) {
      notesText = patch.notesMarkdown
      atomicWriteFileSync(join(activeDirPath, 'notes.md'), notesText)
    }

    let summaryText = existing.summary_text
    let hasSummary = existing.has_summary
    if (patch.summaryMarkdown !== undefined) {
      summaryText = patch.summaryMarkdown
      hasSummary = summaryText.trim().length > 0 ? 1 : 0
      atomicWriteFileSync(join(activeDirPath, 'summary.md'), summaryText)
    }

    let transcriptText = existing.transcript_text
    let hasTranscript = existing.has_transcript
    let segmentCount = existing.segment_count

    if (patch.segments !== undefined) {
      const segments = patch.segments
      segmentCount = segments.length
      hasTranscript = segments.length > 0 ? 1 : 0
      transcriptText = renderTranscriptPlainText(segments, speakerAliases)
      this.writeTranscriptFiles(activeDirPath, existing.id, segments, speakerAliases, now)
    } else if (patch.speakerAliases !== undefined && existing.has_transcript === 1) {
      const segments = this.readTranscriptSegments(activeDirPath)
      transcriptText = renderTranscriptPlainText(segments, speakerAliases)
      this.writeTranscriptFiles(activeDirPath, existing.id, segments, speakerAliases, now)
    }

    const updatedRow: MeetingDbRow = {
      ...existing,
      title,
      dir_path: activeDirPath,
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

  /**
   * Renames a meeting's clean topic title AND synchronizes its persisted timestamped/tagged
   * audio filenames and date-organized folder on disk.
   */
  renameMeetingWithFiles(meetingId: string, nextTitle: string): MeetingDetail {
    const existing = this.getRow(meetingId)
    if (!existing) {
      throw new Error(`Meeting not found: ${meetingId}`)
    }
    const cleanTitle = stripTitlePrefixes(nextTitle)
    if (!cleanTitle) {
      return this.hydrateDetail(existing)
    }

    const existingTags = normalizeTagsList(parseJsonSafe<string[]>(existing.tags_json, []))
    const activeDirPath =
      existing.status !== 'recording'
        ? this.syncMeetingStoragePaths(existing, cleanTitle, existingTags)
        : existing.dir_path

    const now = new Date().toISOString()
    const updatedRow: MeetingDbRow = {
      ...existing,
      title: cleanTitle,
      dir_path: activeDirPath,
      tags_json: JSON.stringify(existingTags),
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
    const existingCleanTitle = getDisplayMeetingTitle(existing.title, existing.app_name)
    const nextTitle =
      patch.title !== undefined
        ? stripTitlePrefixes(patch.title) || existingCleanTitle
        : existingCleanTitle
    const nextStatus = patch.status ?? existing.status
    const existingTags = normalizeTagsList(parseJsonSafe<string[]>(existing.tags_json, []))

    // When a recording session finishes, synchronize audio filenames & folder on disk
    // so persisted files always carry `[【sorted tags】]YYYY-MM-DD HH-mm <cleanTopic>`.
    let activeDirPath = existing.dir_path
    if (existing.status === 'recording' && nextStatus !== 'recording') {
      activeDirPath = this.syncMeetingStoragePaths(existing, nextTitle, existingTags)
    }

    const updatedRow: MeetingDbRow = {
      ...existing,
      title: nextTitle,
      status: nextStatus,
      dir_path: activeDirPath,
      tags_json: JSON.stringify(existingTags),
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
      cleanupEmptyParentDirsWithin(existing.dir_path, getMeetingsRoot(this.getDataRoot()))
    }
  }

  deleteAudio(meetingId: string): MeetingDetail {
    const existing = this.getRow(meetingId)
    if (!existing) {
      throw new Error(`Meeting not found: ${meetingId}`)
    }

    const located = locateAudioFilesInDir(existing.dir_path)
    const candidates = [
      located.mic,
      located.system,
      join(existing.dir_path, 'mic.wav'),
      join(existing.dir_path, 'system.wav')
    ].filter((p): p is string => Boolean(p))

    for (const filePath of new Set(candidates)) {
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
    const appName = input.appName?.trim() || '本地音频导入'
    const rawTopic = input.title?.trim() || baseName || '导入音频会议'
    const cleanTitle = getDisplayMeetingTitle(rawTopic, appName)

    const meeting = this.createMeeting({
      title: cleanTitle,
      appId: 'import',
      appName,
      status: 'recorded',
      startedAt: now,
      endedAt: now,
      slugHint: cleanTitle
    })

    const storageBase = buildStorageFileTitle(now, meeting.title, meeting.tags)
    const targetFileName = buildAudioFileName(storageBase, 'imported', ext)
    const targetPath = join(meeting.dirPath, targetFileName)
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
    const located = locateAudioFilesInDir(row.dir_path)
    return track === 'mic' ? located.mic : located.system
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
    // Exported Markdown excludes raw transcript by default (only included if explicitly requested true)
    const includeTranscript = options.includeTranscript === true
    // Exported Markdown strips inline audio timestamps by default unless explicitly opted in
    const includeTimestamps = options.includeTimestamps === true

    const parts: string[] = []
    parts.push(`# ${detail.title}`)
    parts.push(
      [
        `- **来源应用 / Source**: ${detail.appName}`,
        `- **开始时间 / Started At**: ${formatDateTimePrefix(detail.startedAt)}`,
        `- **总时长 / Duration**: ${formatDurationReadable(detail.durationSec)}`,
        ...(detail.tags && detail.tags.length > 0
          ? [`- **标签 / Tags**: ${detail.tags.join(', ')}`]
          : [])
      ].join('\n')
    )

    const formattedSummary = formatMarkdownForExport(
      detail.summaryMarkdown,
      includeTimestamps
    ).trim()
    if (includeSummary && formattedSummary) {
      parts.push(`## AI 会议纪要\n\n${formattedSummary}`)
    }

    const formattedNotes = formatMarkdownForExport(
      detail.notesMarkdown,
      includeTimestamps
    ).trim()
    if (includeNotes && formattedNotes) {
      parts.push(`## 手写备注\n\n${formattedNotes}`)
    }

    if (includeTranscript && detail.segments.length > 0) {
      const transcriptMd = renderTranscriptMarkdown(detail.segments, detail.speakerAliases, {
        includeTimestamps
      }).trim()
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

  private syncMeetingStoragePaths(
    row: MeetingDbRow,
    nextTitle: string,
    nextTags?: readonly string[]
  ): string {
    const currentDir = row.dir_path
    if (!currentDir || !existsSync(currentDir)) {
      return currentDir
    }

    const resolvedTags =
      nextTags !== undefined
        ? normalizeTagsList(nextTags)
        : normalizeTagsList(parseJsonSafe<string[]>(row.tags_json, []))
    const safeBase = buildStorageFileTitle(row.started_at, nextTitle, resolvedTags)

    // 1. Rename persisted audio source files inside current meeting folder to match `[【标签】]日期时间 + 主题`
    const located = locateAudioFilesInDir(currentDir)
    if (located.mic && existsSync(located.mic)) {
      const targetMic = join(currentDir, buildAudioFileName(safeBase, 'mic', extname(located.mic) || '.wav'))
      if (resolve(located.mic) !== resolve(targetMic)) {
        safeRenameSync(located.mic, targetMic)
      }
    }
    if (located.system && existsSync(located.system)) {
      const ext = extname(located.system) || '.wav'
      const kind = located.systemIsImported ? 'imported' : 'system'
      const targetSys = join(currentDir, buildAudioFileName(safeBase, kind, ext))
      if (resolve(located.system) !== resolve(targetSys)) {
        safeRenameSync(located.system, targetSys)
      }
    }

    // 2. Rename / organize meeting folder under `meetings/YYYY-MM-DD/[【标签】]YYYY-MM-DD HH-mm 主题`
    const meetingsRoot = getMeetingsRoot(this.getDataRoot())
    const relToRoot = relative(resolve(meetingsRoot), resolve(currentDir))
    if (!relToRoot || relToRoot.startsWith('..') || isAbsolute(relToRoot)) {
      return currentDir
    }

    const desiredDir = buildMeetingDirPath(
      this.getDataRoot(),
      row.started_at,
      nextTitle,
      row.id,
      resolvedTags
    )
    const targetDir = resolveUniqueDirPath(desiredDir, currentDir)

    if (resolve(currentDir) !== resolve(targetDir)) {
      try {
        mkdirSync(dirname(targetDir), { recursive: true })
        if (safeRenameSync(currentDir, targetDir)) {
          cleanupEmptyParentDirsWithin(currentDir, meetingsRoot)
          return targetDir
        }
      } catch {
        // Keep currentDir safely on transient OS/Explorer locks
      }
    }

    return currentDir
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
             dir_path = ?,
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
          row.updated_at,
          row.id
        )

      this.db.upsertMeetingFts({
        meetingId: row.id,
        title: row.title,
        appName: row.app_name,
        tagsText: normalizeTagsList(parseJsonSafe<string[]>(row.tags_json, [])).join(' '),
        transcriptText: row.transcript_text,
        summaryText: row.summary_text,
        notesText: row.notes_text
      })
    })
  }

  private writeMetaFile(row: MeetingDbRow): void {
    const located = locateAudioFilesInDir(row.dir_path)
    const audioFileNames =
      located.mic || located.system
        ? {
            mic: located.mic ? basename(located.mic) : undefined,
            system: located.system ? basename(located.system) : undefined,
            systemIsImported: located.system ? located.systemIsImported : undefined
          }
        : undefined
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
      tags: normalizeTagsList(parseJsonSafe<string[]>(row.tags_json, [])),
      speakerAliases: parseJsonSafe<SpeakerAliasMap>(row.speaker_aliases_json, {}),
      audioFileNames,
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
    const located = locateAudioFilesInDir(dirPath)
    const mic = located.mic ? inspectAudioFile(located.mic, 'mic') : null
    const system = located.system ? inspectAudioFile(located.system, 'system') : null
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
