import { formatMarkdownForExport } from '@shared/markdown'
import { normalizeAndSortTags } from '@shared/tags'
import { getDisplayMeetingTitle } from '@shared/title'
import type {
  ConnectionTestResult,
  FeishuIntegrationStatus,
  FeishuShareOptions,
  FeishuShareResult,
  FeishuTestOptions,
  MeetingDetail
} from '@shared/types'
import type { FetchLike } from '../pipeline/asr-client'
import {
  formatDateTimePrefix,
  formatDurationReadable,
  formatMeetingTitleWithDateTime,
  formatTagFilePrefix,
  type ConfigStore,
  type MeetingRepo,
  type SecretStore
} from '../storage'

/**
 * Reserved interface contract for future Feishu Open Platform Cloud Docs (docx v1)
 * & Drive personal folder import via OAuth user_access_token.
 *
 * Planned endpoints when activated:
 * - OAuth authorize & token exchange (`/open-apis/authen/v1/oidc/access_token`)
 * - Create Cloud Doc (`/open-apis/docx/v1/documents`)
 * - Convert & append Markdown blocks (`/open-apis/docx/v1/documents/{document_id}/blocks/{block_id}/children`)
 */
export interface FeishuCloudDocAdapter {
  createCloudDocument(input: {
    appId: string
    appSecret: string
    folderToken?: string
    title: string
    markdownBody: string
  }): Promise<{ docUrl: string; documentId: string }>
}

export interface FeishuServiceDeps {
  configStore: ConfigStore
  secretStore: SecretStore
  meetingRepo: MeetingRepo
  fetchImpl?: FetchLike
  /** Optional drop-in adapter for activating Feishu Open Platform Cloud Docs API later. */
  cloudDocAdapter?: FeishuCloudDocAdapter
}

const DEFAULT_TIMEOUT_MS = 15_000

