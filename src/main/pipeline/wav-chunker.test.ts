import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_TARGET_CHUNK_SEC,
  chunkWavBuffer,
  compressWavChunkToMp3,
  decodeAudioFileToWavBuffer,
  decodeWithFfmpeg,
  encodeWavPcm16,
  findFfmpegBinary,
  parseWavBuffer,
  prepareAudioChunks,
  prepareAudioChunksAsync,
  resetFfmpegBinaryCache,
  resplitAudioChunk,
  type AudioChunk
} from './index'

const tempDirs: string[] = []
const originalFfmpegEnv = process.env.FFMPEG_PATH

function makeTempDir(prefix = 'meeting-relay-chunker-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeToneSamples(durationSec: number, sampleRate = 16000, amp = 0.25): Float32Array {
  const len = Math.round(durationSec * sampleRate)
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

function createMockNodeExecutable(dir: string, name: string, jsBody: string): string {
  const scriptPath = join(dir, name)
  writeFileSync(scriptPath, `#!${process.execPath}\n${jsBody}\n`, 'utf8')
  chmodSync(scriptPath, 0o755)
  return scriptPath
}

afterEach(() => {
  if (originalFfmpegEnv === undefined) {
    delete process.env.FFMPEG_PATH
  } else {
    process.env.FFMPEG_PATH = originalFfmpegEnv
  }
  resetFfmpegBinaryCache()

  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // Ignore cleanup error
    }
  }
})

describe('chunkWavBuffer strict duration guarantees', () => {
  it('uses 85s as DEFAULT_TARGET_CHUNK_SEC safely below 90s/120s sync API caps', () => {
    expect(DEFAULT_TARGET_CHUNK_SEC).toBe(85)

    const wav = encodeWavPcm16(makeToneSamples(190, 16000, 0.2), 16000, 1)
    const chunks = chunkWavBuffer(wav)
    expect(chunks.length).toBeGreaterThanOrEqual(3)
    for (const chunk of chunks) {
      expect(chunk.durationSec).toBeLessThanOrEqual(85)
      expect(parseWavBuffer(chunk.buffer).durationSec).toBeLessThanOrEqual(85)
    }
  })

  it('guarantees durationSec <= targetChunkSec on continuous 125s and 250s audio at 120s and 85s', () => {
    const sr = 16000

    for (const totalSec of [125, 250]) {
      const wav = encodeWavPcm16(makeToneSamples(totalSec, sr, 0.22), sr, 1)

      for (const target of [120, 85]) {
        const chunks = chunkWavBuffer(wav, { targetChunkSec: target, fileNamePrefix: 'system' })
        expect(chunks.length).toBeGreaterThanOrEqual(Math.ceil(totalSec / target))

        let coveredSec = 0
        for (let i = 0; i < chunks.length; i++) {
          const chunk = chunks[i]
          expect(chunk.index).toBe(i)
          expect(chunk.durationSec).toBeLessThanOrEqual(target)
          const parsed = parseWavBuffer(chunk.buffer)
          expect(parsed.durationSec).toBeLessThanOrEqual(target)
          expect(parsed.sampleRate).toBe(sr)
          expect(parsed.channels).toBe(1)
          if (i > 0) {
            expect(chunk.offsetSec).toBeGreaterThanOrEqual(chunks[i - 1].offsetSec)
          }
          coveredSec += chunk.durationSec
        }
        // Continuous tone should not drop significant audio
        expect(coveredSec).toBeCloseTo(totalSec, 0)
      }
    }
  })

  it('never overshoots targetChunkSec on slight boundary excess (e.g. 120.04s at targetChunkSec=120)', () => {
    const sr = 16000
    // Previously `endSec - cursor > maxChunkSec + 0.05` let 120.04s pass unsplit!
    const wav = encodeWavPcm16(makeToneSamples(120.04, sr, 0.25), sr, 1)
    const chunks = chunkWavBuffer(wav, { targetChunkSec: 120 })
    expect(chunks.length).toBeGreaterThanOrEqual(2)
    for (const chunk of chunks) {
      expect(chunk.durationSec).toBeLessThanOrEqual(120)
      expect(parseWavBuffer(chunk.buffer).durationSec).toBeLessThanOrEqual(120)
    }
  })

  it('supports targetChunkSec down to 15s (clamping values below 15 to 15)', () => {
    const sr = 16000
    const wav = encodeWavPcm16(makeToneSamples(40, sr, 0.22), sr, 1)

    const chunks15 = chunkWavBuffer(wav, { targetChunkSec: 15 })
    expect(chunks15.length).toBeGreaterThanOrEqual(3)
    for (const chunk of chunks15) {
      expect(chunk.durationSec).toBeLessThanOrEqual(15)
      expect(parseWavBuffer(chunk.buffer).durationSec).toBeLessThanOrEqual(15)
    }

    // Values < 15 clamp to 15 (still strictly <= 15s, not 30s)
    const chunksClamped = chunkWavBuffer(wav, { targetChunkSec: 5 })
    expect(chunksClamped.length).toBeGreaterThanOrEqual(3)
    for (const chunk of chunksClamped) {
      expect(chunk.durationSec).toBeLessThanOrEqual(15)
    }
  })
})

