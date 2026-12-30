import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ASR_PROVIDER_PRESETS,
  CURRENT_CONFIG_VERSION,
  DEFAULT_ASR_CHUNK_SECONDS,
  createDefaultConfig,
  getAsrPreset
} from '@shared/presets'
import { encodeWavPcm16 } from '../pipeline/wav-chunker'
import {
  ConfigStore,
  CorpusService,
  MeetingDatabase,
  MeetingRepo,
  SecretStore,
  TemplateService,
  buildAudioFileName,
  buildMeetingDirPath,
  computeWavPeaks,
  formatMeetingTitleWithDateTime,
  formatTagFilePrefix,
  formatTaggedFileNameBase,
  inspectAudioFile,
  resolveDefaultStorageRoot,
  resolveStorageRoot,
  sanitizeFileNameBase,
  sanitizeTagForFileName,
  slugifyForPath,
  stripLeadingDateTimePrefix,
  stripLeadingTagPrefixes,
  type SafeStorageAdapter
} from './index'

const tempDirs: string[] = []

function makeTempDir(prefix = 'meeting-relay-storage-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // Best-effort temp cleanup
    }
  }
})

describe('Storage paths & ConfigStore', () => {
  it('resolves OS defaults and honors MEETING_RELAY_DATA_DIR and configured storageRoot', () => {
    expect(
      resolveDefaultStorageRoot({
        platform: 'win32',
        env: { APPDATA: 'C:\\Users\\Alice\\AppData\\Roaming' },
        homeDir: 'C:\\Users\\Alice'
      })
    ).toContain('MeetingRelay')

    expect(
      resolveDefaultStorageRoot({
        platform: 'linux',
        env: {},
        homeDir: '/home/alice'
      }).replace(/\\/g, '/')
    ).toBe('/home/alice/.local/share/meeting-relay')

    const envRoot = resolveDefaultStorageRoot({
      platform: 'linux',
      env: { MEETING_RELAY_DATA_DIR: '/custom/mr-data' },
      homeDir: '/home/alice'
    })
    expect(envRoot.replace(/\\/g, '/')).toContain('/custom/mr-data')

    const savedRoot = resolveStorageRoot('/saved/mr-root', {
      platform: 'linux',
      env: {},
      homeDir: '/home/alice'
    })
    expect(savedRoot.replace(/\\/g, '/')).toContain('/saved/mr-root')

    expect(slugifyForPath('飞书：客户/报价*讨论?')).toBe('飞书-客户-报价-讨论')
    expect(slugifyForPath('CON')).toBe('meeting')
    expect(sanitizeFileNameBase('2026-12-20 09:05 客户/报价*讨论?')).toBe('2026-12-20 09-05 客户 报价 讨论')
    expect(stripLeadingDateTimePrefix('2026-12-20 09:05 客户报价对齐')).toBe('客户报价对齐')
    expect(formatMeetingTitleWithDateTime('2026-12-20T09:05:00', '2026-12-20 09:05 飞书方案会')).toBe(
      '2026-12-20 09:05 飞书方案会'
    )
    expect(buildAudioFileName('2026-12-20 09:05 飞书方案会', 'mic', '.wav')).toBe(
      '2026-12-20 09-05 飞书方案会_mic.wav'
    )
    expect(buildAudioFileName('2026-12-20 09:05 飞书方案会', 'imported', '.mp3')).toBe(
      '2026-12-20 09-05 飞书方案会.mp3'
    )

    const dirPath = buildMeetingDirPath('/data', '2026-12-20T09:05:00', '飞书会议', 'a1b2c3d4-9999')
    expect(dirPath.replace(/\\/g, '/')).toMatch(/\/meetings\/2026-12-20\/2026-12-20 09-05 飞书会议$/)

    // Tag filename prefix helpers (scope first, then Chinese Pinyin order, 内部↔外部 mutually exclusive)
    expect(sanitizeTagForFileName('星云/科技:【测试】')).toBe('星云 科技 测试')
    expect(formatTagFilePrefix(['内部', '星云科技', '内部'])).toBe('【内部】【星云科技】')
    expect(formatTagFilePrefix(['星动纪元', '测试', '外部', '内部', '售后'])).toBe(
      '【内部】【测试】【售后】'
    )
    expect(stripLeadingTagPrefixes('【内部】【客户】2026-12-20 09:05 周会')).toBe('2026-12-20 09:05 周会')
    expect(
      formatTaggedFileNameBase('2026-12-20T09:05:00', '【外部】 2026-12-20 09:05 周会', ['内部'])
    ).toBe('【内部】2026-12-20 09-05 周会')
    const taggedDir = buildMeetingDirPath('/data', '2026-12-20T09:05:00', '周会', 'id1', [
      '星云科技',
      '内部'
    ])
    expect(taggedDir.replace(/\\/g, '/')).toMatch(
      /\/meetings\/2026-12-20\/【内部】【星云科技】2026-12-20 09-05 周会$/
    )
  })

  it('persists config.json atomically with deep merge, numeric clamps, Gemini protocol & reset', () => {
    const root = makeTempDir()
    const store = new ConfigStore({ dataRoot: root })

    const updated = store.update({
      recordingMode: 'auto',
      detection: {
        stopDebounceSec: 999, // clamps to 120
        silenceAutoStopMinutes: 1, // clamps to 3
        appRules: {
          wechat: { action: 'auto' }
        },
        customProcessNames: ['slack.exe', 'SLACK.EXE', '  discord.exe  ']
      },
      asr: {
        provider: 'google-gemini',
        protocol: 'gemini',
        model: 'gemini-transcribe-1',
        enableDiarization: true,
        chunkSeconds: 10, // clamps to 15
        customHeaders: { 'X-Org': 'acme', '  ': 'bad' }
      },
      ai: {
        presetId: 'gemini',
        provider: 'gemini',
        model: 'gemini-3.8-flash',
        autoRenameTitle: false,
        maxTokens: 100 // clamps to 256
      }
    })

    expect(updated.recordingMode).toBe('auto')
    expect(updated.detection.stopDebounceSec).toBe(120)
    expect(updated.detection.silenceAutoStopMinutes).toBe(3)
    expect(updated.detection.appRules.wechat.action).toBe('auto')
    expect(updated.detection.appRules.feishu.enabled).toBe(true)
    expect(updated.detection.customProcessNames).toEqual(['slack.exe', 'discord.exe'])
    expect(updated.asr.provider).toBe('google-gemini')
    expect(updated.asr.protocol).toBe('gemini')
    expect(updated.asr.model).toBe('gemini-transcribe-1')
    expect(updated.asr.enableDiarization).toBe(true)
    expect(updated.asr.chunkSeconds).toBe(15)
    expect(updated.asr.customHeaders).toEqual({ 'X-Org': 'acme' })
    expect(updated.ai.provider).toBe('gemini')
    expect(updated.ai.autoRenameTitle).toBe(false)
    expect(updated.ai.maxTokens).toBe(256)
    expect('temperature' in updated.ai).toBe(false)

    // Allow disabling silence auto-stop with 0
    const zeroSilence = store.update({ detection: { silenceAutoStopMinutes: 0 } })
    expect(zeroSilence.detection.silenceAutoStopMinutes).toBe(0)

    // Legacy v1 config.json containing removed `temperature`, legacy `business-client` default, 4096 maxTokens, and 120s chunkSeconds migrates cleanly to v4
    const rawDisk = JSON.parse(readFileSync(store.getConfigPath(), 'utf8')) as Record<string, unknown>
    rawDisk.version = 1
    ;(rawDisk.ai as Record<string, unknown>).temperature = 0.7
    ;(rawDisk.ai as Record<string, unknown>).defaultTemplateId = 'business-client'
    ;(rawDisk.ai as Record<string, unknown>).maxTokens = 4096
    ;(rawDisk.asr as Record<string, unknown>).chunkSeconds = 120
    writeFileSync(store.getConfigPath(), JSON.stringify(rawDisk, null, 2))
    const reloaded = new ConfigStore({ dataRoot: root }).get()
    expect(reloaded.version).toBe(4)
    expect(reloaded.recordingMode).toBe('auto')
    expect(reloaded.detection.silenceAutoStopMinutes).toBe(0)
    expect(reloaded.ai.defaultTemplateId).toBe('auto')
    expect(reloaded.ai.maxTokens).toBe(16384)
    expect(reloaded.asr.chunkSeconds).toBe(85)
    expect(reloaded.asr.asyncMode).toBe('auto')
    expect(reloaded.asr.concurrency).toBe(0)
    expect(reloaded.integrations.feishu.enabled).toBe(false)
    expect('temperature' in reloaded.ai).toBe(false)

    // Explicit v4 user choice of 'business-client', custom maxTokens & 120s chunkSeconds is preserved across reloads
    store.reload()
    store.update({
      ai: { defaultTemplateId: 'business-client', maxTokens: 32768 },
      asr: { chunkSeconds: 120 }
    })
    const explicitReloaded = new ConfigStore({ dataRoot: root }).get()
    expect(explicitReloaded.ai.defaultTemplateId).toBe('business-client')
    expect(explicitReloaded.ai.maxTokens).toBe(32768)
    expect(explicitReloaded.asr.chunkSeconds).toBe(120)

    // Reset restores factory defaults
    const resetCfg = store.reset()
    expect(resetCfg.version).toBe(CURRENT_CONFIG_VERSION)
    expect(resetCfg.recordingMode).toBe('ask')
    expect(resetCfg.asr.protocol).toBe('auto')
    expect(resetCfg.asr.chunkSeconds).toBe(DEFAULT_ASR_CHUNK_SECONDS)
    expect(resetCfg.asr.asyncMode).toBe('auto')
    expect(resetCfg.asr.concurrency).toBe(0)
    expect(resetCfg.ai.defaultTemplateId).toBe('auto')
    expect(resetCfg.ai.maxTokens).toBe(16384)
    expect(resetCfg.ai.autoRenameTitle).toBe(true)
    expect(resetCfg.includeTimestampsInExport).toBe(false)

    // includeTimestampsInExport defaults to false for legacy configs and persists when toggled on
    const toggledOn = store.update({ includeTimestampsInExport: true })
    expect(toggledOn.includeTimestampsInExport).toBe(true)
    expect(new ConfigStore({ dataRoot: root }).get().includeTimestampsInExport).toBe(true)
    const legacyNoFlag = JSON.parse(readFileSync(store.getConfigPath(), 'utf8')) as Record<string, unknown>
    delete legacyNoFlag.includeTimestampsInExport
    writeFileSync(store.getConfigPath(), JSON.stringify(legacyNoFlag, null, 2))
    expect(new ConfigStore({ dataRoot: root }).get().includeTimestampsInExport).toBe(false)
  })

  it('migrates v1/v2/v3 configs to v4 while preserving user customizations and keeping forward-compatibility', () => {
    // 1. Real-world v3 config with custom chunkSeconds (90), protocol ('openai'), baseUrl, model & customHeaders
    const rootCustomV3 = makeTempDir()
    const customV3Path = join(rootCustomV3, 'config.json')
    writeFileSync(
      customV3Path,
      JSON.stringify(
        {
          version: 3,
          asr: {
            provider: 'custom',
            protocol: 'openai',
            baseUrl: 'https://api.io-ai.tech/v1',
            model: 'Qwen3-ASR-1.7B',
            language: 'zh',
            chunkSeconds: 90,
            customHeaders: { 'X-Gateway': 'newapi' },
            enableDiarization: false
          }
        },
        null,
        2
      )
    )
    const migratedCustomV3 = new ConfigStore({ dataRoot: rootCustomV3 }).get()
    expect(migratedCustomV3.version).toBe(4)
    expect(migratedCustomV3.asr.provider).toBe('custom')
    expect(migratedCustomV3.asr.protocol).toBe('openai')
    expect(migratedCustomV3.asr.baseUrl).toBe('https://api.io-ai.tech/v1')
    expect(migratedCustomV3.asr.model).toBe('Qwen3-ASR-1.7B')
    expect(migratedCustomV3.asr.language).toBe('zh')
    expect(migratedCustomV3.asr.chunkSeconds).toBe(90)
    expect(migratedCustomV3.asr.customHeaders).toEqual({ 'X-Gateway': 'newapi' })
    expect(migratedCustomV3.asr.enableDiarization).toBe(false)
    expect(migratedCustomV3.asr.asyncMode).toBe('auto')
    expect(migratedCustomV3.asr.concurrency).toBe(0)

    // 2. v3 config with legacy factory default chunkSeconds=120 migrates 120 -> 85
    const rootFactoryV3 = makeTempDir()
    writeFileSync(
      join(rootFactoryV3, 'config.json'),
      JSON.stringify(
        {
          version: 3,
          asr: {
            provider: 'openai-whisper',
            protocol: 'openai',
            baseUrl: 'https://api.openai.com/v1',
            model: 'whisper-1',
            chunkSeconds: 120
          }
        },
        null,
        2
      )
    )
    const migratedFactoryV3 = new ConfigStore({ dataRoot: rootFactoryV3 }).get()
    expect(migratedFactoryV3.version).toBe(4)
    expect(migratedFactoryV3.asr.chunkSeconds).toBe(85)
    expect(migratedFactoryV3.asr.protocol).toBe('openai')
    expect(migratedFactoryV3.asr.model).toBe('whisper-1')

    // 3. v2 config preserves v2 business-client choice, migrates 4096 -> 16384 and 120 -> 85, while preserving custom 60s
    const rootV2 = makeTempDir()
    writeFileSync(
      join(rootV2, 'config.json'),
      JSON.stringify(
        {
          version: 2,
          ai: { defaultTemplateId: 'business-client', maxTokens: 4096 },
          asr: { provider: 'groq-whisper', protocol: 'openai', chunkSeconds: 60 }
        },
        null,
        2
      )
    )
    const migratedV2 = new ConfigStore({ dataRoot: rootV2 }).get()
    expect(migratedV2.version).toBe(4)
    expect(migratedV2.ai.defaultTemplateId).toBe('business-client')
    expect(migratedV2.ai.maxTokens).toBe(16384)
    expect(migratedV2.asr.chunkSeconds).toBe(60)
    expect(migratedV2.asr.provider).toBe('groq-whisper')

    // 4. Legacy v1 config without protocol field infers 'gemini' for google-gemini provider
    const rootV1Gemini = makeTempDir()
    writeFileSync(
      join(rootV1Gemini, 'config.json'),
      JSON.stringify(
        {
          version: 1,
          asr: {
            provider: 'google-gemini',
            baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
            model: 'gemini-transcribe-1',
            chunkSeconds: 120
          }
        },
        null,
        2
      )
    )
    const migratedV1Gemini = new ConfigStore({ dataRoot: rootV1Gemini }).get()
    expect(migratedV1Gemini.version).toBe(4)
    expect(migratedV1Gemini.asr.protocol).toBe('gemini')
    expect(migratedV1Gemini.asr.chunkSeconds).toBe(85)

    // 5. Forward compatibility: future config version (> CURRENT_CONFIG_VERSION) with extra unknown fields & future enums
    const rootFuture = makeTempDir()
    const futurePath = join(rootFuture, 'config.json')
    const futurePayload = {
      version: 7,
      futureTopLevelFeature: { enabled: true, rollout: 'beta' },
      asr: {
        provider: 'custom',
        protocol: 'future-protocol-v9',
        baseUrl: 'https://future.example.com/v2',
        model: 'future-asr-3',
        chunkSeconds: 120,
        asyncMode: 'future-batch-mode',
        concurrency: 4,
        futureNestedOption: ['a', 'b']
      }
    }
    writeFileSync(futurePath, JSON.stringify(futurePayload, null, 2))

    const futureStore = new ConfigStore({ dataRoot: rootFuture })
    const loadedFuture = futureStore.get()
    expect(loadedFuture.version).toBe(7) // Not downgraded
    expect(loadedFuture.asr.baseUrl).toBe('https://future.example.com/v2')
    expect(loadedFuture.asr.model).toBe('future-asr-3')
    expect(loadedFuture.asr.chunkSeconds).toBe(120) // No < 4 migration applied to future version
    expect(loadedFuture.asr.protocol).toBe('auto') // Unknown enum safely falls back
    expect(loadedFuture.asr.asyncMode).toBe('auto') // Unknown enum safely falls back
    expect(loadedFuture.asr.concurrency).toBe(4)

    // Disk file was NOT needlessly rewritten on load, so unknown future fields on disk stay intact
    const rawFutureOnDisk = JSON.parse(readFileSync(futurePath, 'utf8')) as Record<string, unknown>
    expect(rawFutureOnDisk.version).toBe(7)
    expect(rawFutureOnDisk.futureTopLevelFeature).toEqual({ enabled: true, rollout: 'beta' })

    // Updating a field on a future-version config does not downgrade version
    const updatedFuture = futureStore.update({ theme: 'dark' })
    expect(updatedFuture.version).toBe(7)
    expect(updatedFuture.theme).toBe('dark')

    // 6. Corrupt non-object JSON returns clean v4 defaults without throwing
    const rootCorrupt = makeTempDir()
    writeFileSync(join(rootCorrupt, 'config.json'), '["not-an-object"]')
    const corruptLoaded = new ConfigStore({ dataRoot: rootCorrupt }).get()
    expect(corruptLoaded.version).toBe(CURRENT_CONFIG_VERSION)
    expect(corruptLoaded.asr.chunkSeconds).toBe(DEFAULT_ASR_CHUNK_SECONDS)
  })

  it('normalizes auto protocol, asyncMode, concurrency, and preserves presets compatibility', () => {
    const defaults = createDefaultConfig()
    expect(defaults.version).toBe(4)
    expect(defaults.asr.protocol).toBe('auto')
    expect(defaults.asr.chunkSeconds).toBe(85)
    expect(defaults.asr.asyncMode).toBe('auto')
    expect(defaults.asr.concurrency).toBe(0)

    const presetIds = ASR_PROVIDER_PRESETS.map((p) => p.id)
    expect(presetIds).toEqual(
      expect.arrayContaining([
        'google-gemini',
        'openai-whisper',
        'openai-gpt4o-transcribe',
        'groq-whisper',
        'siliconflow-sensevoice',
        'local-whisper',
        'custom'
      ])
    )
    const customPreset = getAsrPreset('custom')
    expect(customPreset?.protocol).toBe('auto')
    expect(customPreset?.suggestedModels).toEqual(
      expect.arrayContaining(['Qwen3-ASR-1.7B', 'whisper-1', 'gpt-4o-transcribe', 'gemini-transcribe-1'])
    )

    const root = makeTempDir()
    const store = new ConfigStore({ dataRoot: root })

    // Valid values & numeric clamps
    expect(
      store.update({ asr: { protocol: 'auto', asyncMode: 'always', concurrency: 99, chunkSeconds: 500 } })
        .asr
    ).toMatchObject({
      protocol: 'auto',
      asyncMode: 'always',
      concurrency: 6,
      chunkSeconds: 300
    })

    expect(
      store.update({ asr: { asyncMode: 'off', concurrency: -4, chunkSeconds: 5 } }).asr
    ).toMatchObject({
      asyncMode: 'off',
      concurrency: 0,
      chunkSeconds: 15
    })

    expect(
      store.update({ asr: { concurrency: 2.6 } }).asr.concurrency
    ).toBe(3)

    // Invalid enum / NaN values preserve current valid values
    const afterInvalid = store.update({
      asr: {
        protocol: 'invalid-proto' as never,
        asyncMode: 'invalid-mode' as never,
        concurrency: Number.NaN
      }
    })
    expect(afterInvalid.asr.protocol).toBe('auto')
    expect(afterInvalid.asr.asyncMode).toBe('off')
    expect(afterInvalid.asr.concurrency).toBe(3)

    // Explicit protocol='auto' on google-gemini is preserved across unrelated ASR patches
    store.update({ asr: { provider: 'google-gemini', protocol: 'auto' } })
    const afterLangPatch = store.update({ asr: { language: 'en' } })
    expect(afterLangPatch.asr.provider).toBe('google-gemini')
    expect(afterLangPatch.asr.protocol).toBe('auto')
    expect(afterLangPatch.asr.language).toBe('en')
  })
})

