import { existsSync, readFileSync, statSync } from 'node:fs'
import { basename, extname } from 'node:path'
import { inspectAudioFile } from '../storage/meeting-repo'
import { decodeAudioFileToWavBuffer, type AudioDecodeFallback } from './audio-decoder'

export interface ParsedWavAudio {
  sampleRate: number
  channels: number
  bitsPerSample: number
  audioFormat: number
  /** Mono normalized samples in [-1, 1]. */
  samples: Float32Array
  durationSec: number
}

export interface SpeechSpan {
  startSec: number
  endSec: number
  rms: number
}

export interface VadOptions {
  frameMs?: number
  noiseFloorPercentile?: number
  thresholdMultiplier?: number
  minThreshold?: number
  minSilenceSec?: number
  minSpeechSec?: number
  paddingSec?: number
}

export interface AudioChunk {
  index: number
  buffer: Buffer
  fileName: string
  mimeType: string
  offsetSec: number
  durationSec: number
  rms: number
  /**
   * Optional original uncompressed WAV slice retained when `buffer` was WAN-compressed (e.g. MP3)
   * so HTTP 413 resplitting can slice losslessly in memory without re-decoding the whole track.
   */
  originalWavBuffer?: Buffer
}

export interface WavChunkOptions extends VadOptions {
  /** Target max chunk duration in seconds (clamped 15-300, default 85). */
  targetChunkSec?: number
  /** Hard byte limit per chunk WAV buffer (default ~20 MB). */
  maxChunkBytes?: number
  /** Filename prefix for generated WAV chunks (e.g. 'mic' or 'system'). */
  fileNamePrefix?: string
  /** Target sample rate for downsampling high-rate WAVs (default 16000). */
  maxSampleRate?: number
}

export interface PrepareAudioChunksAsyncOptions extends WavChunkOptions {
  decodeFallback?: AudioDecodeFallback
  signal?: AbortSignal
  ffmpegPath?: string
}

export const DEFAULT_TARGET_CHUNK_SEC = 85
export const MIN_TARGET_CHUNK_SEC = 15
export const MAX_TARGET_CHUNK_SEC = 300
const DEFAULT_MAX_CHUNK_BYTES = 20 * 1024 * 1024
const DEFAULT_MAX_SAMPLE_RATE = 16000

const MIME_BY_EXT: Record<string, string> = {
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.mp4': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.webm': 'audio/webm',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac'
}

export function getAudioMimeType(filePath: string): string {
  const ext = extname(filePath).toLowerCase()
  return MIME_BY_EXT[ext] ?? 'application/octet-stream'
}

/**
 * Encodes mono or multi-channel samples into a standard 44-byte header 16-bit PCM WAV Buffer.
 */
export function encodeWavPcm16(
  samples: Int16Array | Float32Array,
  sampleRate: number,
  channels = 1
): Buffer {
  const safeChannels = Math.max(1, Math.floor(channels))
  const safeRate = Math.max(8000, Math.floor(sampleRate))
  const dataBytes = samples.length * 2
  const buf = Buffer.alloc(44 + dataBytes)

  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(36 + dataBytes, 4)
  buf.write('WAVE', 8, 'ascii')
  buf.write('fmt ', 12, 'ascii')
  buf.writeUInt32LE(16, 16) // PCM fmt chunk size
  buf.writeUInt16LE(1, 20) // PCM linear format
  buf.writeUInt16LE(safeChannels, 22)
  buf.writeUInt32LE(safeRate, 24)
  buf.writeUInt32LE(safeRate * safeChannels * 2, 28) // byteRate
  buf.writeUInt16LE(safeChannels * 2, 32) // blockAlign
  buf.writeUInt16LE(16, 34) // bitsPerSample
  buf.write('data', 36, 'ascii')
  buf.writeUInt32LE(dataBytes, 40)

  if (samples instanceof Int16Array) {
    for (let i = 0; i < samples.length; i++) {
      buf.writeInt16LE(samples[i], 44 + i * 2)
    }
  } else {
    for (let i = 0; i < samples.length; i++) {
      const clamped = Math.max(-1, Math.min(1, samples[i]))
      const int16 = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767)
      buf.writeInt16LE(Math.max(-32768, Math.min(32767, int16)), 44 + i * 2)
    }
  }

  return buf
}