describe('resplitAudioChunk', () => {
  it('splits a continuous WAV chunk into <= maxSec sub-chunks and shifts offsetSec accurately', () => {
    const sr = 16000
    const wav = encodeWavPcm16(makeToneSamples(95, sr, 0.25), sr, 1)
    const parentChunk: AudioChunk = {
      index: 2,
      buffer: wav,
      fileName: 'system-chunk-003.wav',
      mimeType: 'audio/wav',
      offsetSec: 180.5,
      durationSec: 95,
      rms: 0.18
    }

    const subChunks = resplitAudioChunk(parentChunk, 45)
    expect(subChunks.length).toBeGreaterThanOrEqual(3)
    expect(subChunks[0].offsetSec).toBeCloseTo(180.5, 2)

    let totalDur = 0
    for (let i = 0; i < subChunks.length; i++) {
      const sub = subChunks[i]
      expect(sub.index).toBe(i)
      expect(sub.mimeType).toBe('audio/wav')
      expect(sub.durationSec).toBeLessThanOrEqual(45)
      expect(parseWavBuffer(sub.buffer).durationSec).toBeLessThanOrEqual(45)
      if (i > 0) {
        const prevEnd = subChunks[i - 1].offsetSec + subChunks[i - 1].durationSec
        expect(sub.offsetSec).toBeCloseTo(prevEnd, 1)
      }
      totalDur += sub.durationSec
    }
    expect(totalDur).toBeCloseTo(95, 0)
  })

  it('forcibly splits slightly-over-maxSec continuous WAV and quiet below-VAD-threshold WAV', () => {
    const sr = 16000

    // Slightly over 60s continuous tone with no silence
    const slightlyOverWav = encodeWavPcm16(makeToneSamples(60.04, sr, 0.2), sr, 1)
    const overSub = resplitAudioChunk(
      {
        index: 0,
        buffer: slightlyOverWav,
        fileName: 'mic-chunk-001.wav',
        mimeType: 'audio/wav',
        offsetSec: 42.25,
        durationSec: 60.04,
        rms: 0.14
      },
      60
    )
    expect(overSub.length).toBeGreaterThanOrEqual(2)
    expect(overSub[0].offsetSec).toBeCloseTo(42.25, 2)
    for (const sub of overSub) {
      expect(sub.durationSec).toBeLessThanOrEqual(60)
      expect(parseWavBuffer(sub.buffer).durationSec).toBeLessThanOrEqual(60)
    }

    // Very quiet audio below VAD minThreshold (0.006): must still forcibly split and preserve timeline
    const quietWav = encodeWavPcm16(makeToneSamples(38, sr, 0.002), sr, 1)
    const quietSub = resplitAudioChunk(
      {
        index: 0,
        buffer: quietWav,
        fileName: 'quiet-chunk-001.wav',
        mimeType: 'audio/wav',
        offsetSec: 12.5,
        durationSec: 38,
        rms: 0.0014
      },
      15
    )
    expect(quietSub.length).toBeGreaterThanOrEqual(3)
    expect(quietSub[0].offsetSec).toBeCloseTo(12.5, 2)
    for (const sub of quietSub) {
      expect(sub.durationSec).toBeLessThanOrEqual(15)
      expect(parseWavBuffer(sub.buffer).durationSec).toBeLessThanOrEqual(15)
    }
  })

  it('preserves exact shifted offsets when splitting WAV with internal silence gaps', () => {
    const sr = 16000
    // 2s silence + 12s tone + 5s silence + 12s tone = 31s
    const audio = concatFloat32(
      new Float32Array(sr * 2),
      makeToneSamples(12, sr, 0.25),
      new Float32Array(sr * 5),
      makeToneSamples(12, sr, 0.25)
    )
    const wav = encodeWavPcm16(audio, sr, 1)
    const subChunks = resplitAudioChunk(
      {
        index: 0,
        buffer: wav,
        fileName: 'mic-chunk-001.wav',
        mimeType: 'audio/wav',
        offsetSec: 100,
        durationSec: 31,
        rms: 0.15
      },
      15
    )
    expect(subChunks).toHaveLength(2)
    expect(subChunks[0].offsetSec).toBeGreaterThanOrEqual(101.7)
    expect(subChunks[0].offsetSec).toBeLessThanOrEqual(102.2)
    expect(subChunks[1].offsetSec).toBeGreaterThanOrEqual(118.7)
    expect(subChunks[1].offsetSec).toBeLessThanOrEqual(119.2)
    for (const sub of subChunks) {
      expect(sub.durationSec).toBeLessThanOrEqual(15)
    }
  })

  it('returns non-WAV chunks without originalWavBuffer unchanged without throwing', () => {
    const mp3Chunk: AudioChunk = {
      index: 0,
      buffer: Buffer.from('ID3-fake-mp3-data'),
      fileName: 'recording.mp3',
      mimeType: 'audio/mpeg',
      offsetSec: 0,
      durationSec: 150,
      rms: 0.1
    }
    const result = resplitAudioChunk(mp3Chunk, 45)
    expect(result).toHaveLength(1)
    expect(result[0]).toBe(mp3Chunk)
  })

  it('losslessly resplits WAN-compressed MP3 chunk using originalWavBuffer and preserves shifted offsetSec', () => {
    const sr = 16000
    const rawWav = encodeWavPcm16(makeToneSamples(65, sr, 0.25), sr, 1)
    const compressedChunk: AudioChunk = {
      index: 2,
      buffer: Buffer.from('ID3-compact-mp3-payload'),
      fileName: 'system-chunk-003.mp3',
      mimeType: 'audio/mpeg',
      offsetSec: 170.5,
      durationSec: 65,
      rms: 0.2,
      originalWavBuffer: rawWav
    }

    const subChunks = resplitAudioChunk(compressedChunk, 30)
    expect(subChunks.length).toBeGreaterThanOrEqual(3)
    expect(subChunks[0].offsetSec).toBeCloseTo(170.5, 1)
    expect(subChunks[0].fileName).toBe('system-chunk-003-part-chunk-001.wav')
    expect(subChunks[0].fileName).not.toContain('.mp3')
    for (const sub of subChunks) {
      expect(sub.mimeType).toBe('audio/wav')
      expect(sub.durationSec).toBeLessThanOrEqual(30)
      expect(parseWavBuffer(sub.buffer).durationSec).toBeLessThanOrEqual(30)
    }
  })
})

