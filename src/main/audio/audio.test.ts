import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildParecMicArgs,
  buildParecSystemArgs,
  buildWavHeader,
  checkDiskSpace,
  computePcm16Levels,
  CrashSafeWavWriter,
  SilenceWatch
} from './index'
import {
  buildMeetingAudioUrl,
  handleMeetingAudioRequest,
  parseByteRange,
  resolveSafeMeetingAudioPath
} from '../protocol'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = join(tmpdir(), `meeting-relay-${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  mkdirSync(dir, { recursive: true })
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('CrashSafeWavWriter, Linux parec args, SilenceWatch, and Disk guard', () => {
  it('writes valid 16kHz mono PCM WAV, flushes header at 64,000 bytes, inserts gap silence, and computes RMS/Peak', () => {
    const dir = makeTempDir('wav')
    const wavPath = join(dir, 'mic.wav')
    const t0 = 1000
    const writer = new CrashSafeWavWriter(wavPath, {
      startTimeMs: t0,
      flushIntervalBytes: 64_000,
      syncToClock: true,
      gapThresholdMs: 200
    })

    // Generate 2.1s of 16kHz 16-bit PCM tone (67,200 bytes > 64,000 flush threshold)
    const sampleCount = 33_600
    const toneBuf = Buffer.alloc(sampleCount * 2)
    for (let i = 0; i < sampleCount; i++) {
      toneBuf.writeInt16LE(Math.round(Math.sin(i * 0.1) * 16384), i * 2)
    }

    const levels = writer.writePcm(toneBuf, t0 + 2100)
    expect(levels.peak).toBeGreaterThan(0.45)
    expect(levels.peak).toBeLessThanOrEqual(0.55)
    expect(levels.rms).toBeGreaterThan(0.3)

    // Mid-recording header check BEFORE close(): crash-safe header must already reflect 67,200 bytes!
    const midDisk = readFileSync(wavPath)
    expect(midDisk.toString('ascii', 0, 4)).toBe('RIFF')
    expect(midDisk.toString('ascii', 8, 12)).toBe('WAVE')
    expect(midDisk.readUInt32LE(40)).toBe(67_200)

    // Simulate a 1-second capture gap -> writer must insert silence to stay timeline-aligned
    const smallChunk = Buffer.alloc(3200) // 100ms
    writer.writePcm(smallChunk, t0 + 3200)

    const closed = writer.close()
    expect(closed.dataBytes).toBeGreaterThan(67_200 + 3200)
    expect(closed.fileSizeBytes).toBe(closed.dataBytes + 44)

    const finalDisk = readFileSync(wavPath)
    expect(finalDisk.readUInt32LE(4)).toBe(closed.dataBytes + 36)
    expect(finalDisk.readUInt32LE(40)).toBe(closed.dataBytes)
    expect(computePcm16Levels(Buffer.alloc(0))).toEqual({ rms: 0, peak: 0 })
    expect(buildWavHeader(1000).length).toBe(44)
  })

  it('builds exact parec CLI arguments for mic, per-app --monitor-stream, and @DEFAULT_MONITOR@', () => {
    expect(buildParecMicArgs('default')).toContain('--device=@DEFAULT_SOURCE@')
    expect(buildParecMicArgs('alsa_input.usb')).toContain('--device=alsa_input.usb')

    const appStream = buildParecSystemArgs({ scope: 'auto', targetSinkInputId: 42 })
    expect(appStream.effectiveScope).toBe('app')
    expect(appStream.args).toContain('--monitor-stream=42')

    const sysFallback = buildParecSystemArgs({ scope: 'system', targetSinkInputId: 42 })
    expect(sysFallback.effectiveScope).toBe('system')
    expect(sysFallback.args).toContain('--device=@DEFAULT_MONITOR@')
  })

  it('triggers SilenceWatch only after continuous silence across sliding 60s window', () => {
    const watch = new SilenceWatch({
      autoStopMinutes: 3,
      peakThreshold: 0.015,
      windowMs: 60_000,
      startTimeMs: 0
    })

    // Sound at t = 60s resets silence
    expect(watch.feed(60_000, 0.05, 0.0).shouldAutoStop).toBe(false)
    // Silent at t = 110s -> still within 60s of sound at 60s
    expect(watch.feed(110_000, 0.005, 0.002).isWindowSilent).toBe(false)
    // Silent at t = 130s -> window silent (since 60s = 70s elapsed, < 180s)
    const tick130 = watch.feed(130_000, 0.005, 0.002)
    expect(tick130.isWindowSilent).toBe(true)
    expect(tick130.shouldAutoStop).toBe(false)
    // Silent at t = 240s -> 180s (3 min) continuous silence -> triggers auto-stop!
    const tick240 = watch.feed(240_000, 0.001, 0.001)
    expect(tick240.shouldAutoStop).toBe(true)

    // Disabled when autoStopMinutes === 0
    const disabled = new SilenceWatch({ autoStopMinutes: 0, startTimeMs: 0 })
    expect(disabled.feed(10_000_000, 0, 0).shouldAutoStop).toBe(false)
  })

  it('guards free disk space via fs.statfsSync', () => {
    const dir = makeTempDir('disk')
    const okRes = checkDiskSpace(dir, 1, 'zh-CN')
    expect(okRes.ok).toBe(true)

    // Requesting an impossible 100 PB must be rejected cleanly with bilingual message
    const failRes = checkDiskSpace(dir, 100 * 1024 * 1024 * 1024, 'zh-CN')
    expect(failRes.ok).toBe(false)
    expect(failRes.errorMessage).toContain('磁盘可用空间不足')
  })
})

describe('meeting-audio:// protocol Range seeking & path traversal protection', () => {
  it('streams 206 Partial Content, 416 Range Not Satisfiable, and blocks traversal outside meetings/', async () => {
    const meetingsRoot = makeTempDir('meetings')
    const subDir = join(meetingsRoot, '2026', '12', '20-1930-feishu-abc12345')
    mkdirSync(subDir, { recursive: true })

    const wavPath = join(subDir, 'mic.wav')
    const payload = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ')
    writeFileSync(wavPath, payload)

    const audioUrl = buildMeetingAudioUrl(meetingsRoot, wavPath)
    expect(audioUrl).toBe('meeting-audio://local/2026/12/20-1930-feishu-abc12345/mic.wav')

    // Valid 206 Range request
    const rangeResp = await handleMeetingAudioRequest(
      new Request(audioUrl!, { headers: { Range: 'bytes=10-19' } }),
      meetingsRoot
    )
    expect(rangeResp.status).toBe(206)
    expect(rangeResp.headers.get('Content-Range')).toBe(`bytes 10-19/${payload.length}`)
    expect(rangeResp.headers.get('Content-Length')).toBe('10')
    expect(rangeResp.headers.get('Accept-Ranges')).toBe('bytes')
    expect(await rangeResp.text()).toBe('ABCDEFGHIJ')

    // Unsatisfiable range -> 416
    const badRangeResp = await handleMeetingAudioRequest(
      new Request(audioUrl!, { headers: { Range: 'bytes=9999-10000' } }),
      meetingsRoot
    )
    expect(badRangeResp.status).toBe(416)
    expect(parseByteRange('bytes=-5', 36)).toEqual({ status: 'valid', start: 31, end: 35 })

    // Path traversal attempts -> strictly blocked (null / 403 Forbidden)
    expect(
      resolveSafeMeetingAudioPath(meetingsRoot, 'meeting-audio://local/../../config.json')
    ).toBeNull()
    expect(
      resolveSafeMeetingAudioPath(meetingsRoot, 'meeting-audio://local/%2e%2e/secrets.enc')
    ).toBeNull()

    // Verify a secret file in the parent directory can NEVER be read via traversal URLs
    const parentSecretPath = join(meetingsRoot, '..', 'parent-secret-test.txt')
    writeFileSync(parentSecretPath, 'TOP_SECRET')
    try {
      const normalizedResp = await handleMeetingAudioRequest(
        new Request('meeting-audio://local/%2e%2e/parent-secret-test.txt'),
        meetingsRoot
      )
      expect([403, 404]).toContain(normalizedResp.status)
    } finally {
      rmSync(parentSecretPath, { force: true })
    }

    // Encoded slash / colon traversal -> 403 Forbidden
    const forbiddenResp = await handleMeetingAudioRequest(
      new Request('meeting-audio://local/2026/%2e%2e%2fsecrets.enc'),
      meetingsRoot
    )
    expect(forbiddenResp.status).toBe(403)
  })
})