/**
 * Parses a RIFF/WAVE buffer into mono Float32 samples in [-1, 1].
 * Supports 8/16/24/32-bit integer PCM and 32-bit IEEE float PCM.
 */
export function parseWavBuffer(buffer: Buffer): ParsedWavAudio {
  if (
    buffer.length < 44 ||
    buffer.toString('ascii', 0, 4) !== 'RIFF' ||
    buffer.toString('ascii', 8, 12) !== 'WAVE'
  ) {
    throw new Error('Invalid WAV buffer: missing RIFF/WAVE header')
  }

  let offset = 12
  let audioFormat = 0
  let channels = 0
  let sampleRate = 0
  let blockAlign = 0
  let bitsPerSample = 0
  let foundFmt = false
  let dataOffset = -1
  let dataSize = 0

  while (offset + 8 <= buffer.length) {
    const chunkId = buffer.toString('ascii', offset, offset + 4)
    const chunkSize = buffer.readUInt32LE(offset + 4)
    const chunkStart = offset + 8

    if (chunkId === 'fmt ' && chunkStart + 16 <= buffer.length) {
      audioFormat = buffer.readUInt16LE(chunkStart)
      channels = buffer.readUInt16LE(chunkStart + 2)
      sampleRate = buffer.readUInt32LE(chunkStart + 4)
      blockAlign = buffer.readUInt16LE(chunkStart + 12)
      bitsPerSample = buffer.readUInt16LE(chunkStart + 14)
      foundFmt = true
    } else if (chunkId === 'data') {
      dataOffset = chunkStart
      const maxRemaining = Math.max(0, buffer.length - dataOffset)
      dataSize = chunkSize === 0 || chunkSize > maxRemaining ? maxRemaining : chunkSize
      break
    }

    const padded = chunkSize + (chunkSize % 2)
    if (padded <= 0 && chunkSize === 0 && chunkId !== 'data') {
      break
    }
    offset = chunkStart + padded
  }

  if (!foundFmt || dataOffset < 0 || channels <= 0 || sampleRate <= 0 || bitsPerSample <= 0) {
    throw new Error('Invalid WAV buffer: incomplete fmt/data chunks')
  }

  if (audioFormat !== 1 && audioFormat !== 3) {
    throw new Error(`Unsupported WAV audioFormat (${audioFormat}); expected PCM (1) or IEEE float (3)`)
  }

  const bytesPerSample = Math.floor(bitsPerSample / 8)
  const frameStride = blockAlign > 0 ? blockAlign : channels * bytesPerSample
  const frameCount = Math.floor(dataSize / frameStride)
  const samples = new Float32Array(frameCount)

  for (let frame = 0; frame < frameCount; frame++) {
    const framePos = dataOffset + frame * frameStride
    let sum = 0
    for (let ch = 0; ch < channels; ch++) {
      const pos = framePos + ch * bytesPerSample
      let val = 0
      if (audioFormat === 3 && bitsPerSample === 32) {
        val = buffer.readFloatLE(pos)
      } else if (bitsPerSample === 16) {
        val = buffer.readInt16LE(pos) / 32768
      } else if (bitsPerSample === 8) {
        val = (buffer.readUInt8(pos) - 128) / 128
      } else if (bitsPerSample === 24) {
        let raw = buffer[pos] | (buffer[pos + 1] << 8) | (buffer[pos + 2] << 16)
        if (raw & 0x800000) raw |= ~0xffffff
        val = raw / 8388608
      } else if (bitsPerSample === 32) {
        val = buffer.readInt32LE(pos) / 2147483648
      }
      sum += val
    }
    samples[frame] = Math.max(-1, Math.min(1, sum / channels))
  }

  return {
    sampleRate,
    channels,
    bitsPerSample,
    audioFormat,
    samples,
    durationSec: frameCount / sampleRate
  }
}

