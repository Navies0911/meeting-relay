/**
 * Built-in presets for ASR providers, AI providers, Meeting App detection rules,
 * business summary prompt templates, and default AppConfig factory.
 */

import type {
  AiProviderPreset,
  AppConfig,
  AppRule,
  AsrProviderPreset,
  MeetingAppPreset,
  SummaryTemplate
} from './types'

export const CURRENT_CONFIG_VERSION = 4
export const AUTO_SUMMARY_TEMPLATE_ID = 'auto'
export const DEFAULT_FALLBACK_TEMPLATE_ID = 'general-meeting'
export const DEFAULT_AI_MAX_TOKENS = 16384
export const DEFAULT_ASR_CHUNK_SECONDS = 85

export const ASR_PROVIDER_PRESETS: readonly AsrProviderPreset[] = [
  {
    id: 'google-gemini',
    protocol: 'gemini',
    nameZh: 'Google Gemini (最新语音模型)',
    nameEn: 'Google Gemini (Latest Audio)',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    defaultModel: 'gemini-transcribe-1',
    suggestedModels: [
      'gemini-transcribe-1',
      'gemini-3.8-flash',
      'gemini-2.5-flash',
      'gemini-2.5-pro'
    ],
    requiresApiKey: true,
    supportsVerboseJson: true,
    supportsDiarization: true,
    recommended: true,
    notesZh:
      '推荐使用 gemini-transcribe-1（原生支持说话人区分、词级时间戳、自定义词汇与超长音频），同时支持填写自定义 Gemini 代理地址与最新 Gemini 多模态模型。',
    notesEn:
      'Recommended: gemini-transcribe-1 with speaker diarization, word-level timestamps & custom vocabulary; supports custom Gemini proxy endpoints and latest Gemini models.'
  },
  {
    id: 'openai-whisper',
    protocol: 'openai',
    nameZh: 'OpenAI Whisper',
    nameEn: 'OpenAI Whisper',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'whisper-1',
    suggestedModels: ['whisper-1'],
    requiresApiKey: true,
    supportsVerboseJson: true,
    notesZh: 'OpenAI 官方经典语音识别接口，原生支持 verbose_json 词句时间戳。',
    notesEn: 'Official OpenAI Whisper endpoint with native verbose_json timestamps.'
  },
  {
    id: 'openai-gpt4o-transcribe',
    protocol: 'openai',
    nameZh: 'OpenAI GPT-4o Transcribe',
    nameEn: 'OpenAI GPT-4o Transcribe',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-transcribe',
    suggestedModels: ['gpt-4o-transcribe', 'gpt-4o-mini-transcribe'],
    requiresApiKey: true,
    supportsVerboseJson: false,
    notesZh: '新一代高精度转写模型，复杂中英混说与专有名词识别率更高（自动降级 json 响应）。',
    notesEn: 'Next-gen transcription model with strong bilingual & jargon accuracy (auto json fallback).'
  },
  {
    id: 'groq-whisper',
    protocol: 'openai',
    nameZh: 'Groq Whisper（极速）',
    nameEn: 'Groq Whisper (Fast)',
    baseUrl: 'https://api.groq.com/openai/v1',
    defaultModel: 'whisper-large-v3-turbo',
    suggestedModels: ['whisper-large-v3-turbo', 'whisper-large-v3'],
    requiresApiKey: true,
    supportsVerboseJson: true,
    notesZh: '超低延迟 Whisper Large V3 推理，适合长会议快速出稿。',
    notesEn: 'Ultra-fast Whisper Large V3 inference ideal for long meetings.'
  },
  {
    id: 'siliconflow-sensevoice',
    protocol: 'openai',
    nameZh: '硅基流动 SiliconFlow (SenseVoice)',
    nameEn: 'SiliconFlow (SenseVoice)',
    baseUrl: 'https://api.siliconflow.cn/v1',
    defaultModel: 'FunAudioLLM/SenseVoiceSmall',
    suggestedModels: ['FunAudioLLM/SenseVoiceSmall', 'TeleAI/TeleSpeechASR'],
    requiresApiKey: true,
    supportsVerboseJson: false,
    notesZh: '国内直连低成本中文高精度识别，兼容 OpenAI 转录协议。',
    notesEn: 'Low-cost, high-accuracy Chinese ASR via OpenAI-compatible API.'
  },
  {
    id: 'local-whisper',
    protocol: 'openai',
    nameZh: '本地 Faster-Whisper / whisper.cpp',
    nameEn: 'Local Faster-Whisper / whisper.cpp',
    baseUrl: 'http://127.0.0.1:8000/v1',
    defaultModel: 'whisper-large-v3-turbo',
    suggestedModels: ['whisper-large-v3-turbo', 'large-v3', 'medium', 'base'],
    requiresApiKey: false,
    supportsVerboseJson: true,
    notesZh: '对接本机或内网自托管的 Faster-Whisper-Server / whisper.cpp / Speaches，音频不出内网。',
    notesEn: 'Connect to self-hosted Faster-Whisper-Server, whisper.cpp, or Speaches locally.'
  },
  {
    id: 'custom',
    protocol: 'auto',
    nameZh: '自定义 API（OpenAI / Gemini）',
    nameEn: 'Custom API (OpenAI / Gemini)',
    baseUrl: 'https://api.example.com/v1',
    defaultModel: 'Qwen3-ASR-1.7B',
    suggestedModels: ['Qwen3-ASR-1.7B', 'whisper-1', 'gpt-4o-transcribe', 'gemini-transcribe-1'],
    requiresApiKey: true,
    supportsVerboseJson: true,
    supportsDiarization: true,
    notesZh:
      '自动识别 OpenAI 兼容（/audio/transcriptions）、长音频异步（/meetings/transcribe）及 Google Gemini 原生协议；适配 NewAPI、Qwen3-ASR-1.7B、whisper-1、gpt-4o-transcribe、gemini-transcribe-1 等网关与自托管接口。',
    notesEn:
      'Auto-detects OpenAI-compatible (/audio/transcriptions), async long-audio (/meetings/transcribe), and native Google Gemini protocols; compatible with NewAPI, Qwen3-ASR-1.7B, whisper-1, gpt-4o-transcribe, and gemini-transcribe-1.'
  }
]

