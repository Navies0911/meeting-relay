/**
 * Bilingual dictionary (zh-CN default, en-US) and lightweight interpolation helper.
 */

import type { LocaleCode, MeetingStatus, RecordingMode } from './types'

export const I18N_MESSAGES = {
  'zh-CN': {
    // App Shell & Navigation
    'app.name': 'Meeting Relay',
    'app.tagline': '纯本地商务会议录制、转写与 AI 纪要助手',
    'nav.meetings': '会议工作台',
    'nav.corpus': '语料与关键词库',
    'nav.settings': '设置中心',

    // Actions
    'action.startRecording': '开始录制',
    'action.stopRecording': '停止录制',
    'action.importAudio': '导入音频',
    'action.transcribe': '开始转写',
    'action.retranscribe': '重新转写',
    'action.summarize': '生成纪要',
    'action.resummarize': '重新生成',
    'action.cancel': '取消',
    'action.save': '保存',
    'action.saved': '已保存',
    'action.delete': '删除',
    'action.copy': '复制',
    'action.copied': '已复制',
    'action.exportMarkdown': '导出 Markdown',
    'action.openFolder': '打开本地目录',
    'action.testConnection': '测试连接',
    'action.add': '新增',
    'action.edit': '编辑',
    'action.reset': '恢复默认',
    'action.close': '关闭',
    'action.confirm': '确认',
    'action.ignoreApp': '忽略此应用',
    'action.dismiss': '本次忽略',

    // Meeting Status
    'status.recording': '录制中',
    'status.recorded': '待转写',
    'status.transcribing': '转写中',
    'status.transcribed': '已转写',
    'status.summarizing': '总结中',
    'status.completed': '已完成',
    'status.error': '处理异常',

    // Recording Modes
    'mode.auto': '自动录制',
    'mode.ask': '弹窗询问',
    'mode.manual': '仅手动录制',

    // Detection & Recording Banner
    'banner.recording': '正在双轨录制',
    'banner.scopeApp': '按应用隔离采集',
    'banner.scopeSystem': '全局系统音频采集',
    'banner.micLabel': '我（麦）',
    'banner.sysLabel': '对方（系统）',
    'banner.detectedTitle': '检测到正在进行的会议',
    'banner.detectedSubtitle': '检测到 {appName} 正在进行通话，是否开始双轨录制？',
    'banner.startNow': '立即录制',

    // Meeting Workspace
    'workspace.searchPlaceholder': '搜索会议标题、转写对话、纪要或备注…',
    'workspace.noMeetings': '暂无本地会议记录',
    'workspace.noMeetingsHint': '开启会议软件后会自动感知提醒，也可点击上方「开始录制」或「导入音频」。',
    'workspace.noSearchResults': '未找到匹配的会议内容',
    'workspace.selectMeeting': '选择左侧一场会议查看详情',
    'workspace.tabSummary': 'AI 纪要',
    'workspace.tabTranscript': '对话转写',
    'workspace.tabNotes': '手写备注',
    'workspace.speakerMe': '我',
    'workspace.speakerRemote': '对方',
    'workspace.renameSpeakers': '自定义说话人名称',
    'workspace.deleteAudioOnly': '仅删除音频（保留纪要）',
    'workspace.deleteMeetingConfirm': '确定彻底删除该场会议及其本地文件夹？此操作不可撤销。',
    'workspace.notesPlaceholder': '记录补充信息、客户关键信息或会后想法，将自动保存并在重新生成 AI 纪要时一并参考…',
    'workspace.emptySummary': '尚未生成 AI 纪要，请选择模板并点击「生成纪要」。',
    'workspace.emptyTranscript': '暂无转写记录，点击「开始转写」调用已配置的 ASR 接口。',
    'workspace.audioMissing': '原始音频文件已清理或不存在（文字转写与纪要已完整保留）。',
    'workspace.templateLabel': '纪要模板',

    // Corpus Manager
    'corpus.title': '语料与关键词库',
    'corpus.subtitle': '维护客户名、产品术语与行业黑话，自动联动 ASR 提示词、转写纠偏与 AI 纪要术语表。',
    'corpus.addTerm': '新增词条',
    'corpus.bulkImport': '批量导入',
    'corpus.exportJson': '导出 JSON',
    'corpus.exportCsv': '导出 CSV',
    'corpus.previewTitle': '全链路注入预览',
    'corpus.term': '标准词',
    'corpus.aliases': '常见误识别别名（逗号分隔）',
    'corpus.description': '业务说明（供 AI 理解上下文）',
    'corpus.category': '分类',
    'corpus.enabled': '启用',
    'corpus.empty': '暂未配置领域词条',
    'corpus.emptyHint': '添加常用客户名、项目代号或专业术语，大幅提升中英混说与行业名词准确度。',

    // Settings Tabs
    'settings.tabDetection': '会议感知',
    'settings.tabAudio': '音频与本地存储',
    'settings.tabAsr': '转录 API (ASR)',
    'settings.tabAi': 'AI 总结与模板',
    'settings.tabGeneral': '通用与关于',

    // Settings Details
    'settings.detectionMode': '会议触发策略',
    'settings.perAppRules': '按应用独立策略',
    'settings.customProcesses': '自定义进程名',
    'settings.audioInput': '麦克风输入设备',
    'settings.audioScope': '对方音频采集范围',
    'settings.storageRoot': '本地数据存储目录',
    'settings.audioRetention': '录音文件留存策略',
    'settings.apiKeyConfigured': '已加密保存',
    'settings.apiKeyNotConfigured': '未配置',
    'settings.theme': '外观主题',
    'settings.themeLight': '浅色',
    'settings.themeDark': '深色',
    'settings.themeSystem': '跟随系统',
    'settings.locale': '界面语言',
    'settings.launchAtLogin': '开机自启动',
    'settings.minimizeToTray': '关闭窗口时最小化到系统托盘',
    'settings.aboutAttributionTitle': '开源参考与致谢',
    'settings.aboutAttributionBody':
      'Meeting Relay 采用 Clean-Room（净室重构）独立实现并以 MIT License 开源，在产品交互、双轨音频采集、会议自动感知状态机与防幻觉机制方面深度参考了开源项目 stevyhacker/LokalBot，谨此致谢。',

    // Tray
    'tray.open': '打开 Meeting Relay',
    'tray.startManual': '开始手动录制',
    'tray.stopRecording': '停止当前录制',
    'tray.modePrefix': '感知模式',
    'tray.quit': '彻底退出'
  },
  'en-US': {
    // App Shell & Navigation
    'app.name': 'Meeting Relay',
    'app.tagline': 'Local-first business meeting recorder, transcriber & AI summarizer',
    'nav.meetings': 'Meetings',
    'nav.corpus': 'Vocabulary & Corpus',
    'nav.settings': 'Settings',

    // Actions
    'action.startRecording': 'Start Recording',
    'action.stopRecording': 'Stop Recording',
    'action.importAudio': 'Import Audio',
    'action.transcribe': 'Transcribe',
    'action.retranscribe': 'Re-transcribe',
    'action.summarize': 'Summarize',
    'action.resummarize': 'Regenerate',
    'action.cancel': 'Cancel',
    'action.save': 'Save',
    'action.saved': 'Saved',
    'action.delete': 'Delete',
    'action.copy': 'Copy',
    'action.copied': 'Copied',
    'action.exportMarkdown': 'Export Markdown',
    'action.openFolder': 'Open Local Folder',
    'action.testConnection': 'Test Connection',
    'action.add': 'Add',
    'action.edit': 'Edit',
    'action.reset': 'Reset Defaults',
    'action.close': 'Close',
    'action.confirm': 'Confirm',
    'action.ignoreApp': 'Ignore This App',
    'action.dismiss': 'Dismiss',

    // Meeting Status
    'status.recording': 'Recording',
    'status.recorded': 'Recorded',
    'status.transcribing': 'Transcribing',
    'status.transcribed': 'Transcribed',
    'status.summarizing': 'Summarizing',
    'status.completed': 'Completed',
    'status.error': 'Error',

    // Recording Modes
    'mode.auto': 'Auto Record',
    'mode.ask': 'Ask Before Recording',
    'mode.manual': 'Manual Only',

    // Detection & Recording Banner
    'banner.recording': 'Dual-track recording',
    'banner.scopeApp': 'Per-app audio isolation',
    'banner.scopeSystem': 'System-wide loopback',
    'banner.micLabel': 'Me (Mic)',
    'banner.sysLabel': 'Remote (System)',
    'banner.detectedTitle': 'Active Meeting Detected',
    'banner.detectedSubtitle': '{appName} appears to be in a call. Start dual-track recording?',
    'banner.startNow': 'Record Now',

    // Meeting Workspace
    'workspace.searchPlaceholder': 'Search titles, transcripts, summaries, or notes…',
    'workspace.noMeetings': 'No local meetings yet',
    'workspace.noMeetingsHint':
      'Join a call in a supported app for auto-detection, or click Start Recording / Import Audio.',
    'workspace.noSearchResults': 'No matching meetings found',
    'workspace.selectMeeting': 'Select a meeting to inspect details',
    'workspace.tabSummary': 'AI Summary',
    'workspace.tabTranscript': 'Transcript',
    'workspace.tabNotes': 'Notes',
    'workspace.speakerMe': 'Me',
    'workspace.speakerRemote': 'Remote',
    'workspace.renameSpeakers': 'Rename Speakers',
    'workspace.deleteAudioOnly': 'Delete Audio Only (Keep Notes)',
    'workspace.deleteMeetingConfirm':
      'Permanently delete this meeting and its local folder? This cannot be undone.',
    'workspace.notesPlaceholder':
      'Jot down client context, follow-ups, or private notes. Auto-saved and included in AI summaries…',
    'workspace.emptySummary': 'No AI summary yet. Choose a template and click Summarize.',
    'workspace.emptyTranscript': 'No transcript yet. Click Transcribe to run your configured ASR API.',
    'workspace.audioMissing': 'Original audio files were removed (transcript & summary remain intact).',
    'workspace.templateLabel': 'Summary Template',

    // Corpus Manager
    'corpus.title': 'Vocabulary & Corpus',
    'corpus.subtitle':
      'Manage client names, product terms, and domain jargon injected into ASR prompts, post-correction, and AI summaries.',
    'corpus.addTerm': 'Add Term',
    'corpus.bulkImport': 'Bulk Import',
    'corpus.exportJson': 'Export JSON',
    'corpus.exportCsv': 'Export CSV',
    'corpus.previewTitle': 'Injection Preview',
    'corpus.term': 'Canonical Term',
    'corpus.aliases': 'Common Misrecognitions (comma-separated)',
    'corpus.description': 'Business Context / Description',
    'corpus.category': 'Category',
    'corpus.enabled': 'Enabled',
    'corpus.empty': 'No vocabulary entries yet',
    'corpus.emptyHint': 'Add client names, acronyms, and product terms to boost transcription and summary accuracy.',

    // Settings Tabs
    'settings.tabDetection': 'Meeting Detection',
    'settings.tabAudio': 'Audio & Local Storage',
    'settings.tabAsr': 'Transcription API (ASR)',
    'settings.tabAi': 'AI Summary & Templates',
    'settings.tabGeneral': 'General & About',

    // Settings Details
    'settings.detectionMode': 'Detection Trigger Mode',
    'settings.perAppRules': 'Per-App Overrides',
    'settings.customProcesses': 'Custom Process Names',
    'settings.audioInput': 'Microphone Device',
    'settings.audioScope': 'Remote Audio Capture Scope',
    'settings.storageRoot': 'Local Data Directory',
    'settings.audioRetention': 'Audio Retention Policy',
    'settings.apiKeyConfigured': 'Stored securely',
    'settings.apiKeyNotConfigured': 'Not set',
    'settings.theme': 'Appearance',
    'settings.themeLight': 'Light',
    'settings.themeDark': 'Dark',
    'settings.themeSystem': 'System',
    'settings.locale': 'Language',
    'settings.launchAtLogin': 'Launch at login',
    'settings.minimizeToTray': 'Minimize to system tray on close',
    'settings.aboutAttributionTitle': 'Open-Source Attribution',
    'settings.aboutAttributionBody':
      'Meeting Relay is a clean-room MIT-licensed reimplementation inspired by stevyhacker/LokalBot for local-first dual-track recording, meeting auto-detection state machines, and prompt-echo hallucination filtering.',

    // Tray
    'tray.open': 'Open Meeting Relay',
    'tray.startManual': 'Start Manual Recording',
    'tray.stopRecording': 'Stop Recording',
    'tray.modePrefix': 'Detection Mode',
    'tray.quit': 'Quit'
  }
} as const

export type I18nKey = keyof (typeof I18N_MESSAGES)['zh-CN']

export function t(
  locale: LocaleCode,
  key: I18nKey,
  params?: Record<string, string | number>
): string {
  const dict = I18N_MESSAGES[locale] ?? I18N_MESSAGES['zh-CN']
  let text: string = dict[key] ?? I18N_MESSAGES['zh-CN'][key] ?? key
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replaceAll(`{${k}}`, String(v))
    }
  }
  return text
}

export function getMeetingStatusLabel(locale: LocaleCode, status: MeetingStatus): string {
  return t(locale, `status.${status}` as I18nKey)
}

export function getRecordingModeLabel(locale: LocaleCode, mode: RecordingMode): string {
  return t(locale, `mode.${mode}` as I18nKey)
}