export function resampleMonoLinear(
  samples: Float32Array,
  fromRate: number,
  toRate: number
): Float32Array {
  if (fromRate === toRate || samples.length === 0) {
    return samples
  }
  const ratio = fromRate / toRate
  const outLength = Math.max(1, Math.floor(samples.length / ratio))
  const out = new Float32Array(outLength)
  for (let i = 0; i < outLength; i++) {
    const srcPos = i * ratio
    const idx0 = Math.floor(srcPos)
    const idx1 = Math.min(samples.length - 1, idx0 + 1)
    const frac = srcPos - idx0
    out[i] = samples[idx0] * (1 - frac) + samples[idx1] * frac
  }
  return out
}

export function computeRms(samples: Float32Array, startIdx = 0, endIdx = samples.length): number {
  const from = Math.max(0, startIdx)
  const to = Math.min(samples.length, endIdx)
  const len = to - from
  if (len <= 0) {
    return 0
  }
  let sumSq = 0
  for (let i = from; i < to; i++) {
    const v = samples[i]
    sumSq += v * v
  }
  return Math.sqrt(sumSq / len)
}

/**
 * Adaptive Energy VAD:
 * - 30ms frames
 * - 10th-percentile adaptive noise floor
 * - threshold = max(floor * 4.0, 0.006) (with continuous-speech saturation guard)
 * - minSilence = 0.4s, minSpeech = 0.25s, padding = ±0.15s
 */