describe('SecretStore', () => {
  it('encrypts/decrypts secrets via AES-256-GCM fallback and never writes plaintext to disk', () => {
    const root = makeTempDir()
    const secrets = new SecretStore({ dataRoot: root, safeStorage: null })

    expect(secrets.getStatus()).toEqual({
      hasAsrApiKey: false,
      hasAiApiKey: false,
      hasFeishuAppSecret: false,
      storageBackend: 'encryptedFile'
    })

    secrets.set('asrApiKey', 'sk-test-asr-secret-12345')
    secrets.set('aiApiKey', 'sk-ant-test-secret-67890')

    expect(secrets.getStatus()).toEqual({
      hasAsrApiKey: true,
      hasAiApiKey: true,
      hasFeishuAppSecret: false,
      storageBackend: 'encryptedFile'
    })

    const rawFile = readFileSync(secrets.getSecretsPath(), 'utf8')
    expect(rawFile).not.toContain('sk-test-asr-secret-12345')
    expect(rawFile).not.toContain('sk-ant-test-secret-67890')

    // Reload fresh instance from disk
    const reloaded = new SecretStore({ dataRoot: root, safeStorage: null })
    expect(reloaded.get('asrApiKey')).toBe('sk-test-asr-secret-12345')
    expect(reloaded.get('aiApiKey')).toBe('sk-ant-test-secret-67890')

    // Tampering / swapping encrypted payload across keys fails GCM AAD verification safely
    const parsed = JSON.parse(readFileSync(secrets.getSecretsPath(), 'utf8')) as {
      version: 1
      entries: { asrApiKey: unknown; aiApiKey: unknown }
    }
    parsed.entries.asrApiKey = parsed.entries.aiApiKey
    writeFileSync(secrets.getSecretsPath(), JSON.stringify(parsed))
    const tampered = new SecretStore({ dataRoot: root, safeStorage: null })
    expect(tampered.get('asrApiKey')).toBeNull()
    expect(tampered.get('aiApiKey')).toBe('sk-ant-test-secret-67890')

    // Deleting works and setting empty string deletes
    reloaded.delete('asrApiKey')
    expect(reloaded.get('asrApiKey')).toBeNull()
    reloaded.set('aiApiKey', '   ')
    expect(reloaded.get('aiApiKey')).toBeNull()
  })

  it('uses Electron safeStorage adapter when encryption is available', () => {
    const root = makeTempDir()
    const mockAdapter: SafeStorageAdapter = {
      isEncryptionAvailable: () => true,
      encryptString: (text) => Buffer.from(`ENC:${text}`, 'utf8'),
      decryptString: (buf) => buf.toString('utf8').replace(/^ENC:/, '')
    }

    const secrets = new SecretStore({ dataRoot: root, safeStorage: mockAdapter })
    expect(secrets.getStorageBackend()).toBe('safeStorage')
    secrets.set('asrApiKey', 'sk-safe-key')
    expect(secrets.getStatus().storageBackend).toBe('safeStorage')
    expect(secrets.get('asrApiKey')).toBe('sk-safe-key')

    const copyStatus = secrets.copy('asrApiKey', 'aiApiKey')
    expect(copyStatus).toEqual({
      hasAsrApiKey: true,
      hasAiApiKey: true,
      hasFeishuAppSecret: false,
      storageBackend: 'safeStorage'
    })
    expect(secrets.get('aiApiKey')).toBe('sk-safe-key')
  })

  it('copies secrets cleanly between keys with proper re-encryption and preserves target when source is absent', () => {
    const root = makeTempDir()
    const secrets = new SecretStore({ dataRoot: root, safeStorage: null })

    secrets.set('aiApiKey', 'sk-gateway-shared-999')
    const copied = secrets.copy('aiApiKey', 'asrApiKey')
    expect(copied).toEqual({
      hasAsrApiKey: true,
      hasAiApiKey: true,
      hasFeishuAppSecret: false,
      storageBackend: 'encryptedFile'
    })

    // Fresh reload verifies AES-GCM AAD re-encryption under destination key name
    const reloaded = new SecretStore({ dataRoot: root, safeStorage: null })
    expect(reloaded.get('asrApiKey')).toBe('sk-gateway-shared-999')
    expect(reloaded.get('aiApiKey')).toBe('sk-gateway-shared-999')

    const rawFile = readFileSync(secrets.getSecretsPath(), 'utf8')
    expect(rawFile).not.toContain('sk-gateway-shared-999')

    // Copying from an unset source key does NOT erase an existing destination secret
    const noOpMissing = reloaded.copy('feishuAppSecret', 'asrApiKey')
    expect(noOpMissing.hasAsrApiKey).toBe(true)
    expect(reloaded.get('asrApiKey')).toBe('sk-gateway-shared-999')

    // Copying a key onto itself is a safe no-op
    const selfCopy = reloaded.copy('aiApiKey', 'aiApiKey')
    expect(selfCopy.hasAiApiKey).toBe(true)
    expect(reloaded.get('aiApiKey')).toBe('sk-gateway-shared-999')

    // Copying in the reverse direction overwrites target cleanly
    reloaded.set('asrApiKey', 'sk-new-asr-key')
    reloaded.copy('asrApiKey', 'aiApiKey')
    expect(new SecretStore({ dataRoot: root, safeStorage: null }).get('aiApiKey')).toBe(
      'sk-new-asr-key'
    )
  })
})

