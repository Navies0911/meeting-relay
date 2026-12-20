/**
 * Crash-safe 16 kHz mono 16-bit PCM WAV writer with monotonic clock alignment.
 *
 * Guarantees:
 *  - Writes a valid 44-byte RIFF/WAVE PCM header immediately on open.
 *  - Tracks a shared monotonic start timestamp (`performance.now()`) and pads
 *    silence when capture gaps exceed jitter tolerance so mic.wav & system.wav
 *    stay timeline-aligned even across stream restarts or pipe stalls.
 *  - Refreshes the 44-byte RIFF/data chunk header + `fsync` every 2 seconds
 *    (64,000 bytes at 16 kHz mono 16-bit PCM) so a sudden crash/power loss
 *    preserves a playable WAV file up to the last 2 seconds!
 *  - Computes real-time normalized RMS & Peak (0.0 - 1.0) on every chunk.
 */

import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  writeSync
} from 'node:fs'
import { dirname } from 'node:path'

export const DEFAULT_WAV_SAMPLE_RATE = 16_000
export const DEFAULT_WAV_CHANNELS = 1
export const DEFAULT_WAV_BITS_PER_SAMPLE = 16
/** 2 seconds of 16 kHz mono 16-bit PCM = 16000 * 2 * 2 = 64,000 bytes. */
export const DEFAULT_WAV_FLUSH_INTERVAL_BYTES = 64_000

export interface AudioLevelMetrics {
  rms: number
  peak: number
}

export interface WavFileWriterOptions {
  sampleRate?: number
  channels?: number
  bitsPerSample?: number
  /** Shared monotonic start timestamp in milliseconds (default: performance.now()). */
  startTimeMs?: number
  /** Header + fsync flush threshold in PCM bytes (default: 64,000 = 2s). */
  flushIntervalBytes?: number
  /** Enable monotonic gap silence insertion (default: true). */
  syncToClock?: boolean
  /** Minimum timeline lag in ms before inserting silence (default: 200ms). */
  gapThresholdMs?: number
  /** Safety cap on silence inserted in a single write (default: 30,000ms). */
  maxGapFillMs?: number
}

export interface WavWriterCloseResult {
  filePath: string
  dataBytes: number
  fileSizeBytes: number
  durationMs: number
}

/**
 * Pure helper building a standard 44-byte RIFF/WAVE PCM header.
 */