export const AI_PROVIDER_PRESETS: readonly AiProviderPreset[] = [
  {
    id: 'gemini',
    provider: 'gemini',
    nameZh: 'Google Gemini (最新模型)',
    nameEn: 'Google Gemini (Latest)',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    defaultModel: 'gemini-3.8-flash',
    suggestedModels: [
      'gemini-3.8-flash',
      'gemini-3.1-pro-preview',
      'gemini-2.5-flash',
      'gemini-2.5-pro'
    ],
    requiresApiKey: true,
    notesZh:
      '原生 Google Gemini 协议，支持最新 Gemini 3.x / 2.5 系列超长上下文总结，也支持填写自定义反代地址并自动拉取可用模型列表。',
    notesEn:
      'Native Google Gemini API with latest Gemini 3.x / 2.5 models, 1M+ context, custom proxy support, and automatic model discovery.'
  },
  {
    id: 'deepseek',
    provider: 'openai',
    nameZh: 'DeepSeek',
    nameEn: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    suggestedModels: ['deepseek-chat', 'deepseek-reasoner'],
    requiresApiKey: true,
    notesZh: '高性价比中文商务总结首选，长上下文表现优秀。',
    notesEn: 'Cost-effective model with strong Chinese & English business synthesis.'
  },
  {
    id: 'qwen',
    provider: 'openai',
    nameZh: '通义千问 (DashScope)',
    nameEn: 'Qwen (DashScope)',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen-plus',
    suggestedModels: ['qwen-plus', 'qwen-max', 'qwen-turbo', 'qwen-long'],
    requiresApiKey: true,
    notesZh: '阿里云百炼 OpenAI 兼容端点，支持 qwen-long 超长会议全文总结。',
    notesEn: 'Alibaba Cloud DashScope OpenAI-compatible API with long-context models.'
  },
  {
    id: 'zhipu',
    provider: 'openai',
    nameZh: '智谱清言 (GLM)',
    nameEn: 'Zhipu AI (GLM)',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-4-plus',
    suggestedModels: ['glm-4-plus', 'glm-4-air', 'glm-4-long'],
    requiresApiKey: true,
    notesZh: '智谱开放平台，支持中文商务纪要结构化提炼。',
    notesEn: 'Zhipu AI OpenAI-compatible API.'
  },
  {
    id: 'moonshot',
    provider: 'openai',
    nameZh: 'Moonshot (Kimi)',
    nameEn: 'Moonshot (Kimi)',
    baseUrl: 'https://api.moonshot.cn/v1',
    defaultModel: 'moonshot-v1-32k',
    suggestedModels: ['moonshot-v1-8k', 'moonshot-v1-32k', 'moonshot-v1-128k'],
    requiresApiKey: true,
    notesZh: '擅长超长会议全文记忆与细节回溯。',
    notesEn: 'Long-context Chinese & English summarization.'
  },
  {
    id: 'openai',
    provider: 'openai',
    nameZh: 'OpenAI',
    nameEn: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    suggestedModels: ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1-mini', 'gpt-4.1'],
    requiresApiKey: true,
    notesZh: 'OpenAI 官方 Chat Completions 接口。',
    notesEn: 'Official OpenAI Chat Completions API.'
  },
  {
    id: 'anthropic',
    provider: 'anthropic',
    nameZh: 'Anthropic Claude',
    nameEn: 'Anthropic Claude',
    baseUrl: 'https://api.anthropic.com',
    defaultModel: 'claude-3-7-sonnet-latest',
    suggestedModels: [
      'claude-3-7-sonnet-latest',
      'claude-3-5-sonnet-latest',
      'claude-3-5-haiku-latest'
    ],
    requiresApiKey: true,
    notesZh: '原生 Anthropic Messages API，结构化归纳与写作质感出众。',
    notesEn: 'Native Anthropic Messages API for crisp, structured summaries.'
  },
  {
    id: 'openrouter',
    provider: 'openai',
    nameZh: 'OpenRouter',
    nameEn: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'anthropic/claude-3.5-sonnet',
    suggestedModels: [
      'anthropic/claude-3.5-sonnet',
      'openai/gpt-4o-mini',
      'deepseek/deepseek-chat',
      'google/gemini-2.5-flash'
    ],
    requiresApiKey: true,
    notesZh: '统一路由多家大模型供应商。',
    notesEn: 'Unified gateway across major LLM providers.'
  },
  {
    id: 'ollama',
    provider: 'openai',
    nameZh: '本地 Ollama',
    nameEn: 'Local Ollama',
    baseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen2.5:14b',
    suggestedModels: ['qwen2.5:14b', 'qwen2.5:7b', 'deepseek-r1:14b', 'llama3.1:8b'],
    requiresApiKey: false,
    notesZh: '对接本机或局域网 Ollama OpenAI 兼容接口，数据完全离线处理。',
    notesEn: 'Connect to local or LAN Ollama server for 100% offline summarization.'
  },
  {
    id: 'custom',
    provider: 'openai',
    nameZh: '自定义 API',
    nameEn: 'Custom API',
    baseUrl: 'https://api.example.com/v1',
    defaultModel: 'gpt-4o-mini',
    suggestedModels: [],
    requiresApiKey: true,
    notesZh: '支持自定义 OpenAI、Anthropic 或 Google Gemini 原生协议端点，并支持自动拉取可用模型。',
    notesEn: 'Custom OpenAI, Anthropic, or Google Gemini compatible endpoint with automatic model discovery.'
  }
]

