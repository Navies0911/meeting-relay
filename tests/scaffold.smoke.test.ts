import { describe, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import {
  AI_PROVIDER_PRESETS,
  ASR_PROVIDER_PRESETS,
  BUILT_IN_SUMMARY_TEMPLATES,
  createDefaultConfig,
  MEETING_APP_PRESETS
} from '@shared/presets'
import { IPC_CHANNELS } from '@shared/ipc'
import { getMeetingStatusLabel, t } from '@shared/i18n'

describe('Meeting Relay scaffold & shared contracts smoke test', () => {
  it('creates a valid default AppConfig with all built-in meeting app rules', () => {
    const cfg = createDefaultConfig()
    expect(cfg.recordingMode).toBe('ask')
    expect(cfg.locale).toBe('zh-CN')
    expect(cfg.theme).toBe('light')
    expect(cfg.asr.chunkSeconds).toBeGreaterThanOrEqual(60)
    expect(cfg.ai.defaultTemplateId).toBe('auto')

    for (const preset of MEETING_APP_PRESETS) {
      expect(cfg.detection.appRules[preset.id]).toBeDefined()
      expect(cfg.detection.appRules[preset.id].enabled).toBe(true)
    }
  })

  it('ships required ASR presets, AI presets, and 4 built-in summary templates', () => {
    expect(ASR_PROVIDER_PRESETS.map((p) => p.id)).toEqual(
      expect.arrayContaining([
        'openai-whisper',
        'openai-gpt4o-transcribe',
        'groq-whisper',
        'siliconflow-sensevoice',
        'local-whisper',
        'custom'
      ])
    )
    expect(AI_PROVIDER_PRESETS.map((p) => p.id)).toEqual(
      expect.arrayContaining([
        'deepseek',
        'qwen',
        'zhipu',
        'moonshot',
        'openai',
        'anthropic',
        'openrouter',
        'ollama',
        'custom'
      ])
    )
    expect(BUILT_IN_SUMMARY_TEMPLATES).toHaveLength(4)
    expect(BUILT_IN_SUMMARY_TEMPLATES[0].id).toBe('general-meeting')
    expect(IPC_CHANNELS.MEETINGS_SEARCH).toBe('meetings:search')
  })

  it('provides zh-CN and en-US i18n lookup with interpolation', () => {
    expect(t('zh-CN', 'banner.detectedSubtitle', { appName: '飞书' })).toContain('飞书')
    expect(t('en-US', 'banner.detectedSubtitle', { appName: 'Feishu' })).toContain('Feishu')
    expect(getMeetingStatusLabel('zh-CN', 'completed')).toBe('已完成')
    expect(getMeetingStatusLabel('en-US', 'completed')).toBe('Completed')
  })

  it('supports SQLite WAL + FTS5 trigram for Chinese and English substring search', () => {
    const db = new DatabaseSync(':memory:')
    db.exec("CREATE VIRTUAL TABLE docs_fts USING fts5(title, body, tokenize='trigram');")
    const insert = db.prepare('INSERT INTO docs_fts (title, body) VALUES (?, ?)')
    insert.run('飞书商务客户对接会议', '讨论年度采购协议与私有化部署SLA条款')
    insert.run('Zoom Q4 Review', 'Enterprise rollout for Ubuntu 22.04 workstations')

    const cnHits = db
      .prepare('SELECT title FROM docs_fts WHERE docs_fts MATCH ?')
      .all('"私有化"') as Array<{ title: string }>
    const enHits = db
      .prepare('SELECT title FROM docs_fts WHERE docs_fts MATCH ?')
      .all('"Ubuntu"') as Array<{ title: string }>

    expect(cnHits).toHaveLength(1)
    expect(cnHits[0].title).toBe('飞书商务客户对接会议')
    expect(enHits).toHaveLength(1)
    expect(enHits[0].title).toBe('Zoom Q4 Review')
    db.close()
  })
})