describe('decodeAudioFileToWavBuffer & decodeWithFfmpeg', () => {
  it('reads .wav files directly without invoking ffmpeg or fallback', async () => {
    const dir = makeTempDir()
    const wavPath = join(dir, '测试会议 (2026) 录音.wav')
    const wavBuf = encodeWavPcm16(makeToneSamples(2, 16000, 0.2), 16000, 1)
    writeFileSync(wavPath, wavBuf)

    const fallback = vi.fn(async () => null)
    const decoded = await decodeAudioFileToWavBuffer(wavPath, {
      decodeFallback: fallback,
      ffmpegPath: ''
    })
    expect(decoded).not.toBeNull()
    expect(decoded!.equals(wavBuf)).toBe(true)
    expect(fallback).not.toHaveBeenCalled()
  })

  it('uses mocked fallback decoder when ffmpeg is unavailable or fails (including Windows-style/CJK paths)', async () => {
    const expectedWav = encodeWavPcm16(makeToneSamples(5, 16000, 0.25), 16000, 1)
    const winPath = 'C:\\Users\\张三\\Documents\\Meeting (2026-12-29)\\季度评审 录音.m4a'

    const fallback = vi.fn(async (p: string) => {
      expect(p).toBe(winPath)
      // Also test Uint8Array return value (as received across Electron IPC)
      return Buffer.from(new Uint8Array(expectedWav))
    })

    // Case 1: ffmpeg disabled (empty path -> simulates Windows machine without ffmpeg)
    const decoded1 = await decodeAudioFileToWavBuffer(winPath, {
      decodeFallback: fallback,
      ffmpegPath: ''
    })
    expect(decoded1).not.toBeNull()
    expect(parseWavBuffer(decoded1!).durationSec).toBeCloseTo(5, 2)
    expect(fallback).toHaveBeenCalledTimes(1)

    // Case 2: ffmpeg binary path fails (nonexistent binary) -> falls back gracefully
    const decoded2 = await decodeAudioFileToWavBuffer(winPath, {
      decodeFallback: fallback,
      ffmpegPath: join(makeTempDir(), 'missing-ffmpeg-binary')
    })
    expect(decoded2).not.toBeNull()
    expect(fallback).toHaveBeenCalledTimes(2)
  })

  it('returns null (never throws) when both ffmpeg and fallback fail or return invalid bytes', async () => {
    const dir = makeTempDir()
    const fakeMp3 = join(dir, 'corrupt.mp3')
    writeFileSync(fakeMp3, Buffer.from('not-a-valid-mp3'))

    // No fallback + missing ffmpeg
    const res1 = await decodeAudioFileToWavBuffer(fakeMp3, { ffmpegPath: '' })
    expect(res1).toBeNull()

    // Fallback throws
    const res2 = await decodeAudioFileToWavBuffer(fakeMp3, {
      ffmpegPath: '',
      decodeFallback: async () => {
        throw new Error('Web Audio decodeAudioData failed')
      }
    })
    expect(res2).toBeNull()

    // Fallback returns non-WAV garbage bytes
    const res3 = await decodeAudioFileToWavBuffer(fakeMp3, {
      ffmpegPath: '',
      decodeFallback: async () => Buffer.from('not-a-wav-file')
    })
    expect(res3).toBeNull()
  })

  it('respects AbortSignal immediately and does not invoke fallback after abort', async () => {
    const controller = new AbortController()
    controller.abort()

    await expect(
      decodeWithFfmpeg('/some/file.mp3', controller.signal, '/nonexistent/ffmpeg')
    ).rejects.toMatchObject({ name: 'AbortError' })

    const fallback = vi.fn(async () => encodeWavPcm16(makeToneSamples(2, 16000), 16000, 1))
    const decoded = await decodeAudioFileToWavBuffer('/some/file.mp3', {
      signal: controller.signal,
      decodeFallback: fallback,
      ffmpegPath: ''
    })
    expect(decoded).toBeNull()
    expect(fallback).not.toHaveBeenCalled()
  })

  it.skipIf(process.platform === 'win32')(
    'passes spaces/CJK/parentheses verbatim via execFile, kills child on AbortSignal, and cleans temp WAV',
    async () => {
      const dir = makeTempDir()
      const argsCapturePath = join(dir, 'captured-args.json')
      const trickyInputPath = join(dir, '项目周会 (2026) 客户沟通 & 录音.m4a')
      writeFileSync(trickyInputPath, Buffer.from('dummy-input'))

      // 1. Mock ffmpeg that writes a valid WAV to its last argument and records argv
      const sampleWav = encodeWavPcm16(makeToneSamples(3, 16000, 0.25), 16000, 1)
      const sampleWavHex = sampleWav.toString('hex')
      const mockFfmpegOk = createMockNodeExecutable(
        dir,
        'mock-ffmpeg-ok',
        `
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('-version')) {
  process.stdout.write('ffmpeg version mock\\n');
  process.exit(0);
}
fs.writeFileSync(${JSON.stringify(argsCapturePath)}, JSON.stringify(args), 'utf8');
const outPath = args[args.length - 1];
fs.writeFileSync(outPath, Buffer.from(${JSON.stringify(sampleWavHex)}, 'hex'));
`
      )

      // Also verify findFfmpegBinary respects FFMPEG_PATH
      process.env.FFMPEG_PATH = mockFfmpegOk
      resetFfmpegBinaryCache()
      expect(findFfmpegBinary()).toBe(mockFfmpegOk)

      const decoded = await decodeWithFfmpeg(trickyInputPath)
      expect(parseWavBuffer(decoded).durationSec).toBeCloseTo(3, 2)

      const capturedArgs = JSON.parse(
        await import('node:fs').then((m) => m.readFileSync(argsCapturePath, 'utf8'))
      ) as string[]
      expect(capturedArgs).toContain('-nostdin')
      expect(capturedArgs).toContain('-i')
      expect(capturedArgs[capturedArgs.indexOf('-i') + 1]).toBe(trickyInputPath)
      const tmpOutPath = capturedArgs[capturedArgs.length - 1]
      expect(tmpOutPath.endsWith('.wav')).toBe(true)
      // Temp file must be cleaned up in finally
      expect(existsSync(tmpOutPath)).toBe(false)

      // 2. Mock hanging ffmpeg killed promptly on AbortSignal
      const mockFfmpegSlow = createMockNodeExecutable(
        dir,
        'mock-ffmpeg-slow',
        `
setInterval(() => {}, 1000);
`
      )
      const abortController = new AbortController()
      const startedAt = Date.now()
      const slowPromise = decodeWithFfmpeg(trickyInputPath, abortController.signal, mockFfmpegSlow)
      setTimeout(() => abortController.abort(), 80)

      await expect(slowPromise).rejects.toMatchObject({ name: 'AbortError' })
      expect(Date.now() - startedAt).toBeLessThan(3000)

      // 3. Mock failing ffmpeg returns stderr detail
      const mockFfmpegFail = createMockNodeExecutable(
        dir,
        'mock-ffmpeg-fail',
        `
process.stderr.write('Invalid data found when processing input\\n');
process.exit(1);
`
      )
      await expect(
        decodeWithFfmpeg(trickyInputPath, undefined, mockFfmpegFail)
      ).rejects.toThrow(/Invalid data found/)
    }
  )

  it('decodes a real non-WAV audio file with spaces & CJK filename when system ffmpeg is available', async () => {
    resetFfmpegBinaryCache()
    const sysFfmpeg = findFfmpegBinary()
    if (!sysFfmpeg) {
      return
    }

    const dir = makeTempDir()
    const srcWavPath = join(dir, 'source.wav')
    const oggPath = join(dir, '测试 会议 (2026) 语音.ogg')
    writeFileSync(srcWavPath, encodeWavPcm16(makeToneSamples(4, 16000, 0.25), 16000, 1))

    // Encode a real OGG file via ffmpeg
    const { execFileSync } = await import('node:child_process')
    try {
      execFileSync(
        sysFfmpeg,
        ['-nostdin', '-loglevel', 'error', '-y', '-i', srcWavPath, '-c:a', 'libvorbis', oggPath],
        { windowsHide: true, timeout: 15_000 }
      )
    } catch {
      // Skip if system ffmpeg lacks libvorbis encoder
      return
    }

    const beforeTmpCount = readdirSync(tmpdir()).filter((f) =>
      f.startsWith('meeting-relay-decode-')
    ).length

    const decoded = await decodeAudioFileToWavBuffer(oggPath)
    expect(decoded).not.toBeNull()
    const parsed = parseWavBuffer(decoded!)
    expect(parsed.sampleRate).toBe(16000)
    expect(parsed.channels).toBe(1)
    expect(parsed.bitsPerSample).toBe(16)
    expect(parsed.durationSec).toBeGreaterThan(3.5)
    expect(parsed.durationSec).toBeLessThan(4.5)

    const afterTmpCount = readdirSync(tmpdir()).filter((f) =>
      f.startsWith('meeting-relay-decode-')
    ).length
    expect(afterTmpCount).toBe(beforeTmpCount)
  })
})