describe('MeetingDatabase, MeetingRepo, CorpusService & TemplateService', () => {
  it('supports 1-char, 2-char, and 3+-char Chinese & English full-text search across title/transcript/summary/notes', () => {
    const root = makeTempDir()
    const db = new MeetingDatabase(join(root, 'meeting-relay.sqlite'))
    const repo = new MeetingRepo(db, root)

    const m1 = repo.createMeeting({
      title: '飞书商务客户对接会',
      appId: 'feishu',
      appName: '飞书 / Lark',
      status: 'recorded'
    })
    repo.saveTranscript(m1.id, [
      {
        id: 'seg-1',
        startSec: 12.5,
        endSec: 18.0,
        track: 'system',
        speaker: '对方',
        text: '我们关注年度报价与私有化部署方案，特别是 Kubernetes 集群高可用。',
        rawText: '我们关注年度报价与私有化部署方案，特别是 Kubernetes 集群高可用。'
      }
    ])
    repo.saveSummary(m1.id, '## 摘要\n客户确认需要私有化部署与 SLA 保障 [02:10]。')
    repo.update(m1.id, { notesMarkdown: '重点跟进：张总下周复审合同 [05:30]。' })

    const m2 = repo.createMeeting({
      title: 'Zoom Quarterly Sync',
      appId: 'zoom',
      appName: 'Zoom',
      status: 'recorded'
    })
    repo.saveTranscript(m2.id, [
      {
        id: 'seg-1',
        startSec: 5,
        endSec: 9,
        track: 'mic',
        speaker: 'Me',
        text: 'Let us finalize Ubuntu 22.04 deployment milestones.',
        rawText: 'Let us finalize Ubuntu 22.04 deployment milestones.'
      }
    ])

    // 1-char Chinese search (LIKE fallback)
    const hit1 = repo.search('张')
    expect(hit1).toHaveLength(1)
    expect(hit1[0].meetingId).toBe(m1.id)
    expect(hit1[0].matchSource).toBe('notes')

    // 2-char Chinese search (LIKE fallback)
    const hit2 = repo.search('飞书')
    expect(hit2).toHaveLength(1)
    expect(hit2[0].meetingId).toBe(m1.id)
    expect(hit2[0].matchSource).toBe('title')

    const hitQuote = repo.search('报价')
    expect(hitQuote).toHaveLength(1)
    expect(hitQuote[0].matchSource).toBe('transcript')
    expect(hitQuote[0].segmentId).toBe('seg-1')
    expect(hitQuote[0].startSec).toBe(12.5)

    // 3+-char Chinese search (FTS5 trigram)
    const hit3 = repo.search('私有化部署')
    expect(hit3).toHaveLength(1)
    expect(hit3[0].meetingId).toBe(m1.id)

    // English search with special chars (FTS5 safe quoting)
    const hitEn = repo.search('Ubuntu 22.04')
    expect(hitEn).toHaveLength(1)
    expect(hitEn[0].meetingId).toBe(m2.id)

    // FTS5 special syntax / SQL LIKE metacharacters must never crash
    expect(() => repo.search('"quoted" (OR) -test*')).not.toThrow()
    expect(() => repo.search('%_\\')).not.toThrow()

    // Search snippets strip light Markdown and keep late matches near the front (~16 chars before)
    const mMd = repo.createMeeting({
      title: '数据库架构评审',
      appId: 'feishu',
      appName: '飞书 / Lark',
      status: 'completed'
    })
    repo.saveSummary(
      mMd.id,
      [
        '## 一、会议摘要',
        '本次会议充分讨论了核心交易系统的国产化替代路径、双活容灾架构、历史数据迁移窗口与成本预算。',
        '## 二、关键决策',
        '| 事项 | 负责人 | 截止时间 |',
        '| --- | --- | --- |',
        '| 完成 **OceanBase** `4.x` 集群压测与报价 | 张三 | 下周五 |'
      ].join('\n')
    )
    const obHits = repo.search('OceanBase')
    expect(obHits).toHaveLength(1)
    expect(obHits[0].snippet).toContain('OceanBase')
    expect(obHits[0].snippet).not.toMatch(/(\*\*|__|`|##|\|)/)
    expect(obHits[0].snippet.indexOf('OceanBase')).toBeLessThanOrEqual(24)
    repo.delete(mMd.id)

    // Non-WAV import & fallback peaks: DB stores clean title, disk files keep timestamped base
    const srcMp3 = join(root, '【内部】2026-12-23 10-53 客户语音备忘.mp3')
    writeFileSync(srcMp3, Buffer.alloc(32000, 0xaa))
    const importedMp3 = repo.importAudio({ filePath: srcMp3 })
    expect(importedMp3.title).toBe('客户语音备忘')
    expect(importedMp3.dirPath.replace(/\\/g, '/')).toMatch(/\d{4}-\d{2}-\d{2} \d{2}-\d{2} 客户语音备忘$/)
    expect(importedMp3.hasSystemAudio).toBe(true)
    expect(importedMp3.durationSec).toBeGreaterThan(0)
    const mp3AudioPath = repo.getAudioFilePath(importedMp3.id, 'system')
    expect(mp3AudioPath!.replace(/\\/g, '/')).toMatch(/\d{4}-\d{2}-\d{2} \d{2}-\d{2} 客户语音备忘\.mp3$/)
    const mp3Peaks = repo.getAudioPeaks(importedMp3.id, 'system', 24)
    expect(mp3Peaks).toHaveLength(24)
    expect(mp3Peaks.every((p) => p >= 0 && p <= 1)).toBe(true)
    repo.delete(importedMp3.id)

    // Export Markdown & deleteAudio preserve text while removing audio
    const wavSamples = new Float32Array(16000)
    for (let i = 0; i < wavSamples.length; i++) {
      wavSamples[i] = Math.sin((2 * Math.PI * 440 * i) / 16000) * 0.5
    }
    const micPath = join(m1.dirPath, 'mic.wav')
    writeFileSync(micPath, encodeWavPcm16(wavSamples, 16000, 1))
    repo.refreshAudioMetadata(m1.id)

    const peaks = computeWavPeaks(micPath, 32)
    expect(peaks).toHaveLength(32)
    expect(Math.max(...peaks)).toBeGreaterThan(0.9)

    const exportOut = join(root, 'export.md')
    const expRes = repo.exportMarkdown({ meetingId: m1.id, outputPath: exportOut })
    expect(expRes.ok).toBe(true)
    const md = readFileSync(exportOut, 'utf8')
    expect(md).toContain('# 飞书商务客户对接会')
    expect(md).toContain('私有化部署与 SLA 保障。')
    expect(md).toContain('重点跟进：张总下周复审合同。')
    // Exported Markdown strips inline audio jump timestamps by default
    expect(md).not.toContain('[02:10]')
    expect(md).not.toContain('[05:30]')
    // Exported Markdown must NOT include raw transcript content by default
    expect(md).not.toContain('对话转写记录')
    expect(md).not.toContain('[00:12] **对方**')
    expect(md).not.toContain('Kubernetes 集群高可用')

    // Explicit includeTimestamps: true preserves summary/notes/transcript timestamps; false strips transcript timestamps too
    const mdWithTs = repo.buildExportMarkdown({
      meetingId: m1.id,
      includeTranscript: true,
      includeTimestamps: true
    })
    expect(mdWithTs).toContain('[02:10]')
    expect(mdWithTs).toContain('[05:30]')
    expect(mdWithTs).toContain('[00:12] **对方**:')

    const mdTranscriptNoTs = repo.buildExportMarkdown({
      meetingId: m1.id,
      includeTranscript: true,
      includeTimestamps: false
    })
    expect(mdTranscriptNoTs).not.toContain('[02:10]')
    expect(mdTranscriptNoTs).not.toContain('[00:12]')
    expect(mdTranscriptNoTs).toContain('**对方**:')

    // Local archival transcript.md keeps timestamps intact
    expect(readFileSync(join(m1.dirPath, 'transcript.md'), 'utf8')).toContain('[00:12] **对方**:')

    // Renaming meeting title stores clean topic in DB and synchronizes timestamped folder/audio on disk
    const renamedDetail = repo.renameMeetingWithFiles(m1.id, '2026-12-21 14:30 华东客户私有化报价评审')
    expect(renamedDetail.title).toBe('华东客户私有化报价评审')
    expect(renamedDetail.dirPath.replace(/\\/g, '/')).toMatch(
      /\/meetings\/\d{4}-\d{2}-\d{2}\/\d{4}-\d{2}-\d{2} \d{2}-\d{2} 华东客户私有化报价评审$/
    )
    const renamedMicPath = repo.getAudioFilePath(m1.id, 'mic')
    expect(renamedMicPath).toBeTruthy()
    expect(renamedMicPath!.replace(/\\/g, '/')).toMatch(/华东客户私有化报价评审_mic\.wav$/)
    expect(existsSync(renamedMicPath!)).toBe(true)

    // Attaching unsorted/conflicting tags normalizes them (内部↔外部 exclusive, scope first, then pinyin)
    // and prefixes folder & audio filenames with sorted 【标签】 AND makes tags searchable
    const taggedDetail = repo.update(m1.id, { tags: ['星云科技', '外部', '测试', '内部'] })
    expect(taggedDetail.tags).toEqual(['内部', '测试', '星云科技'])
    expect(taggedDetail.dirPath.replace(/\\/g, '/')).toMatch(
      /\/meetings\/\d{4}-\d{2}-\d{2}\/【内部】【测试】【星云科技】\d{4}-\d{2}-\d{2} \d{2}-\d{2} 华东客户私有化报价评审$/
    )
    const taggedMicPath = repo.getAudioFilePath(m1.id, 'mic')
    expect(taggedMicPath).toBeTruthy()
    expect(taggedMicPath!.replace(/\\/g, '/')).toMatch(
      /【内部】【测试】【星云科技】\d{4}-\d{2}-\d{2} \d{2}-\d{2} 华东客户私有化报价评审_mic\.wav$/
    )
    expect(existsSync(taggedMicPath!)).toBe(true)

    // Search matches 2-char Chinese tag (LIKE) and 4-char tag (FTS5)
    const tagHitShort = repo.search('内部')
    expect(tagHitShort.some((h) => h.meetingId === m1.id && h.matchSource === 'tags')).toBe(true)
    const tagHitLong = repo.search('星云科技')
    expect(tagHitLong.some((h) => h.meetingId === m1.id && h.matchSource === 'tags')).toBe(true)

    // Re-renaming title preserves existing sorted 【标签】 prefix on disk while keeping DB title clean
    const renamedWithTags = repo.renameMeetingWithFiles(m1.id, '【外部】 2026-12-21 14:30 最终报价定稿')
    expect(renamedWithTags.title).toBe('最终报价定稿')
    expect(renamedWithTags.dirPath.replace(/\\/g, '/')).toMatch(
      /【内部】【测试】【星云科技】\d{4}-\d{2}-\d{2} \d{2}-\d{2} 最终报价定稿$/
    )

    // Legacy DB row with prefixed title & unsorted tags reads cleanly and renames without duplication
    const legacyRowId = 'legacy-prefixed-row'
    const legacyMeeting = repo.createMeeting({
      id: legacyRowId,
      title: '初始标题',
      appId: 'feishu',
      appName: '飞书 / Lark',
      status: 'completed',
      startedAt: '2026-12-23T10:53:00'
    })
    db.connection
      .prepare('UPDATE meetings SET title = ?, tags_json = ? WHERE id = ?')
      .run('【内部】 2026-12-23 10:53 艾欧智能周会', JSON.stringify(['星动纪元', '内部', '测试']), legacyRowId)

    const loadedLegacy = repo.get(legacyRowId)
    expect(loadedLegacy?.title).toBe('艾欧智能周会')
    expect(loadedLegacy?.tags).toEqual(['内部', '测试', '星动纪元'])
    const updatedLegacy = repo.update(legacyRowId, { tags: ['珞石', '外部'] })
    expect(updatedLegacy.title).toBe('艾欧智能周会')
    expect(updatedLegacy.tags).toEqual(['外部', '珞石'])
    expect(updatedLegacy.dirPath.replace(/\\/g, '/')).toMatch(
      /\/meetings\/2026-12-23\/【外部】【珞石】2026-12-23 10-53 艾欧智能周会$/
    )
    expect(legacyMeeting.id).toBe(legacyRowId)
    repo.delete(legacyRowId)

    // Recording -> recorded transition synchronizes audio filenames with timestamped storage base
    const recMeeting = repo.createMeeting({
      title: '飞书会议',
      appId: 'feishu',
      appName: '飞书 / Lark',
      status: 'recording',
      startedAt: '2026-12-25T14:30:00'
    })
    writeFileSync(join(recMeeting.dirPath, '飞书会议_mic.wav'), encodeWavPcm16(wavSamples, 16000, 1))
    repo.update(recMeeting.id, { tags: ['珞石', '内部'] })
    const finalizedRec = repo.updateState(recMeeting.id, { status: 'recorded', hasMicAudio: true })
    expect(finalizedRec.title).toBe('飞书会议')
    expect(finalizedRec.dirPath.replace(/\\/g, '/')).toMatch(
      /\/meetings\/2026-12-25\/【内部】【珞石】2026-12-25 14-30 飞书会议$/
    )
    const syncedRecMic = repo.getAudioFilePath(recMeeting.id, 'mic')
    expect(syncedRecMic!.replace(/\\/g, '/')).toMatch(
      /【内部】【珞石】2026-12-25 14-30 飞书会议_mic\.wav$/
    )
    repo.delete(recMeeting.id)

    // Clearing tags cleanly removes 【标签】 prefix on disk
    const untaggedDetail = repo.update(m1.id, { tags: [] })
    expect(untaggedDetail.tags).toBeUndefined()
    expect(untaggedDetail.dirPath).not.toContain('【内部】')
    const untaggedMicPath = repo.getAudioFilePath(m1.id, 'mic')
    expect(untaggedMicPath).toBeTruthy()
    expect(untaggedMicPath!).not.toContain('【内部】')
    expect(existsSync(untaggedMicPath!)).toBe(true)

    const afterAudioDelete = repo.deleteAudio(m1.id)
    expect(afterAudioDelete.hasMicAudio).toBe(false)
    expect(afterAudioDelete.segments).toHaveLength(1)
    expect(afterAudioDelete.summaryMarkdown).toContain('SLA 保障')
    expect(existsSync(untaggedMicPath!)).toBe(false)

    // Import audio (WAV + non-WAV fallback peaks)
    const srcWav = join(root, 'external-call.wav')
    writeFileSync(srcWav, encodeWavPcm16(wavSamples, 16000, 1))
    const imported = repo.importAudio({ filePath: srcWav })
    expect(imported.hasSystemAudio).toBe(true)
    expect(imported.durationSec).toBeCloseTo(1.0, 1)

    // Retention cleanup removes old audio only
    repo.updateState(imported.id, {
      startedAt: '2020-01-01T00:00:00.000Z',
      endedAt: '2020-01-01T00:01:00.000Z'
    } as never)
    db.connection
      .prepare('UPDATE meetings SET started_at = ?, ended_at = ? WHERE id = ?')
      .run('2020-01-01T00:00:00.000Z', '2020-01-01T00:01:00.000Z', imported.id)

    const statsBefore = repo.getStorageStats()
    expect(statsBefore.totalAudioBytes).toBeGreaterThan(0)

    const retention = repo.runAudioRetention(30)
    expect(retention.cleanedMeetings).toBe(1)
    expect(retention.freedBytes).toBeGreaterThan(0)

    // Full meeting delete removes folder & DB row
    repo.delete(m2.id)
    expect(repo.get(m2.id)).toBeNull()
    expect(existsSync(m2.dirPath)).toBe(false)

    // Verify seamless migration of legacy SQLite DB whose meetings_fts lacks `tags_text`
    const legacyDbPath = join(root, 'legacy-fts.sqlite')
    const legacyDb = new MeetingDatabase(legacyDbPath)
    const legacyRepo = new MeetingRepo(legacyDb, root)
    const lm = legacyRepo.createMeeting({
      title: '旧版数据库测试会议',
      appId: 'feishu',
      appName: '飞书 / Lark',
      status: 'completed',
      tags: ['极光集团']
    })
    // Simulate legacy FTS5 table without tags_text column
    legacyDb.connection.exec('DROP TABLE meetings_fts;')
    legacyDb.connection.exec(`
      CREATE VIRTUAL TABLE meetings_fts USING fts5(
        meeting_id UNINDEXED,
        title,
        app_name,
        transcript_text,
        summary_text,
        notes_text,
        tokenize='trigram'
      );
    `)
    legacyDb.close()

    const migratedDb = new MeetingDatabase(legacyDbPath)
    const migratedHits = migratedDb.search('极光集团')
    expect(migratedHits).toHaveLength(1)
    expect(migratedHits[0].meetingId).toBe(lm.id)
    expect(migratedHits[0].matchSource).toBe('tags')
    migratedDb.close()

    db.close()
  })

  it('handles CorpusService CRUD, bulk import (text/CSV/JSON), export & injection preview', () => {
    const db = new MeetingDatabase(':memory:')
    const corpus = new CorpusService(db)

    const textRes = corpus.bulkImport({
      format: 'text',
      content: [
        '# Comment line',
        'Kubernetes | k8s, K8S, 库伯内特斯 | 容器编排平台 | 技术术语',
        '飞书 | 飞鼠, 非书 | 字节跳动协作办公平台 | 客户与工具',
        '单行词条'
      ].join('\n')
    })
    expect(textRes.added).toBe(3)
    expect(textRes.errors).toHaveLength(0)

    const csvRes = corpus.bulkImport({
      format: 'csv',
      content: [
        'term,aliases,description,category,enabled',
        'Kubernetes,"kube, k8s","Updated container platform",技术术语,true',
        'DeepSeek,"深度求索, deep seek","大模型服务商",AI,true'
      ].join('\n')
    })
    expect(csvRes.added).toBe(1)
    expect(csvRes.updated).toBe(1)

    const jsonRes = corpus.bulkImport({
      format: 'json',
      content: JSON.stringify([
        { term: 'LokalBot', aliases: ['local bot'], description: '灵感参考项目', category: '开源', enabled: false }
      ])
    })
    expect(jsonRes.added).toBe(1)

    const preview = corpus.previewInjection()
    expect(preview.enabledCount).toBe(4)
    expect(preview.asrPrompt.length).toBeLessThanOrEqual(480)
    expect(preview.asrPrompt).toContain('Kubernetes')
    expect(preview.asrPrompt).not.toContain('LokalBot')
    expect(preview.aiGlossary).toContain('- **Kubernetes** (常见误识:')
    expect(preview.aliasMap['飞鼠']).toBe('飞书')
    expect(preview.aliasMap['kube']).toBe('Kubernetes')

    const exportedCsv = corpus.exportContent('csv')
    expect(exportedCsv).toContain('term,aliases,description,category,enabled')
    expect(exportedCsv).toContain('DeepSeek')

    db.close()
  })

  it('seeds built-in summary templates, blocks deleting built-ins, and supports resetBuiltIns', () => {
    const db = new MeetingDatabase(':memory:')
    const templates = new TemplateService(db)

    const seeded = templates.list()
    expect(seeded).toHaveLength(4)
    expect(seeded[0].id).toBe('general-meeting')
    expect(seeded.every((t) => t.isBuiltIn)).toBe(true)

    expect(() => templates.delete('business-client')).toThrow(/built-in/i)

    const custom = templates.save({
      name: '技术周会模板',
      description: '研发例会专用',
      systemPrompt: '你是技术总监',
      userPromptTemplate: '整理：\n{{transcript}}'
    })
    expect(custom.isBuiltIn).toBe(false)
    expect(templates.list()).toHaveLength(5)

    // Modify a built-in template then reset
    templates.save({
      id: 'business-client',
      name: 'Modified Name',
      description: 'Modified',
      systemPrompt: 'Modified',
      userPromptTemplate: '{{transcript}}'
    })
    expect(templates.get('business-client')?.name).toBe('Modified Name')

    const reset = templates.resetBuiltIns()
    expect(reset.find((t) => t.id === 'business-client')?.name).toContain('商务客户沟通纪要')

    templates.delete(custom.id)
    expect(templates.get(custom.id)).toBeNull()

    db.close()
  })

  it('accurately parses VBR MP3 durations from Xing/Info/VBRI headers and falls back cleanly for CBR MP3', () => {
    const root = makeTempDir('meeting-relay-mp3-')

    // 1. VBR MP3 with Xing header: MPEG-1 Layer III, 48kHz stereo, first frame 64kbps, 37540 frames => exact 900.96s
    const xingBuf = Buffer.alloc(4096, 0)
    xingBuf[0] = 0xff
    xingBuf[1] = 0xfb // MPEG 1, Layer III, no CRC
    xingBuf[2] = 0x54 // 64 kbps (index 5), 48000 Hz (index 1)
    xingBuf[3] = 0x00 // Stereo -> side info 32 bytes -> Xing at offset 36
    xingBuf.write('Xing', 36, 'ascii')
    xingBuf.writeUInt32BE(0x00000001, 40) // FRAMES_FLAG
    xingBuf.writeUInt32BE(37540, 44)
    const xingPath = join(root, 'vbr-xing.mp3')
    writeFileSync(xingPath, xingBuf)
    expect(inspectAudioFile(xingPath, 'system')?.durationSec).toBeCloseTo(900.96, 2)

    // 2. VBR MP3 with ID3v2 prefix + Info header: MPEG-1 Layer III, 44.1kHz mono, 2000 frames => (2000 * 1152) / 44100 = 52.245s
    const id3PayloadSize = 128
    const frameStart = 10 + id3PayloadSize
    const infoBuf = Buffer.alloc(frameStart + 512, 0)
    infoBuf.write('ID3', 0, 'ascii')
    infoBuf[3] = 3
    infoBuf[4] = 0
    infoBuf[5] = 0
    infoBuf[6] = 0
    infoBuf[7] = 0
    infoBuf[8] = 1 // syncsafe 128
    infoBuf[9] = 0
    infoBuf[frameStart] = 0xff
    infoBuf[frameStart + 1] = 0xfb // MPEG 1, Layer III, no CRC
    infoBuf[frameStart + 2] = 0x90 // 128 kbps (index 9), 44100 Hz (index 0)
    infoBuf[frameStart + 3] = 0xc0 // Mono -> side info 17 bytes -> Info at offset frameStart + 21
    infoBuf.write('Info', frameStart + 21, 'ascii')
    infoBuf.writeUInt32BE(0x00000003, frameStart + 25) // FRAMES_FLAG | BYTES_FLAG
    infoBuf.writeUInt32BE(2000, frameStart + 29)
    const infoPath = join(root, 'vbr-info-id3.mp3')
    writeFileSync(infoPath, infoBuf)
    expect(inspectAudioFile(infoPath, 'system')?.durationSec).toBeCloseTo((2000 * 1152) / 44100, 2)

    // 3. VBR MP3 with Fraunhofer VBRI header (always at offset 36 from frame start): 44.1kHz stereo, 1000 frames => 26.122s
    const vbriBuf = Buffer.alloc(2048, 0)
    vbriBuf[0] = 0xff
    vbriBuf[1] = 0xfb
    vbriBuf[2] = 0x90 // 128 kbps, 44100 Hz
    vbriBuf[3] = 0x00 // Stereo
    vbriBuf.write('VBRI', 36, 'ascii')
    vbriBuf.writeUInt32BE(1000, 36 + 14)
    const vbriPath = join(root, 'vbr-vbri.mp3')
    writeFileSync(vbriPath, vbriBuf)
    expect(inspectAudioFile(vbriPath, 'system')?.durationSec).toBeCloseTo((1000 * 1152) / 44100, 2)

    // 4. CBR MP3 without Xing/Info/VBRI header: 128 kbps, 160,000 audio bytes => exact 10.0s
    const cbrBuf = Buffer.alloc(160_000, 0)
    cbrBuf[0] = 0xff
    cbrBuf[1] = 0xfb // MPEG 1, Layer III
    cbrBuf[2] = 0x90 // 128 kbps, 44100 Hz
    cbrBuf[3] = 0x00 // Stereo
    const cbrPath = join(root, 'cbr-128k.mp3')
    writeFileSync(cbrPath, cbrBuf)
    expect(inspectAudioFile(cbrPath, 'system')?.durationSec).toBeCloseTo(10.0, 2)
  })
})