export function detectSpeechSpans(
  samples: Float32Array,
  sampleRate: number,
  options?: VadOptions
): SpeechSpan[] {
  if (samples.length === 0 || sampleRate <= 0) {
    return []
  }

  const frameMs = options?.frameMs ?? 30
  const noiseFloorPercentile = options?.noiseFloorPercentile ?? 0.1
  const thresholdMultiplier = options?.thresholdMultiplier ?? 4.0
  const minThreshold = options?.minThreshold ?? 0.006
  const minSilenceSec = options?.minSilenceSec ?? 0.4
  const minSpeechSec = options?.minSpeechSec ?? 0.25
  const paddingSec = options?.paddingSec ?? 0.15

  const frameSamples = Math.max(1, Math.round((sampleRate * frameMs) / 1000))
  const frameCount = Math.ceil(samples.length / frameSamples)
  if (frameCount === 0) {
    return []
  }

  const frameRms = new Float64Array(frameCount)
  for (let f = 0; f < frameCount; f++) {
    const start = f * frameSamples
    const end = Math.min(samples.length, start + frameSamples)
    frameRms[f] = computeRms(samples, start, end)
  }

  const sorted = Array.from(frameRms).sort((a, b) => a - b)
  const floorIdx = Math.min(sorted.length - 1, Math.floor(sorted.length * noiseFloorPercentile))
  const p90Idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.9))
  const noiseFloor = sorted[floorIdx]
  const p90 = sorted[p90Idx]
  const maxRms = sorted[sorted.length - 1]

  if (maxRms < minThreshold) {
    return []
  }

  // Guard against continuous nonstop speech/signal where 10th percentile itself is speech
  let threshold = Math.max(noiseFloor * thresholdMultiplier, minThreshold)
  if (noiseFloor > p90 * 0.5 && p90 >= minThreshold) {
    threshold = Math.max(minThreshold, Math.min(noiseFloor * 0.5, 0.02))
  }

  const frameSec = frameSamples / sampleRate
  const minSilenceFrames = Math.max(1, Math.round(minSilenceSec / frameSec))
  const minSpeechFrames = Math.max(1, Math.round(minSpeechSec / frameSec))

  // 1. Collect raw active runs
  const active = new Uint8Array(frameCount)
  for (let f = 0; f < frameCount; f++) {
    active[f] = frameRms[f] >= threshold ? 1 : 0
  }

  // 2. Bridge short silence gaps (< minSilenceSec)
  let i = 0
  while (i < frameCount) {
    if (active[i] === 1) {
      let j = i + 1
      while (j < frameCount && active[j] === 0) {
        j++
      }
      if (j < frameCount && j - (i + 1) < minSilenceFrames) {
        for (let k = i + 1; k < j; k++) {
          active[k] = 1
        }
      }
      i = j
    } else {
      i++
    }
  }

  // 3. Extract runs >= minSpeechSec and apply ±paddingSec
  const totalDurationSec = samples.length / sampleRate
  const paddedSpans: Array<{ startSec: number; endSec: number }> = []
  let runStart = -1
  for (let f = 0; f <= frameCount; f++) {
    const isOn = f < frameCount && active[f] === 1
    if (isOn && runStart === -1) {
      runStart = f
    } else if (!isOn && runStart !== -1) {
      const runLen = f - runStart
      if (runLen >= minSpeechFrames) {
        const rawStart = runStart * frameSec
        const rawEnd = Math.min(totalDurationSec, f * frameSec)
        paddedSpans.push({
          startSec: Math.max(0, rawStart - paddingSec),
          endSec: Math.min(totalDurationSec, rawEnd + paddingSec)
        })
      }
      runStart = -1
    }
  }

  if (paddedSpans.length === 0) {
    return []
  }

  // 4. Merge overlapping or touching padded spans
  const merged: SpeechSpan[] = []
  let currentStart = paddedSpans[0].startSec
  let currentEnd = paddedSpans[0].endSec

  for (let idx = 1; idx < paddedSpans.length; idx++) {
    const next = paddedSpans[idx]
    if (next.startSec <= currentEnd + 0.05) {
      currentEnd = Math.max(currentEnd, next.endSec)
    } else {
      merged.push({
        startSec: Number(currentStart.toFixed(3)),
        endSec: Number(currentEnd.toFixed(3)),
        rms: computeRms(
          samples,
          Math.floor(currentStart * sampleRate),
          Math.ceil(currentEnd * sampleRate)
        )
      })
      currentStart = next.startSec
      currentEnd = next.endSec
    }
  }

  merged.push({
    startSec: Number(currentStart.toFixed(3)),
    endSec: Number(currentEnd.toFixed(3)),
    rms: computeRms(
      samples,
      Math.floor(currentStart * sampleRate),
      Math.ceil(currentEnd * sampleRate)
    )
  })

  return merged
}

function createAbortError(message = 'Audio chunking aborted'): Error {
  const err = new Error(message)
  err.name = 'AbortError'
  return err
}

function splitLongSpanByEnergy(
  samples: Float32Array,
  sampleRate: number,
  startSec: number,
  endSec: number,
  maxChunkSec: number
): Array<{ startSec: number; endSec: number }> {
  const result: Array<{ startSec: number; endSec: number }> = []
  const safeMaxSec = Math.max(1, maxChunkSec)
  let cursor = Number(startSec.toFixed(3))
  const finalEnd = Number(endSec.toFixed(3))

  while (finalEnd - cursor > safeMaxSec + 1e-6) {
    const idealCut = Number((cursor + safeMaxSec).toFixed(3))
    // Search for lowest-energy 30ms window in the trailing 20% before idealCut
    const searchStart = Math.max(cursor + safeMaxSec * 0.8, cursor + 1)
    const stepSamples = Math.max(1, Math.round(sampleRate * 0.03))
    let bestCut = idealCut
    let minEnergy = Number.POSITIVE_INFINITY

    const fromSample = Math.floor(searchStart * sampleRate)
    const toSample = Math.min(samples.length, Math.floor(idealCut * sampleRate))

    for (let pos = fromSample; pos + stepSamples <= toSample; pos += stepSamples) {
      const energy = computeRms(samples, pos, pos + stepSamples)
      if (energy < minEnergy) {
        minEnergy = energy
        bestCut = (pos + stepSamples / 2) / sampleRate
      }
    }

    let cut = Number(Math.min(idealCut, bestCut).toFixed(3))
    if (cut <= cursor + 1) {
      cut = idealCut
    }
    if (cut - cursor > safeMaxSec + 1e-6) {
      cut = idealCut
    }
    if (cut <= cursor) {
      break
    }

    result.push({
      startSec: cursor,
      endSec: cut
    })
    cursor = cut
  }

  if (finalEnd - cursor > 0.05) {
    const clampedEnd = Math.min(finalEnd, Number((cursor + safeMaxSec).toFixed(3)))
    if (clampedEnd - cursor > 0.05) {
      result.push({
        startSec: cursor,
        endSec: clampedEnd
      })
    }
  }

  return result
}