function isValidHttpsWebhookUrl(url: string): boolean {
  const trimmed = url.trim()
  if (!trimmed) return false
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

export function buildFeishuTaggedTitle(
  meeting: Pick<MeetingDetail, 'title' | 'tags'> &
    Partial<Pick<MeetingDetail, 'startedAt' | 'appName'>>
): string {
  const sortedTags = normalizeAndSortTags(meeting.tags)
  const prefix = formatTagFilePrefix(sortedTags)
  const cleanTopic = getDisplayMeetingTitle(meeting.title, meeting.appName)
  const baseTitle = meeting.startedAt
    ? formatMeetingTitleWithDateTime(meeting.startedAt, cleanTopic)
    : cleanTopic
  return prefix ? `${prefix}${baseTitle}` : baseTitle
}

export function buildFeishuInteractiveCardPayload(
  meeting: MeetingDetail,
  options?: { includeSummary?: boolean; includeNotes?: boolean; includeTimestamps?: boolean }
): Record<string, unknown> {
  const displayTitle = buildFeishuTaggedTitle(meeting)
  const sortedTags = normalizeAndSortTags(meeting.tags)
  const includeSummary = options?.includeSummary !== false
  const includeNotes = options?.includeNotes !== false
  const includeTimestamps = options?.includeTimestamps === true

  const metaParts: string[] = [
    `**时间**：${formatDateTimePrefix(meeting.startedAt)}`,
    `**时长**：${formatDurationReadable(meeting.durationSec)}`,
    `**来源**：${meeting.appName}`
  ]
  if (sortedTags.length > 0) {
    metaParts.push(`**标签**：${sortedTags.map((t) => `【${t}】`).join(' ')}`)
  }

  const elements: Array<Record<string, unknown>> = [
    {
      tag: 'markdown',
      content: metaParts.join('  |  ')
    }
  ]

  const summary = formatMarkdownForExport(meeting.summaryMarkdown, includeTimestamps).trim()
  if (includeSummary && summary) {
    // Keep within Feishu interactive card size limits cleanly
    const truncatedSummary =
      summary.length > 18_000 ? `${summary.slice(0, 18_000)}\n\n…（内容较长，完整纪要请在 Meeting Relay 本地查看）` : summary
    elements.push({ tag: 'hr' })
    elements.push({
      tag: 'markdown',
      content: truncatedSummary
    })
  }

  const notes = formatMarkdownForExport(meeting.notesMarkdown, includeTimestamps).trim()
  if (includeNotes && notes) {
    elements.push({ tag: 'hr' })
    elements.push({
      tag: 'markdown',
      content: `**补充备注**\n${notes.slice(0, 4000)}`
    })
  }

  elements.push({
    tag: 'note',
    elements: [
      {
        tag: 'plain_text',
        content: '由 Meeting Relay 本地生成并主动分享'
      }
    ]
  })

  return {
    msg_type: 'interactive',
    card: {
      config: { wide_screen_mode: true },
      header: {
        template: 'indigo',
        title: {
          tag: 'plain_text',
          content: displayTitle
        }
      },
      elements
    }
  }
}

export class FeishuService {
  private readonly configStore: ConfigStore
  private readonly secretStore: SecretStore
  private readonly meetingRepo: MeetingRepo
  private readonly fetchImpl: FetchLike
  private readonly cloudDocAdapter?: FeishuCloudDocAdapter

  constructor(deps: FeishuServiceDeps) {
    this.configStore = deps.configStore
    this.secretStore = deps.secretStore
    this.meetingRepo = deps.meetingRepo
    this.fetchImpl = deps.fetchImpl ?? globalThis.fetch
    this.cloudDocAdapter = deps.cloudDocAdapter
  }

  getStatus(): FeishuIntegrationStatus {
    const cfg = this.configStore.get().integrations.feishu
    return {
      enabled: cfg.enabled,
      hasAppId: cfg.appId.trim().length > 0,
      hasAppSecret: this.secretStore.has('feishuAppSecret'),
      hasWebhookUrl: isValidHttpsWebhookUrl(cfg.webhookUrl),
      cloudDocApiReserved: !this.cloudDocAdapter,
      defaultTarget: cfg.defaultTarget
    }
  }

  async shareMeeting(options: FeishuShareOptions): Promise<FeishuShareResult> {
    const meeting = this.meetingRepo.get(options.meetingId)
    if (!meeting) {
      return {
        ok: false,
        target: options.target ?? 'cloud-doc',
        message: `未找到会议记录：${options.meetingId}`
      }
    }

    const appConfig = this.configStore.get()
    const cfg = appConfig.integrations.feishu
    const target = options.target ?? cfg.defaultTarget ?? 'cloud-doc'
    const includeTimestamps =
      options.includeTimestamps ?? appConfig.includeTimestampsInExport ?? false

    if (target === 'cloud-doc') {
      const appId = cfg.appId.trim()
      const appSecret = this.secretStore.get('feishuAppSecret')?.trim() ?? ''

      if (this.cloudDocAdapter && cfg.enabled && appId && appSecret) {
        try {
          const title = buildFeishuTaggedTitle(meeting)
          const markdownBody = this.meetingRepo.buildExportMarkdown({
            meetingId: meeting.id,
            includeSummary: options.includeSummary !== false,
            includeNotes: options.includeNotes !== false,
            includeTranscript: options.includeTranscript === true,
            includeTimestamps
          })
          const created = await this.cloudDocAdapter.createCloudDocument({
            appId,
            appSecret,
            folderToken: options.folderToken?.trim() || cfg.defaultFolderToken.trim() || undefined,
            title,
            markdownBody
          })
          return {
            ok: true,
            target: 'cloud-doc',
            docUrl: created.docUrl,
            message: '已导入到飞书个人云文档。'
          }
        } catch (error) {
          return {
            ok: false,
            target: 'cloud-doc',
            message: `导入飞书云文档失败：${error instanceof Error ? error.message : String(error)}`
          }
        }
      }

      return {
        ok: false,
        reserved: true,
        target: 'cloud-doc',
        message:
          '飞书个人云文档一键导入接口已预留（支持 App ID / App Secret 与目录 Token 预先保存）。当前版本可先点击「复制飞书文档兼容格式」直接粘贴至飞书云文档，后续接入开放平台 OAuth 后即可一键直传。'
      }
    }

    // Target: 'webhook-card' (Feishu Custom Bot Webhook interactive card)
    const webhookUrl = cfg.webhookUrl.trim()
    if (!cfg.enabled || !isValidHttpsWebhookUrl(webhookUrl)) {
      return {
        ok: false,
        reserved: true,
        target: 'webhook-card',
        message:
          '尚未启用或配置飞书机器人 Webhook 地址，请前往「设置 -> 集成扩展（飞书）」完成配置后再一键分享。'
      }
    }

    const payload = buildFeishuInteractiveCardPayload(meeting, {
      includeSummary: options.includeSummary,
      includeNotes: options.includeNotes,
      includeTimestamps
    })

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS)

    try {
      const response = await this.fetchImpl(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal
      })
      const rawText = await response.text()
      if (!response.ok) {
        return {
          ok: false,
          target: 'webhook-card',
          message: `飞书 Webhook 推送失败 (HTTP ${response.status})：${rawText.slice(0, 200)}`
        }
      }

      try {
        const parsed = JSON.parse(rawText) as { code?: number; StatusCode?: number; msg?: string }
        const code = parsed.code ?? parsed.StatusCode ?? 0
        if (code !== 0) {
          return {
            ok: false,
            target: 'webhook-card',
            message: `飞书接口返回错误 (code ${code})：${parsed.msg || rawText.slice(0, 200)}`
          }
        }
      } catch {
        // Non-JSON 200 response still treated as success
      }

      return {
        ok: true,
        target: 'webhook-card',
        message: '已成功将会议纪要卡片推送到飞书。'
      }
    } catch (error) {
      return {
        ok: false,
        target: 'webhook-card',
        message: `连接飞书 Webhook 失败：${error instanceof Error ? error.message : String(error)}`
      }
    } finally {
      clearTimeout(timer)
    }
  }

  async testConnection(options?: FeishuTestOptions): Promise<ConnectionTestResult> {
    const start = Date.now()
    const cfg = this.configStore.get().integrations.feishu
    const target = options?.target ?? cfg.defaultTarget ?? 'cloud-doc'

    if (target === 'webhook-card') {
      const webhookUrl = (options?.webhookUrl ?? cfg.webhookUrl).trim()
      if (!isValidHttpsWebhookUrl(webhookUrl)) {
        return {
          ok: false,
          latencyMs: Date.now() - start,
          message: '请填写有效的飞书 Webhook URL（以 https:// 开头）。'
        }
      }

      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS)
      try {
        const res = await this.fetchImpl(webhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            msg_type: 'text',
            content: {
              text: 'Meeting Relay 飞书分享连接测试成功。'
            }
          }),
          signal: controller.signal
        })
        const latencyMs = Date.now() - start
        const body = await res.text()
        if (!res.ok) {
          return {
            ok: false,
            latencyMs,
            statusCode: res.status,
            message: `Webhook 返回 HTTP ${res.status}：${body.slice(0, 160)}`
          }
        }
        try {
          const parsed = JSON.parse(body) as { code?: number; StatusCode?: number; msg?: string }
          const code = parsed.code ?? parsed.StatusCode ?? 0
          if (code !== 0) {
            return {
              ok: false,
              latencyMs,
              message: `飞书校验失败 (code ${code})：${parsed.msg || body.slice(0, 160)}`
            }
          }
        } catch {
          // OK
        }
        return {
          ok: true,
          latencyMs,
          statusCode: res.status,
          message: `飞书 Webhook 连通正常 (${latencyMs} ms)，已发送测试消息。`
        }
      } catch (error) {
        return {
          ok: false,
          latencyMs: Date.now() - start,
          message: `网络请求失败：${error instanceof Error ? error.message : String(error)}`
        }
      } finally {
        clearTimeout(timer)
      }
    }

    // Cloud Doc reserved interface readiness check
    const appId = (options?.appId ?? cfg.appId).trim()
    const hasSecret =
      Boolean(options?.appSecret?.trim()) || this.secretStore.has('feishuAppSecret')

    if (!appId || !hasSecret) {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        message: '云文档接口已预留：请先填写 App ID 并保存 App Secret（后续版本接入 OAuth 后即可直接授权）。'
      }
    }

    return {
      ok: true,
      latencyMs: Date.now() - start,
      message: '飞书开放平台凭证格式已就绪（个人云文档 OAuth 导入通道将在后续版本开启）。'
    }
  }
}