export function buildWavHeader(
  dataBytes: number,
  sampleRate = DEFAULT_WAV_SAMPLE_RATE,
  channels = DEFAULT_WAV_CHANNELS,
  bitsPerSample = DEFAULT_WAV_BITS_PER_SAMPLE
): Buffer {
  const safeDataBytes = Math.max(0, Math.min(0xffff_ffdb, Math.floor(dataBytes)))
  const byteRate = sampleRate * channels * (bitsPerSample / 8)
  const blockAlign = channels * (bitsPerSample / 8)

  const header = Buffer.alloc(44)
  header.write('RIFF', 0, 4, 'ascii')
  header.writeUInt32LE(36 + safeDataBytes, 4)
  header.write('WAVE', 8, 4, 'ascii')
  header.write('fmt ', 12, 4, 'ascii')
  header.writeUInt32LE(16, 16) // PCM fmt chunk size
  header.writeUInt16LE(1, 20) // AudioFormat = 1 (PCM)
  header.writeUInt16LE(channels, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(byteRate, 28)
  header.writeUInt16LE(blockAlign, 32)
  header.writeUInt16LE(bitsPerSample, 34)
  header.write('data', 36, 4, 'ascii')
  header.writeUInt32LE(safeDataBytes, 40)
  return header
}

/**
 * Pure helper computing normalized RMS and Peak (0.0 - 1.0) for signed 16-bit LE PCM.
 */
export function computePcm16Levels(pcm: Buffer): AudioLevelMetrics {
  const sampleCount = Math.floor(pcm.length / 2)
  if (sampleCount <= 0) {
    return { rms: 0, peak: 0 }
  }

  let sumSquares = 0
  let maxAbs = 0

  for (let i = 0; i < sampleCount * 2; i += 2) {
    const sample = pcm.readInt16LE(i)
    const norm = Math.abs(sample) / 32768
    if (norm > maxAbs) {
      maxAbs = norm
    }
    sumSquares += norm * norm
  }

  const rms = Math.min(1, Math.sqrt(sumSquares / sampleCount))
  const peak = Math.min(1, maxAbs)
  return { rms, peak }
}

export class CrashSafeWavWriter {
  public readonly filePath: string
  public readonly sampleRate: number
  public readonly channels: number
  public readonly bitsPerSample: number
  public readonly blockAlign: number
  public readonly byteRate: number
  public readonly startTimeMs: number

  private readonly flushIntervalBytes: number
  private readonly syncToClock: boolean
  private readonly gapThresholdBytes: number
  private readonly maxGapFillBytes: number

  private fd: number | null = null
  private closed = false
  private dataBytes = 0
  private bytesSinceFlush = 0
  private pendingByte: Buffer | null = null
  private lastWritePosition = 44

  public constructor(filePath: string, options: WavFileWriterOptions = {}) {
    this.filePath = filePath
    this.sampleRate = options.sampleRate ?? DEFAULT_WAV_SAMPLE_RATE
    this.channels = options.channels ?? DEFAULT_WAV_CHANNELS
    this.bitsPerSample = options.bitsPerSample ?? DEFAULT_WAV_BITS_PER_SAMPLE
    this.blockAlign = this.channels * (this.bitsPerSample / 8)
    this.byteRate = this.sampleRate * this.blockAlign
    this.startTimeMs = options.startTimeMs ?? performance.now()
    this.flushIntervalBytes = Math.max(
      this.blockAlign,
      options.flushIntervalBytes ?? DEFAULT_WAV_FLUSH_INTERVAL_BYTES
    )
    this.syncToClock = options.syncToClock ?? true
    const gapThresholdMs = options.gapThresholdMs ?? 200
    const maxGapFillMs = options.maxGapFillMs ?? 30_000
    this.gapThresholdBytes = Math.floor((gapThresholdMs / 1000) * this.sampleRate) * this.blockAlign
    this.maxGapFillBytes = Math.floor((maxGapFillMs / 1000) * this.sampleRate) * this.blockAlign

    this.open()
  }

  private open(): void {
    mkdirSync(dirname(this.filePath), { recursive: true })
    this.fd = openSync(this.filePath, 'w')
    const initialHeader = buildWavHeader(0, this.sampleRate, this.channels, this.bitsPerSample)
    writeSync(this.fd, initialHeader, 0, 44, 0)
    this.lastWritePosition = 44
  }

  public getDataBytes(): number {
    return this.dataBytes
  }

  public getDurationMs(): number {
    return Math.round((this.dataBytes / this.byteRate) * 1000)
  }

  public isClosed(): boolean {
    return this.closed
  }

  /**
   * Appends raw 16-bit LE PCM samples, inserts silence for timeline gaps when enabled,
   * refreshes the WAV header + fsyncs every 64,000 bytes (2 seconds), and returns RMS/Peak.
   */
  public writePcm(chunk: Buffer, nowMs = performance.now()): AudioLevelMetrics {
    if (this.closed || this.fd === null || chunk.length === 0) {
      return { rms: 0, peak: 0 }
    }

    let working = this.pendingByte ? Buffer.concat([this.pendingByte, chunk]) : chunk
    this.pendingByte = null

    const remainder = working.length % this.blockAlign
    if (remainder > 0) {
      this.pendingByte = Buffer.from(working.subarray(working.length - remainder))
      working = working.subarray(0, working.length - remainder)
    }

    if (working.length === 0) {
      return { rms: 0, peak: 0 }
    }

    // Timeline alignment: if monotonic wall-clock elapsed significantly exceeds written bytes,
    // pad silence before this chunk so dual-track timestamps stay synchronized.
    if (this.syncToClock) {
      const elapsedMs = Math.max(0, nowMs - this.startTimeMs)
      const expectedSamples = Math.floor((elapsedMs / 1000) * this.sampleRate)
      const expectedBytes = expectedSamples * this.blockAlign
      const deficitBytes = expectedBytes - (this.dataBytes + working.length)

      if (deficitBytes > this.gapThresholdBytes) {
        const clampedSilence = Math.min(deficitBytes, this.maxGapFillBytes)
        const alignedSilence = clampedSilence - (clampedSilence % this.blockAlign)
        if (alignedSilence > 0) {
          this.writeSilenceBytes(alignedSilence)
        }
      }
    }

    this.writeRawBytes(working)
    const levels = computePcm16Levels(working)

    if (this.bytesSinceFlush >= this.flushIntervalBytes) {
      this.flushHeader(true)
    }

    return levels
  }

  /**
   * Explicitly writes `durationMs` of silence (useful on finalization if a track lagged).
   */
  public writeSilenceMs(durationMs: number): void {
    if (this.closed || this.fd === null || durationMs <= 0) return
    const bytes = Math.floor((durationMs / 1000) * this.sampleRate) * this.blockAlign
    const aligned = Math.min(bytes, this.maxGapFillBytes)
    if (aligned > 0) {
      this.writeSilenceBytes(aligned - (aligned % this.blockAlign))
      if (this.bytesSinceFlush >= this.flushIntervalBytes) {
        this.flushHeader(true)
      }
    }
  }

  /**
   * Refreshes the 44-byte RIFF & data chunk sizes on disk and optionally fsyncs.
   */
  public flushHeader(sync = true): void {
    if (this.closed || this.fd === null) return
    const header = buildWavHeader(
      this.dataBytes,
      this.sampleRate,
      this.channels,
      this.bitsPerSample
    )
    writeSync(this.fd, header, 0, 44, 0)
    if (sync) {
      fsyncSync(this.fd)
    }
    this.bytesSinceFlush = 0
  }

  public close(): WavWriterCloseResult {
    if (this.closed) {
      return {
        filePath: this.filePath,
        dataBytes: this.dataBytes,
        fileSizeBytes: 44 + this.dataBytes,
        durationMs: this.getDurationMs()
      }
    }

    this.pendingByte = null

    if (this.fd !== null) {
      try {
        this.flushHeader(true)
      } finally {
        try {
          closeSync(this.fd)
        } finally {
          this.fd = null
          this.closed = true
        }
      }
    } else {
      this.closed = true
    }

    return {
      filePath: this.filePath,
      dataBytes: this.dataBytes,
      fileSizeBytes: 44 + this.dataBytes,
      durationMs: this.getDurationMs()
    }
  }

  private writeSilenceBytes(byteCount: number): void {
    // Write in bounded 64 KB blocks to avoid giant temporary allocations
    const blockSize = Math.min(byteCount, 65_536)
    const zeroBlock = Buffer.alloc(blockSize)
    let remaining = byteCount
    while (remaining > 0) {
      const toWrite = Math.min(remaining, blockSize)
      this.writeRawBytes(toWrite === blockSize ? zeroBlock : zeroBlock.subarray(0, toWrite))
      remaining -= toWrite
    }
  }

  private writeRawBytes(buf: Buffer): void {
    if (this.fd === null || buf.length === 0) return
    let offset = 0
    while (offset < buf.length) {
      const written = writeSync(
        this.fd,
        buf,
        offset,
        buf.length - offset,
        this.lastWritePosition
      )
      offset += written
      this.lastWritePosition += written
    }
    this.dataBytes += buf.length
    this.bytesSinceFlush += buf.length
  }
}