function encodeWindowsToChunks(
  monoSamples: Float32Array,
  targetRate: number,
  windows: Array<{ startSec: number; endSec: number }>,
  effectiveMaxSec: number,
  prefix: string
): AudioChunk[] {
  const chunks: AudioChunk[] = []
  const maxSamplesPerChunk = Math.floor(effectiveMaxSec * targetRate)
  const minSamplesPerChunk = Math.round(targetRate * 0.1)

  for (const win of windows) {
    const startSample = Math.max(0, Math.floor(win.startSec * targetRate))
    const endSample = Math.min(
      monoSamples.length,
      Math.ceil(win.endSec * targetRate),
      startSample + maxSamplesPerChunk
    )
    if (endSample - startSample < minSamplesPerChunk) {
      continue
    }
    const slice = monoSamples.subarray(startSample, endSample)
    const wavBuf = encodeWavPcm16(slice, targetRate, 1)
    const chunkIdx = chunks.length
    chunks.push({
      index: chunkIdx,
      buffer: wavBuf,
      fileName: `${prefix}-chunk-${String(chunkIdx + 1).padStart(3, '0')}.wav`,
      mimeType: 'audio/wav',
      offsetSec: Number((startSample / targetRate).toFixed(3)),
      durationSec: Number((slice.length / targetRate).toFixed(3)),
      rms: Number(computeRms(slice).toFixed(6))
    })
  }

  return chunks
}

/**
 * Chunks a WAV Buffer into VAD-boundary-aligned in-memory 16-bit PCM WAV buffers
 * with exact `offsetSec` timestamps, respecting target duration (15-300s) and byte caps (~20MB).
 */