export const MEETING_APP_PRESETS: readonly MeetingAppPreset[] = [
  {
    id: 'feishu',
    nameZh: '飞书 / Lark',
    nameEn: 'Feishu / Lark',
    category: 'im',
    processNamesWin: ['feishu.exe', 'lark.exe', 'feishuhelper.exe', 'larkhelper.exe'],
    processNamesLinux: ['bytedance-feishu', 'feishu', 'lark'],
    windowClassesWin: ['Chrome_WidgetWin_1'],
    titleKeywords: ['飞书会议', '视频会议', '语音通话', 'Lark Meeting', 'Feishu Meeting'],
    defaultAction: 'inherit',
    descriptionZh: '飞书桌面端音视频会议与语音通话，启用 IM 持续音频门控防误触。',
    descriptionEn: 'Feishu/Lark desktop audio & video calls with continuous-audio IM gating.'
  },
  {
    id: 'wechat',
    nameZh: '微信 / WeChat',
    nameEn: 'WeChat / Weixin',
    category: 'wechat',
    processNamesWin: ['wechat.exe', 'weixin.exe', 'wechatappex.exe'],
    processNamesLinux: ['wechat', 'weixin', 'wechat-universal'],
    windowClassesWin: ['AudioWnd', 'VoipTrayWnd', 'ILinkVoipWnd', 'WeChatVoipWnd'],
    titleKeywords: ['语音通话', '视频通话', '群语音', 'Voice Call', 'Video Call'],
    defaultAction: 'inherit',
    descriptionZh: '微信专属双工音频（麦+外放同时活跃）与通话窗口识别，避免发语音消息误触发。',
    descriptionEn: 'WeChat duplex audio + call-window detection to avoid voice-note false positives.'
  },
  {
    id: 'tencent-meeting',
    nameZh: '腾讯会议 / VooV',
    nameEn: 'Tencent Meeting / VooV',
    category: 'dedicated',
    processNamesWin: ['wemeetapp.exe', 'wemeet.exe', 'voovmeeting.exe'],
    processNamesLinux: ['wemeetapp', 'wemeet', 'voovmeeting'],
    titleKeywords: ['腾讯会议', 'VooV Meeting'],
    defaultAction: 'inherit',
    descriptionZh: '专用会议软件，检测到音视频会话后快速启动。',
    descriptionEn: 'Dedicated meeting client with fast start gate.'
  },
  {
    id: 'wecom',
    nameZh: '企业微信 / WeCom',
    nameEn: 'WeCom',
    category: 'im',
    processNamesWin: ['wxwork.exe', 'wxworkweb.exe'],
    processNamesLinux: ['wxwork', 'wecom'],
    titleKeywords: ['企业微信会议', '语音通话', '视频会议', 'WeCom Meeting'],
    defaultAction: 'inherit',
    descriptionZh: '企业微信会议与客户语音/视频通话检测。',
    descriptionEn: 'WeCom meetings and client voice/video calls.'
  },
  {
    id: 'dingtalk',
    nameZh: '钉钉 / DingTalk',
    nameEn: 'DingTalk',
    category: 'im',
    processNamesWin: ['dingtalk.exe', 'dingtalklauncher.exe'],
    processNamesLinux: ['dingtalk', 'com.alibabainc.dingtalk'],
    titleKeywords: ['钉钉会议', '视频会议', '语音通话', 'DingTalk Meeting'],
    defaultAction: 'inherit',
    descriptionZh: '钉钉音视频会议检测。',
    descriptionEn: 'DingTalk audio & video conference detection.'
  },
  {
    id: 'zoom',
    nameZh: 'Zoom',
    nameEn: 'Zoom',
    category: 'dedicated',
    processNamesWin: ['zoom.exe', 'cpthost.exe'],
    processNamesLinux: ['zoom', 'zoom.real'],
    titleKeywords: ['Zoom Meeting', 'Zoom Webinar'],
    defaultAction: 'inherit',
    descriptionZh: 'Zoom 桌面客户端会议检测。',
    descriptionEn: 'Zoom desktop client meetings.'
  },
  {
    id: 'teams',
    nameZh: 'Microsoft Teams',
    nameEn: 'Microsoft Teams',
    category: 'dedicated',
    processNamesWin: ['ms-teams.exe', 'teams.exe'],
    processNamesLinux: ['teams', 'teams-for-linux'],
    titleKeywords: ['Microsoft Teams'],
    defaultAction: 'inherit',
    descriptionZh: 'Microsoft Teams 会议检测。',
    descriptionEn: 'Microsoft Teams desktop meetings.'
  },
  {
    id: 'browser',
    nameZh: '浏览器会议标签页',
    nameEn: 'Browser Meeting Tabs',
    category: 'browser',
    processNamesWin: ['chrome.exe', 'msedge.exe', 'firefox.exe', 'brave.exe', 'arc.exe'],
    processNamesLinux: ['chrome', 'chromium', 'chromium-browser', 'microsoft-edge', 'firefox', 'brave'],
    titleKeywords: [
      'Meet -',
      'Google Meet',
      '飞书会议',
      '腾讯会议',
      'Zoom',
      'Microsoft Teams',
      'Webex',
      'Lark Meeting',
      'VooV Meeting'
    ],
    defaultAction: 'ask',
    descriptionZh: '通过音频会话 + 浏览器窗口标题关键词识别网页端会议（默认弹窗确认）。',
    descriptionEn: 'Detects web meetings via audio activity + browser window title keywords.'
  }
]