describe('prepareAudioChunksAsync & backward-compatible prepareAudioChunks', () => {
  it('decodes non-WAV via fallback and strictly chunks decoded audio <= targetChunkSec', async () => {
    const dir = makeTempDir()
    const mp3Path = join(dir, '客户访谈 (中文 2026).mp3')
    writeFileSync(mp3Path, Buffer.from('ID3-fake-mp3-content'))

    // Fallback simulates Web Audio decoding a 130s MP3 into a 16kHz mono PCM16 WAV
    const decoded130sWav = encodeWavPcm16(makeToneSamples(130, 16000, 0.22), 16000, 1)
    const fallback = vi.fn(async () => decoded130sWav)

    const chunks = await prepareAudioChunksAsync(mp3Path, {
      targetChunkSec: 50,
      fileNamePrefix: 'system',
      ffmpegPath: '',
      decodeFallback: fallback
    })

    expect(fallback).toHaveBeenCalledTimes(1)
    expect(chunks.length).toBeGreaterThanOrEqual(3)
    for (const chunk of chunks) {
      expect(chunk.mimeType).toBe('audio/wav')
      expect(chunk.fileName.endsWith('.wav')).toBe(true)
      expect(chunk.durationSec).toBeLessThanOrEqual(50)
      expect(parseWavBuffer(chunk.buffer).durationSec).toBeLessThanOrEqual(50)
    }
  })

  it('gracefully falls back to single raw file chunk when both ffmpeg and fallback fail', async () => {
    const dir = makeTempDir()
    const m4aPath = join(dir, 'voice-memo.m4a')
    const rawBytes = Buffer.from('raw-m4a-payload')
    writeFileSync(m4aPath, rawBytes)

    const chunks = await prepareAudioChunksAsync(m4aPath, {
      targetChunkSec: 85,
      ffmpegPath: ''
    })

    expect(chunks).toHaveLength(1)
    expect(chunks[0].mimeType).toBe('audio/mp4')
    expect(chunks[0].fileName).toBe('voice-memo.m4a')
    expect(chunks[0].buffer.equals(rawBytes)).toBe(true)
    expect(chunks[0].offsetSec).toBe(0)

    // Synchronous prepareAudioChunks remains backward compatible
    const syncChunks = prepareAudioChunks(m4aPath, { targetChunkSec: 85 })
    expect(syncChunks).toHaveLength(1)
    expect(syncChunks[0].mimeType).toBe('audio/mp4')
    expect(syncChunks[0].buffer.equals(rawBytes)).toBe(true)
  })

  it('throws AbortError when AbortSignal is aborted during prepareAudioChunksAsync', async () => {
    const dir = makeTempDir()
    const mp3Path = join(dir, 'long.mp3')
    writeFileSync(mp3Path, Buffer.from('fake-mp3'))

    const controller = new AbortController()
    controller.abort()

    await expect(
      prepareAudioChunksAsync(mp3Path, {
        signal: controller.signal,
        ffmpegPath: ''
      })
    ).rejects.toMatchObject({ name: 'AbortError' })
  })
})