export function chunkWavBuffer(buffer: Buffer, options?: WavChunkOptions): AudioChunk[] {
  const parsed = parseWavBuffer(buffer)
  if (parsed.samples.length === 0) {
    return []
  }

  const maxSampleRate = options?.maxSampleRate ?? DEFAULT_MAX_SAMPLE_RATE
  const targetRate = parsed.sampleRate > maxSampleRate ? maxSampleRate : parsed.sampleRate
  const monoSamples =
    parsed.sampleRate > maxSampleRate
      ? resampleMonoLinear(parsed.samples, parsed.sampleRate, targetRate)
      : parsed.samples

  const targetChunkSec = Math.min(
    MAX_TARGET_CHUNK_SEC,
    Math.max(MIN_TARGET_CHUNK_SEC, Math.round(options?.targetChunkSec ?? DEFAULT_TARGET_CHUNK_SEC))
  )
  const maxChunkBytes = Math.max(256 * 1024, options?.maxChunkBytes ?? DEFAULT_MAX_CHUNK_BYTES)
  const maxSecByBytes = Math.max(10, Math.floor((maxChunkBytes - 44) / (targetRate * 2)))
  const effectiveMaxSec = Math.min(targetChunkSec, maxSecByBytes)
  const prefix = options?.fileNamePrefix ?? 'audio'

  const rawSpans = detectSpeechSpans(monoSamples, targetRate, options)
  if (rawSpans.length === 0) {
    return []
  }

  // First break any single span that exceeds effectiveMaxSec
  const atomicSpans: Array<{ startSec: number; endSec: number }> = []
  for (const span of rawSpans) {
    if (span.endSec - span.startSec > effectiveMaxSec) {
      atomicSpans.push(
        ...splitLongSpanByEnergy(monoSamples, targetRate, span.startSec, span.endSec, effectiveMaxSec)
      )
    } else {
      atomicSpans.push({ startSec: span.startSec, endSec: span.endSec })
    }
  }

  if (atomicSpans.length === 0) {
    return []
  }

  // Merge adjacent speech spans into chunks up to effectiveMaxSec (keeping real timestamps!)
  const chunkWindows: Array<{ startSec: number; endSec: number }> = []
  let curStart = atomicSpans[0].startSec
  let curEnd = atomicSpans[0].endSec

  for (let i = 1; i < atomicSpans.length; i++) {
    const next = atomicSpans[i]
    if (next.endSec - curStart <= effectiveMaxSec) {
      curEnd = next.endSec
    } else {
      chunkWindows.push({ startSec: curStart, endSec: curEnd })
      curStart = next.startSec
      curEnd = next.endSec
    }
  }
  chunkWindows.push({ startSec: curStart, endSec: curEnd })

  return encodeWindowsToChunks(monoSamples, targetRate, chunkWindows, effectiveMaxSec, prefix)
}

/**
 * Re-splits an existing WAV AudioChunk into sub-chunks strictly <= `maxSec` (clamped 15..300s),
 * preserving exact timeline offsets by shifting every child chunk's `offsetSec` by `chunk.offsetSec`.
 * Even if VAD finds no silence or filters out quiet audio, forcibly splits via energy-guided cuts
 * so no sub-chunk can ever exceed `maxSec`.
 */
export function resplitAudioChunk(chunk: AudioChunk, maxSec: number): AudioChunk[] {
  const normalizedMime = chunk.mimeType.toLowerCase()
  const isWavMime = normalizedMime === 'audio/wav' || normalizedMime === 'audio/x-wav'
  const sourceWavBuffer = isWavMime ? chunk.buffer : chunk.originalWavBuffer
  if (!sourceWavBuffer) {
    return [chunk]
  }

  let parsed: ParsedWavAudio
  try {
    parsed = parseWavBuffer(sourceWavBuffer)
  } catch {
    return [chunk]
  }

  if (parsed.samples.length === 0) {
    return []
  }

  const rawMax = Number.isFinite(maxSec) ? Math.floor(maxSec) : DEFAULT_TARGET_CHUNK_SEC
  const safeMaxSec = Math.min(MAX_TARGET_CHUNK_SEC, Math.max(MIN_TARGET_CHUNK_SEC, rawMax))
  const baseName = chunk.fileName.replace(/\.[^.]+$/, '') || 'audio'
  const subPrefix = `${baseName}-part`

  let subChunks = chunkWavBuffer(sourceWavBuffer, {
    targetChunkSec: safeMaxSec,
    fileNamePrefix: subPrefix
  })

  // Fallback forced split if VAD returned empty (e.g. quiet audio) or any sub-chunk somehow exceeds safeMaxSec
  if (subChunks.length === 0 || subChunks.some((sub) => sub.durationSec > safeMaxSec)) {
    const targetRate =
      parsed.sampleRate > DEFAULT_MAX_SAMPLE_RATE ? DEFAULT_MAX_SAMPLE_RATE : parsed.sampleRate
    const monoSamples =
      parsed.sampleRate > DEFAULT_MAX_SAMPLE_RATE
        ? resampleMonoLinear(parsed.samples, parsed.sampleRate, targetRate)
        : parsed.samples
    const maxSecByBytes = Math.max(
      10,
      Math.floor((DEFAULT_MAX_CHUNK_BYTES - 44) / (targetRate * 2))
    )
    const effectiveMaxSec = Math.min(safeMaxSec, maxSecByBytes)
    const totalDurationSec = monoSamples.length / targetRate

    const windows =
      totalDurationSec > effectiveMaxSec
        ? splitLongSpanByEnergy(monoSamples, targetRate, 0, totalDurationSec, effectiveMaxSec)
        : [{ startSec: 0, endSec: totalDurationSec }]

    subChunks = encodeWindowsToChunks(monoSamples, targetRate, windows, effectiveMaxSec, subPrefix)
  }

  return subChunks.map((sub, idx) => ({
    ...sub,
    index: idx,
    offsetSec: Number((chunk.offsetSec + sub.offsetSec).toFixed(3))
  }))
}