const BUILT_IN_TEMPLATE_UPDATED_AT = '2026-12-20T00:00:00.000Z'

export const BUILT_IN_SUMMARY_TEMPLATES: readonly SummaryTemplate[] = [
  {
    id: 'general-meeting',
    name: '通用会议纪要 / General Meeting Notes',
    description:
      '默认适用日常会议、项目同步、讨论复盘与个人记录：涵盖核心概览、分议题讨论要点、已确认结论及后续待办。',
    systemPrompt: `你是一位严谨高效的会议秘书。请根据会议转写与术语表提炼结构清晰、重点突出、去芜存菁的 Markdown 会议纪要。

核心要求：
1. 过滤口头禅与寒暄，只保留高信息密度内容。
2. 严守事实边界，不凭空臆测；严格遵守术语表规范。
3. 重要观点与结论尽量附带时间戳引用（如 [12:30]）。`,
    userPromptTemplate: `请为以下会议生成通用会议纪要：

会议标题：{{title}}
会议来源：{{appName}}
时间：{{startedAt}}（时长 {{duration}}）
{{#if notes}}
补充备注：
{{notes}}
{{/if}}

请按以下 Markdown 结构输出：
## 一、核心概览
## 二、分议题讨论要点
（按主题小节归纳主要观点、论据与数据，附时间戳）
## 三、已确认决议
## 四、后续待办（Action Items）
- [ ] **事项** — 负责人 / 截止时间（如有）

---
完整转写记录：
{{transcript}}`,
    isBuiltIn: true,
    updatedAt: BUILT_IN_TEMPLATE_UPDATED_AT
  },
  {
    id: 'requirements-review',
    name: '需求与方案评审 / Requirements & Solution Review',
    description:
      '面向产品需求评审、技术方案对齐与交付验收：清晰记录功能范围、接口/约束边界、变更项、未决阻塞问题与排期里程碑。',
    systemPrompt: `你是一位资深产品架构师与技术项目经理。请将需求或技术方案评审录音整理为严谨的工程级 Markdown 评审纪要。

核心要求：
1. 准确区分「已确认需求」「明确不做（Out of Scope）」与「待评估变更」。
2. 保留关键技术指标、系统名称、接口约束与术语表专有名词。
3. 关键变更决策附带时间戳引用（如 [18:20]）。`,
    userPromptTemplate: `请基于以下评审会议记录生成需求与方案评审纪要：

会议标题：{{title}}
会议来源：{{appName}}
时间：{{startedAt}}（时长 {{duration}}）
{{#if notes}}
会中备注：
{{notes}}
{{/if}}

请按以下 Markdown 结构输出：
## 一、评审结论与范围摘要
## 二、确认的需求与方案要点
## 三、范围边界（明确不做 / 延后项）
## 四、技术风险、依赖与未决阻塞项（Open Questions）
## 五、交付里程碑与任务分工
| 模块 / 任务 | 负责人 | 预期节点 | 备注 |
| --- | --- | --- | --- |

---
完整转写记录：
{{transcript}}`,
    isBuiltIn: true,
    updatedAt: BUILT_IN_TEMPLATE_UPDATED_AT
  },
  {
    id: 'business-client',
    name: '商务客户沟通纪要 / Client Business Meeting',
    description:
      '专为高频客户对接、商务洽谈打造：提炼客户背景与核心诉求、关键共识、报价/排期边界、风险卡点与明确负责人及截止时间的跟进清单。',
    systemPrompt: `你是一位资深 B2B 商务顾问与会议纪要专家。请严格基于提供的会议转写文本、领域术语表与用户备注，输出清晰、客观、可直接用于内部复盘或整理发送给客户的 Markdown 纪要。

核心要求：
1. 绝不编造转写中未出现的数据、价格、日期或承诺；不确定处明确标注「待确认」。
2. 优先使用领域术语表中的标准专有名词。
3. 关键结论、客户需求与承诺事项旁标注对应时间戳引用（格式如 [05:12]），便于点击回听原音。
4. 默认使用与会议语言一致的语言输出（中文为主时用简体中文，全英文时用英文）。`,
    userPromptTemplate: `请将以下商务客户沟通记录整理为结构化会议纪要：

会议标题：{{title}}
会议来源：{{appName}}
开始时间：{{startedAt}}
总时长：{{duration}}
{{#if notes}}
用户手写备注：
{{notes}}
{{/if}}

请严格按以下 Markdown 结构输出：
## 一、会议摘要（3-5 句）
简明概括沟通背景、核心议题与最终结论。

## 二、客户核心诉求与关注点
- 按优先级列出客户明确表达的业务目标、痛点、预算或合规关注点（附时间戳）。

## 三、关键共识与决策
- 双方已达成一致的方案、范围边界、商务条款或排期节点（附时间戳）。

## 四、待澄清问题与潜在风险
- 尚未定论的分歧、技术/交付卡点或需内部审批的事项。

## 五、下一步行动项（Action Items）
| 事项 | 负责人（我方 / 客户） | 预期时间 | 来源时间点 |
| --- | --- | --- | --- |

---
完整转写记录：
{{transcript}}`,
    isBuiltIn: true,
    updatedAt: BUILT_IN_TEMPLATE_UPDATED_AT
  },
  {
    id: 'sales-followup',
    name: '销售跟进与行动项 / Sales Follow-up & Deal Notes',
    description:
      '聚焦 B2B 销售推进（BANT/MEDDIC 视角）：客户画像、痛点与预算信号、决策链、异议处理、下一步推进与可直接发送的跟进邮件草稿。',
    systemPrompt: `你是一位经验丰富的企业级大客户销售运营专家。请从会议转写中精准提取商机要素、客户异议与推进动作，输出可直接录入 CRM 或发给团队复盘的 Markdown 报告。

核心要求：
1. 严格基于转写事实，未提及的维度标明「本次未涉及」。
2. 准确保留客户公司名、产品型号、报价区间与术语表词条。
3. 关键客户原话或异议旁标注时间戳（如 [08:45]）。`,
    userPromptTemplate: `请基于以下销售沟通转写输出商机复盘与跟进方案：

会议标题：{{title}}
会议来源：{{appName}}
时间：{{startedAt}}（时长 {{duration}}）
{{#if notes}}
销售备注：
{{notes}}
{{/if}}

请按以下 Markdown 结构输出：
## 一、商机速览与推进阶段判断
## 二、核心需求、预算与时间线信号
- **业务痛点与触发事件**：
- **预算 / 商务敏感点**：
- **决策流程与关键干系人**：
- **预期上线 / 采购时间线**：
## 三、客户顾虑与异议点（附时间戳）
## 四、我方下一步推进清单
| 动作 | 负责人 | 截止时间 | 目标产出 |
| --- | --- | --- | --- |
## 五、会后给客户的跟进消息草稿（微信 / 飞书 / 邮件可直接微调发送）

---
完整转写记录：
{{transcript}}`,
    isBuiltIn: true,
    updatedAt: BUILT_IN_TEMPLATE_UPDATED_AT
  }
]