describe('compressWavChunkToMp3 (WAN upload compression)', () => {
  it('returns null safely when ffmpeg is absent, input is invalid, or signal is aborted', async () => {
    const wav = encodeWavPcm16(makeToneSamples(2, 16000, 0.2), 16000, 1)

    // Missing ffmpeg binary
    expect(await compressWavChunkToMp3(wav, { ffmpegPath: '' })).toBeNull()
    expect(
      await compressWavChunkToMp3(wav, { ffmpegPath: join(makeTempDir(), 'no-such-ffmpeg') })
    ).toBeNull()

    // Invalid non-WAV buffer
    expect(await compressWavChunkToMp3(Buffer.from('not-wav'), { ffmpegPath: '' })).toBeNull()

    // Aborted signal
    const controller = new AbortController()
    controller.abort()
    expect(await compressWavChunkToMp3(wav, { signal: controller.signal })).toBeNull()
  })

  it.skipIf(process.platform === 'win32')(
    'invokes ffmpeg with execFile libmp3lame 48k mono args, handles failure cleanly, and cleans temp files',
    async () => {
      const dir = makeTempDir()
      const argsCapturePath = join(dir, 'mp3-args.json')
      const wav = encodeWavPcm16(makeToneSamples(3, 16000, 0.2), 16000, 1)
      const fakeMp3Hex = Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00fake-mp3-frames').toString('hex')

      const mockFfmpegOk = createMockNodeExecutable(
        dir,
        'mock-ffmpeg-mp3',
        `
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(argsCapturePath)}, JSON.stringify(args), 'utf8');
const outPath = args[args.length - 1];
fs.writeFileSync(outPath, Buffer.from(${JSON.stringify(fakeMp3Hex)}, 'hex'));
`
      )

      const mp3Buf = await compressWavChunkToMp3(wav, {
        ffmpegPath: mockFfmpegOk,
        bitrateKbps: 48
      })
      expect(mp3Buf).not.toBeNull()
      expect(mp3Buf!.toString('ascii', 0, 3)).toBe('ID3')

      const capturedArgs = JSON.parse(
        await import('node:fs').then((m) => m.readFileSync(argsCapturePath, 'utf8'))
      ) as string[]
      expect(capturedArgs).toContain('-nostdin')
      expect(capturedArgs).toContain('libmp3lame')
      expect(capturedArgs).toContain('48k')
      expect(capturedArgs).toContain('16000')
      const tmpInPath = capturedArgs[capturedArgs.indexOf('-i') + 1]
      const tmpOutPath = capturedArgs[capturedArgs.length - 1]
      expect(existsSync(tmpInPath)).toBe(false)
      expect(existsSync(tmpOutPath)).toBe(false)

      // Failing ffmpeg (e.g. missing libmp3lame) returns null gracefully and cleans temp files
      const mockFfmpegNoLame = createMockNodeExecutable(
        dir,
        'mock-ffmpeg-nolame',
        `
process.stderr.write("Unknown encoder 'libmp3lame'\\n");
process.exit(1);
`
      )
      expect(await compressWavChunkToMp3(wav, { ffmpegPath: mockFfmpegNoLame })).toBeNull()
    }
  )

  it('compresses a real 20s WAV chunk to compact ~48kbps MP3 when system ffmpeg supports libmp3lame', async () => {
    resetFfmpegBinaryCache()
    const sysFfmpeg = findFfmpegBinary()
    if (!sysFfmpeg) {
      return
    }

    const wav20s = encodeWavPcm16(makeToneSamples(20, 16000, 0.25), 16000, 1)
    expect(wav20s.length).toBeGreaterThan(600 * 1024)

    const beforeTmpCount = readdirSync(tmpdir()).filter((f) =>
      f.startsWith('meeting-relay-mp3-')
    ).length

    const mp3 = await compressWavChunkToMp3(wav20s, { bitrateKbps: 48 })
    const afterTmpCount = readdirSync(tmpdir()).filter((f) =>
      f.startsWith('meeting-relay-mp3-')
    ).length
    expect(afterTmpCount).toBe(beforeTmpCount)

    if (!mp3) {
      // System ffmpeg built without libmp3lame — fallback returns null safely
      return
    }
    // 20s at 48kbps MP3 is ~120 KB vs ~640 KB PCM16 WAV (> 4x smaller)
    expect(mp3.length).toBeLessThan(wav20s.length / 4)
  })
})