function buildRawFileFallbackChunk(filePath: string, rawBuffer: Buffer): AudioChunk {
  const info = inspectAudioFile(filePath, 'system')
  return {
    index: 0,
    buffer: rawBuffer,
    fileName: basename(filePath),
    mimeType: getAudioMimeType(filePath),
    offsetSec: 0,
    durationSec: info?.durationSec ?? 0,
    rms: 0.1
  }
}

/**
 * Prepares an audio file for ASR upload (synchronous, backward-compatible):
 * - WAV files run through Adaptive Energy VAD chunking into <=20MB WAV buffers.
 * - Non-WAV compressed files (MP3/M4A/OGG/WebM/FLAC/AAC) are passed directly with accurate MIME type.
 */
export function prepareAudioChunks(filePath: string, options?: WavChunkOptions): AudioChunk[] {
  if (!existsSync(filePath)) {
    return []
  }

  const stat = statSync(filePath)
  if (!stat.isFile() || stat.size === 0) {
    return []
  }

  const ext = extname(filePath).toLowerCase()
  const rawBuffer = readFileSync(filePath)

  if (ext === '.wav') {
    return chunkWavBuffer(rawBuffer, options)
  }

  return [buildRawFileFallbackChunk(filePath, rawBuffer)]
}

/**
 * Prepares an audio file for ASR upload asynchronously with universal decoding:
 * - WAV files run directly through Adaptive Energy VAD chunking (`chunkWavBuffer`).
 * - Non-WAV compressed files (MP3/M4A/MP4/OGG/WebM/FLAC/AAC) are decoded to 16kHz mono PCM16 WAV
 *   via `decodeAudioFileToWavBuffer` (ffmpeg or fallback decoder) and then strictly chunked.
 * - If decoding fails completely (no ffmpeg and no fallback succeeds), gracefully falls back
 *   to returning the single raw file chunk rather than crashing.
 */
export async function prepareAudioChunksAsync(
  filePath: string,
  options?: PrepareAudioChunksAsyncOptions
): Promise<AudioChunk[]> {
  if (options?.signal?.aborted) {
    throw createAbortError()
  }

  if (!existsSync(filePath)) {
    return []
  }

  const stat = statSync(filePath)
  if (!stat.isFile() || stat.size === 0) {
    return []
  }

  const ext = extname(filePath).toLowerCase()
  if (ext === '.wav') {
    const rawBuffer = readFileSync(filePath)
    return chunkWavBuffer(rawBuffer, options)
  }

  const decodedWav = await decodeAudioFileToWavBuffer(filePath, {
    decodeFallback: options?.decodeFallback,
    signal: options?.signal,
    ffmpegPath: options?.ffmpegPath
  })

  if (options?.signal?.aborted) {
    throw createAbortError()
  }

  if (decodedWav) {
    try {
      return chunkWavBuffer(decodedWav, options)
    } catch {
      // Invalid WAV buffer returned by decoder; fall back to raw file chunk below
    }
  }

  const rawBuffer = readFileSync(filePath)
  return [buildRawFileFallbackChunk(filePath, rawBuffer)]
}