export function createDefaultAppRules(): Record<string, AppRule> {
  const rules: Record<string, AppRule> = {}
  for (const preset of MEETING_APP_PRESETS) {
    rules[preset.id] = {
      appId: preset.id,
      enabled: true,
      action: preset.defaultAction
    }
  }
  return rules
}

export function createDefaultConfig(): AppConfig {
  const defaultAsr = getAsrPreset('openai-whisper') ?? ASR_PROVIDER_PRESETS[0]
  const defaultAi = getAiPreset('deepseek') ?? AI_PROVIDER_PRESETS[0]
  return {
    version: CURRENT_CONFIG_VERSION,
    recordingMode: 'ask',
    detection: {
      enabled: true,
      pollIntervalMs: 2000,
      dedicatedStartGateSec: 2,
      imStartGateSec: 5,
      wechatStartGateSec: 3,
      browserStartGateSec: 4,
      stopDebounceSec: 15,
      silenceAutoStopMinutes: 15,
      detectMutedJoin: true,
      cooldownMinutes: 5,
      minFreeDiskMb: 1024,
      appRules: createDefaultAppRules(),
      customProcessNames: []
    },
    audio: {
      micDeviceId: 'default',
      outputDeviceId: 'default',
      scope: 'auto',
      retentionMode: 'keep',
      retentionDays: 30,
      minAutoTranscribeSec: 10
    },
    asr: {
      provider: defaultAsr.id,
      protocol: 'auto',
      baseUrl: defaultAsr.baseUrl,
      model: defaultAsr.defaultModel,
      language: 'zh',
      chunkSeconds: DEFAULT_ASR_CHUNK_SECONDS,
      asyncMode: 'auto',
      concurrency: 0,
      customHeaders: {},
      autoTranscribe: true,
      enableCorpusPrompt: true,
      enablePostCorrection: true,
      enableCrossTrackDedup: true,
      requestVerboseJson: true,
      enableDiarization: true
    },
    ai: {
      presetId: defaultAi.id,
      provider: defaultAi.provider,
      baseUrl: defaultAi.baseUrl,
      model: defaultAi.defaultModel,
      maxTokens: DEFAULT_AI_MAX_TOKENS,
      language: 'zh-CN',
      defaultTemplateId: AUTO_SUMMARY_TEMPLATE_ID,
      autoSummarize: true,
      autoRenameTitle: true,
      customHeaders: {},
      enableCorpusGlossary: true
    },
    integrations: {
      feishu: {
        enabled: false,
        appId: '',
        defaultFolderToken: '',
        webhookUrl: '',
        defaultTarget: 'cloud-doc'
      }
    },
    storageRoot: '',
    theme: 'light',
    locale: 'zh-CN',
    launchAtLogin: false,
    minimizeToTray: true,
    showAskNotification: true,
    includeTimestampsInExport: false
  }
}

export function getAsrPreset(id: string): AsrProviderPreset | undefined {
  return ASR_PROVIDER_PRESETS.find((p) => p.id === id)
}

export function getAiPreset(id: string): AiProviderPreset | undefined {
  return AI_PROVIDER_PRESETS.find((p) => p.id === id)
}

export function getMeetingAppPreset(id: string): MeetingAppPreset | undefined {
  return MEETING_APP_PRESETS.find((p) => p.id === id)
}
