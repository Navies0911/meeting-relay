import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ConfigStore, MeetingDatabase, MeetingRepo, SecretStore } from '../storage'
import type { FetchLike } from '../pipeline'
import {
  buildFeishuInteractiveCardPayload,
  buildFeishuTaggedTitle,
  FeishuService
} from './feishu-service'

const tempDirs: string[] = []

function makeTempDir(prefix = 'meeting-relay-feishu-'): string {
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
      // ignore
    }
  }
})

describe('Feishu Integration Service (Reserved Cloud Doc + Webhook Card)', () => {
  it('returns reserved status by default and preserves 【标签】 title formatting in payloads', async () => {
    const root = makeTempDir()
    const configStore = new ConfigStore({ dataRoot: root })
    const secretStore = new SecretStore({ dataRoot: root, safeStorage: null })
    const db = new MeetingDatabase(join(root, 'meeting-relay.sqlite'))
    const repo = new MeetingRepo(db, root)

    const meeting = repo.createMeeting({
      title: '【外部】 2026-12-25 14:30 产品方案同步',
      appId: 'feishu',
      appName: '飞书 / Lark',
      status: 'completed',
      startedAt: '2026-12-25T14:30:00',
      tags: ['星云科技', '外部', '内部']
    })
    const detail = repo.saveSummary(meeting.id, '## 一、核心概览\n已完成核心里程碑对齐 [02:10]。')

    expect(detail.title).toBe('产品方案同步')
    expect(detail.tags).toEqual(['内部', '星云科技'])
    expect(buildFeishuTaggedTitle(detail)).toBe('【内部】【星云科技】2026-12-25 14:30 产品方案同步')

    // Even if passed a raw legacy prefixed title and unsorted/conflicting tags, never doubles prefixes
    expect(
      buildFeishuTaggedTitle({
        title: '【外部】 2026-12-25 14:30 产品方案同步',
        startedAt: '2026-12-25T14:30:00',
        tags: ['星动纪元', '测试', '内部', '外部']
      })
    ).toBe('【外部】【测试】【星动纪元】2026-12-25 14:30 产品方案同步')

    const card = buildFeishuInteractiveCardPayload(detail) as {
      msg_type: string
      card: { header: { title: { content: string } }; elements: Array<{ content?: string }> }
    }
    expect(card.msg_type).toBe('interactive')
    expect(card.card.header.title.content).toBe('【内部】【星云科技】2026-12-25 14:30 产品方案同步')
    expect(card.card.elements[0]?.content).toContain('【内部】 【星云科技】')
    // Default card strips inline audio jump timestamps
    const cardSummaryEl = card.card.elements.find((el) => el.content?.includes('核心里程碑对齐'))
    expect(cardSummaryEl?.content).toContain('已完成核心里程碑对齐。')
    expect(cardSummaryEl?.content).not.toContain('[02:10]')

    // Opting into includeTimestamps: true preserves inline timestamps
    const cardWithTs = buildFeishuInteractiveCardPayload(detail, { includeTimestamps: true }) as {
      card: { elements: Array<{ content?: string }> }
    }
    const cardSummaryWithTs = cardWithTs.card.elements.find((el) =>
      el.content?.includes('核心里程碑对齐')
    )
    expect(cardSummaryWithTs?.content).toContain('[02:10]')

    const service = new FeishuService({ configStore, secretStore, meetingRepo: repo })
    expect(service.getStatus()).toEqual({
      enabled: false,
      hasAppId: false,
      hasAppSecret: false,
      hasWebhookUrl: false,
      cloudDocApiReserved: true,
      defaultTarget: 'cloud-doc'
    })

    const cloudRes = await service.shareMeeting({ meetingId: meeting.id, target: 'cloud-doc' })
    expect(cloudRes.ok).toBe(false)
    expect(cloudRes.reserved).toBe(true)

    const webhookUnconfigured = await service.shareMeeting({
      meetingId: meeting.id,
      target: 'webhook-card'
    })
    expect(webhookUnconfigured.ok).toBe(false)
    expect(webhookUnconfigured.reserved).toBe(true)

    db.close()
  })

  it('pushes webhook interactive cards and supports pluggable Cloud Doc adapter when enabled', async () => {
    const root = makeTempDir()
    const configStore = new ConfigStore({ dataRoot: root })
    const secretStore = new SecretStore({ dataRoot: root, safeStorage: null })
    const db = new MeetingDatabase(join(root, 'meeting-relay.sqlite'))
    const repo = new MeetingRepo(db, root)

    const meeting = repo.createMeeting({
      title: '2026-12-25 16:00 季度复盘',
      appId: 'feishu',
      appName: '飞书 / Lark',
      status: 'completed',
      tags: ['内部']
    })
    repo.saveSummary(meeting.id, '## 一、核心概览\n达成 Q4 交付目标 [01:05]。')

    configStore.update({
      integrations: {
        feishu: {
          enabled: true,
          appId: 'cli_test123',
          defaultFolderToken: 'fldcn123',
          webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/mock-token',
          defaultTarget: 'webhook-card'
        }
      }
    })
    secretStore.set('feishuAppSecret', 'sec_test_999')

    const postedBodies: Array<Record<string, unknown>> = []
    const cloudDocBodies: string[] = []
    const mockFetch: FetchLike = async (_url, init) => {
      postedBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      return new Response(JSON.stringify({ code: 0, msg: 'success' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    }

    const service = new FeishuService({
      configStore,
      secretStore,
      meetingRepo: repo,
      fetchImpl: mockFetch,
      cloudDocAdapter: {
        createCloudDocument: async (input) => {
          expect(input.title).toContain('【内部】')
          expect(input.folderToken).toBe('fldcn123')
          cloudDocBodies.push(input.markdownBody)
          return { docUrl: 'https://feishu.cn/docx/mock123', documentId: 'mock123' }
        }
      }
    })

    // Default config (includeTimestampsInExport = false): webhook card & cloud doc strip [01:05]
    const webhookRes = await service.shareMeeting({
      meetingId: meeting.id,
      target: 'webhook-card'
    })
    expect(webhookRes.ok).toBe(true)
    expect(postedBodies[0]?.msg_type).toBe('interactive')
    expect(JSON.stringify(postedBodies[0])).not.toContain('[01:05]')
    expect(JSON.stringify(postedBodies[0])).toContain('达成 Q4 交付目标。')

    const docRes = await service.shareMeeting({
      meetingId: meeting.id,
      target: 'cloud-doc'
    })
    expect(docRes.ok).toBe(true)
    expect(docRes.docUrl).toBe('https://feishu.cn/docx/mock123')
    expect(cloudDocBodies[0]).not.toContain('[01:05]')
    expect(cloudDocBodies[0]).toContain('达成 Q4 交付目标。')

    // Turning includeTimestampsInExport ON in config preserves timestamps across both targets
    configStore.update({ includeTimestampsInExport: true })
    await service.shareMeeting({ meetingId: meeting.id, target: 'webhook-card' })
    expect(JSON.stringify(postedBodies[1])).toContain('[01:05]')
    await service.shareMeeting({ meetingId: meeting.id, target: 'cloud-doc' })
    expect(cloudDocBodies[1]).toContain('[01:05]')

    // Explicit per-call override (includeTimestamps: false) overrides config true
    await service.shareMeeting({
      meetingId: meeting.id,
      target: 'cloud-doc',
      includeTimestamps: false
    })
    expect(cloudDocBodies[2]).not.toContain('[01:05]')

    const webhookTest = await service.testConnection({ target: 'webhook-card' })
    expect(webhookTest.ok).toBe(true)

    db.close()
  })
})
