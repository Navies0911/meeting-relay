/**
 * Cross-platform meeting detection state machine and runtime engine.
 *
 * Consumes normalized `DetectionSnapshot`s from Windows (`WinHelperBridge`) or
 * Linux (`LinuxAudioDetector`) and applies:
 *  - Built-in preset matching (`MEETING_APP_PRESETS`) + `customProcessNames`
 *  - Dedicated app fast/instant start gate (Tencent Meeting, Zoom, Teams)
 *  - Hybrid IM sustained mic gate with 6s gap tolerance (Feishu, WeCom, DingTalk)
 *  - WeChat strict anti-false-positive rule (requires duplex mic+render OR call window;
 *    NEVER triggers on mic-only voice messages or render-only playback)
 *  - Muted-join detection (render session + matching meeting/call window)
 *  - Browser meeting tab detection (browser capture session + meeting tab title)
 *  - Per-app mode overrides (`inherit | auto | ask | ignore`) vs global `recordingMode`
 *  - Dismiss cooldown + same-call re-prompt suppression
 *  - Auto-stop debounce after meeting audio evidence disappears
 */

import { basename } from 'node:path'
import { randomUUID } from 'node:crypto'
import { MEETING_APP_PRESETS } from '@shared/presets'
import type {
  AppConfig,
  DetectedMeetingCandidate,
  DetectorStateKind,
  DetectorStatus,
  MeetingAppCategory,
  MeetingAppPreset,
  PromptResponseAction
} from '@shared/types'
import type {
  DetectionSnapshot,
  NormalizedAudioSession,
  NormalizedWindow,
  PlatformDetectorProvider
} from './types'
import { WinHelperBridge, type WinDetectWatcher } from './win-bridge'

const EXTRA_BROWSER_PROCESS_NAMES = ['vivaldi', 'vivaldi.exe', 'opera', 'opera.exe']
const EXTRA_BROWSER_TITLE_KEYWORDS = ['Zoom Meeting', 'vc.feishu.cn', 'meeting.tencent.com']
const WECHAT_CALL_WINDOW_CLASSES = new Set([
  'audiownd',
  'voiptraywnd',
  'ilinkvoipwnd',
  'wechatvoipwnd'
])
const WECHAT_CALL_TITLE_REGEX = /语音通话|视频通话|群语音|Voice Call|Video Call/i

const ALLOWED_GAP_MS_DEDICATED = 4000
const ALLOWED_GAP_MS_SUSTAINED = 6000

interface MatchDescriptor {
  appId: string
  appName: string
  category: MeetingAppCategory
  processNames: Set<string>
  windowClasses: Set<string>
  titleKeywords: string[]
  isCustom: boolean
}

interface AppEvidence {
  descriptor: MatchDescriptor
  captureSessions: NormalizedAudioSession[]
  renderSessions: NormalizedAudioSession[]
  windows: NormalizedWindow[]
  hasMicActive: boolean
  hasRenderActive: boolean
  hasMatchingTitleWindow: boolean
  hasCallWindow: boolean
  matchedWindowTitle?: string
  primaryPid: number
  primaryProcessName: string
  sinkInputId?: number
  qualifiesForStart: boolean
  qualifiesToKeepRecording: boolean
  isMutedJoin: boolean
  confidence: 'high' | 'medium'
}

interface CandidateTracker {
  appId: string
  firstSeenMs: number
  lastSeenMs: number
  accumulatedMs: number
  wasPresentLastTick: boolean
}

export interface DetectorStepOutput {
  status: DetectorStatus
  statusChanged: boolean
  promptCandidate: DetectedMeetingCandidate | null
  autoStartCandidate: DetectedMeetingCandidate | null
  autoStop: { appId: string; appName: string; reason: 'meeting_ended' } | null
  promptCleared: boolean
}

export interface ActiveRecordingTarget {
  appId: string | null
  appName: string | null
  autoStopEligible: boolean
}

function normalizeProcToken(raw: string): string {
  return raw.trim().toLowerCase()
}

function stripExecutableSuffix(token: string): string {
  if (token.endsWith('.exe')) {
    return token.slice(0, -4)
  }
  if (token.endsWith('.appimage')) {
    return token.slice(0, -9)
  }
  return token
}

function addNormalizedProcVariants(target: Set<string>, rawName: string): void {
  const norm = normalizeProcToken(rawName)
  if (!norm) return
  target.add(norm)
  const stripped = stripExecutableSuffix(norm)
  if (stripped) {
    target.add(stripped)
  }
}

function extractSessionTokens(session: NormalizedAudioSession): Set<string> {
  const tokens = new Set<string>()

  const addRaw = (val?: string): void => {
    if (!val) return
    const trimmed = val.trim()
    if (!trimmed) return
    addNormalizedProcVariants(tokens, trimmed)
    const base = basename(trimmed.replace(/\\/g, '/'))
    if (base) {
      addNormalizedProcVariants(tokens, base)
    }
  }

  const addCmdlineTokens = (cmdline?: string): void => {
    if (!cmdline) return
    const parts = cmdline.split(/\s+/).slice(0, 6)
    for (const part of parts) {
      if (!part || part.startsWith('-')) continue
      addRaw(part)
      // Also capture Flatpak/app IDs or path segments like /opt/bytedance/feishu/feishu
      const segments = part.replace(/\\/g, '/').split('/')
      for (const seg of segments) {
        if (seg.length >= 3) {
          addNormalizedProcVariants(tokens, seg)
        }
      }
    }
  }

  addRaw(session.processName)
  addRaw(session.exePath)
  addCmdlineTokens(session.cmdline)

  for (const anc of session.ancestors) {
    addRaw(anc.name)
    addRaw(anc.exePath)
    addCmdlineTokens(anc.cmdline)
  }

  return tokens
}

function matchesProcessNameSet(tokens: Set<string>, targetNames: Set<string>): boolean {
  for (const token of tokens) {
    if (targetNames.has(token)) {
      return true
    }
    // Linux `/proc/<pid>/comm` truncates process names to 15 bytes (e.g. `bytedance-feish`)
    if (token.length === 15) {
      for (const target of targetNames) {
        if (target.length > 15 && target.startsWith(token)) {
          return true
        }
      }
    }
  }
  return false
}

function buildMatchDescriptors(config: AppConfig): MatchDescriptor[] {
  const descriptors: MatchDescriptor[] = []
  const locale = config.locale

  // 1. Specific built-in presets first (non-browser) so Electron apps never match `browser`
  for (const preset of MEETING_APP_PRESETS) {
    if (preset.category === 'browser') continue
    descriptors.push(presetToDescriptor(preset, locale))
  }

  // 2. User-configured custom process names
  for (const rawCustom of config.detection.customProcessNames) {
    const trimmed = rawCustom.trim()
    if (!trimmed) continue
    const norm = stripExecutableSuffix(normalizeProcToken(trimmed))
    if (!norm) continue
    const names = new Set<string>()
    addNormalizedProcVariants(names, trimmed)
    descriptors.push({
      appId: `custom:${norm}`,
      appName: trimmed,
      category: 'custom',
      processNames: names,
      windowClasses: new Set<string>(),
      titleKeywords: [],
      isCustom: true
    })
  }

  // 3. Browser preset last
  const browserPreset = MEETING_APP_PRESETS.find((p) => p.category === 'browser')
  if (browserPreset) {
    const desc = presetToDescriptor(browserPreset, locale)
    for (const extra of EXTRA_BROWSER_PROCESS_NAMES) {
      addNormalizedProcVariants(desc.processNames, extra)
    }
    for (const kw of EXTRA_BROWSER_TITLE_KEYWORDS) {
      if (!desc.titleKeywords.some((k) => k.toLowerCase() === kw.toLowerCase())) {
        desc.titleKeywords.push(kw)
      }
    }
    descriptors.push(desc)
  }

  return descriptors
}

function presetToDescriptor(preset: MeetingAppPreset, locale: AppConfig['locale']): MatchDescriptor {
  const names = new Set<string>()
  for (const n of preset.processNamesWin) {
    addNormalizedProcVariants(names, n)
  }
  for (const n of preset.processNamesLinux) {
    addNormalizedProcVariants(names, n)
  }

  const classes = new Set<string>()
  if (preset.windowClassesWin) {
    for (const cls of preset.windowClassesWin) {
      const lower = cls.toLowerCase()
      // Ignore generic Chromium window class for cross-app disambiguation
      if (lower !== 'chrome_widgetwin_1') {
        classes.add(lower)
      }
    }
  }

  return {
    appId: preset.id,
    appName: locale === 'en-US' ? preset.nameEn : preset.nameZh,
    category: preset.category,
    processNames: names,
    windowClasses: classes,
    titleKeywords: [...(preset.titleKeywords ?? [])],
    isCustom: false
  }
}

function matchSessionToDescriptor(
  session: NormalizedAudioSession,
  descriptors: MatchDescriptor[]
): MatchDescriptor | null {
  const tokens = extractSessionTokens(session)
  if (tokens.size === 0) {
    return null
  }
  for (const desc of descriptors) {
    if (matchesProcessNameSet(tokens, desc.processNames)) {
      return desc
    }
  }
  return null
}

function windowBelongsToDescriptor(
  win: NormalizedWindow,
  desc: MatchDescriptor,
  knownPids: Set<number>
): boolean {
  if (win.pid > 0 && knownPids.has(win.pid)) {
    return true
  }
  if (win.className && desc.windowClasses.has(win.className.toLowerCase())) {
    return true
  }
  if (win.processName) {
    const winTokens = new Set<string>()
    addNormalizedProcVariants(winTokens, win.processName)
    if (matchesProcessNameSet(winTokens, desc.processNames)) {
      return true
    }
  }
  return false
}

function matchWindowTitle(title: string, keywords: string[]): boolean {
  if (!title || keywords.length === 0) return false
  const lower = title.toLowerCase()
  return keywords.some((kw) => lower.includes(kw.toLowerCase()))
}

function isWeChatCallWindow(win: NormalizedWindow): boolean {
  if (win.className && WECHAT_CALL_WINDOW_CLASSES.has(win.className.toLowerCase())) {
    return true
  }
  if (win.title && WECHAT_CALL_TITLE_REGEX.test(win.title)) {
    return true
  }
  return false
}

/**
 * Resolves effective trigger action (`auto` | `ask` | `ignore`) for a given app,
 * honoring global `recordingMode` and per-app overrides.
 */
export function resolveEffectiveAppAction(
  config: AppConfig,
  appId: string
): 'auto' | 'ask' | 'ignore' {
  if (!config.detection.enabled || config.recordingMode === 'manual') {
    return 'ignore'
  }

  const rule = config.detection.appRules[appId]
  if (rule) {
    if (!rule.enabled || rule.action === 'ignore') {
      return 'ignore'
    }
    if (rule.action === 'auto' || rule.action === 'ask') {
      return rule.action
    }
  }

  return config.recordingMode
}

function getStartGateSec(config: AppConfig, category: MeetingAppCategory): number {
  switch (category) {
    case 'dedicated':
      return Math.max(0, config.detection.dedicatedStartGateSec)
    case 'wechat':
      return Math.max(0, config.detection.wechatStartGateSec)
    case 'browser':
      return Math.max(0, config.detection.browserStartGateSec)
    case 'im':
    case 'custom':
    default:
      return Math.max(0, config.detection.imStartGateSec)
  }
}

function getAllowedGapMs(category: MeetingAppCategory): number {
  return category === 'dedicated' ? ALLOWED_GAP_MS_DEDICATED : ALLOWED_GAP_MS_SUSTAINED
}

/**
 * Pure snapshot evaluator: maps raw sessions & windows to per-app meeting evidence.
 */
export function evaluateSnapshotEvidence(
  snapshot: DetectionSnapshot,
  config: AppConfig
): Map<string, AppEvidence> {
  const descriptors = buildMatchDescriptors(config)
  const byApp = new Map<
    string,
    {
      descriptor: MatchDescriptor
      captureSessions: NormalizedAudioSession[]
      renderSessions: NormalizedAudioSession[]
      pids: Set<number>
    }
  >()

  const getBucket = (desc: MatchDescriptor) => {
    let bucket = byApp.get(desc.appId)
    if (!bucket) {
      bucket = {
        descriptor: desc,
        captureSessions: [],
        renderSessions: [],
        pids: new Set<number>()
      }
      byApp.set(desc.appId, bucket)
    }
    return bucket
  }

  for (const session of snapshot.captureSessions) {
    const desc = matchSessionToDescriptor(session, descriptors)
    if (!desc) continue
    const bucket = getBucket(desc)
    bucket.captureSessions.push(session)
    if (session.pid > 0) bucket.pids.add(session.pid)
    for (const anc of session.ancestors) {
      if (anc.pid > 0) bucket.pids.add(anc.pid)
    }
  }

  for (const session of snapshot.renderSessions) {
    const desc = matchSessionToDescriptor(session, descriptors)
    if (!desc) continue
    const bucket = getBucket(desc)
    bucket.renderSessions.push(session)
    if (session.pid > 0) bucket.pids.add(session.pid)
    for (const anc of session.ancestors) {
      if (anc.pid > 0) bucket.pids.add(anc.pid)
    }
  }

  // Also seed WeChat when an explicit WeChat call window (AudioWnd / VoipTrayWnd / 语音通话 / 视频通话)
  // is visible even if audio sessions haven't appeared yet or dipped momentarily.
  const wechatDesc = descriptors.find((d) => d.category === 'wechat')
  if (wechatDesc) {
    const emptyPids = new Set<number>()
    for (const win of snapshot.windows) {
      if (isWeChatCallWindow(win) && windowBelongsToDescriptor(win, wechatDesc, emptyPids)) {
        const bucket = getBucket(wechatDesc)
        if (win.pid > 0) bucket.pids.add(win.pid)
      }
    }
  }

  const results = new Map<string, AppEvidence>()

  for (const [appId, bucket] of byApp.entries()) {
    const { descriptor, captureSessions, renderSessions, pids } = bucket
    const appWindows = snapshot.windows.filter((w) =>
      windowBelongsToDescriptor(w, descriptor, pids)
    )

    const hasMicActive = captureSessions.length > 0
    const hasRenderActive = renderSessions.length > 0

    let matchedTitleWindow: NormalizedWindow | undefined
    for (const win of appWindows) {
      if (matchWindowTitle(win.title, descriptor.titleKeywords)) {
        matchedTitleWindow = win
        break
      }
    }
    const hasMatchingTitleWindow = matchedTitleWindow !== undefined

    const callWindow =
      descriptor.category === 'wechat' ? appWindows.find(isWeChatCallWindow) : undefined
    const hasCallWindow = callWindow !== undefined

    let qualifiesForStart = false
    let qualifiesToKeepRecording = false
    let isMutedJoin = false
    let confidence: 'high' | 'medium' = 'medium'

    const detectMuted = config.detection.detectMutedJoin

    switch (descriptor.category) {
      case 'dedicated': {
        if (hasMicActive) {
          qualifiesForStart = true
          isMutedJoin = false
          confidence = 'high'
        } else if (detectMuted && hasRenderActive && (appWindows.length > 0 || hasMatchingTitleWindow)) {
          qualifiesForStart = true
          isMutedJoin = true
          confidence = hasMatchingTitleWindow ? 'high' : 'medium'
        }
        qualifiesToKeepRecording = hasMicActive || hasRenderActive
        break
      }

      case 'im': {
        if (hasMicActive) {
          qualifiesForStart = true
          isMutedJoin = false
          confidence = hasMatchingTitleWindow || hasRenderActive ? 'high' : 'medium'
        } else if (detectMuted && hasRenderActive && hasMatchingTitleWindow) {
          qualifiesForStart = true
          isMutedJoin = true
          confidence = 'medium'
        }
        qualifiesToKeepRecording = hasMicActive || hasRenderActive
        break
      }

      case 'wechat': {
        // Anti-false-positive rule: NEVER trigger on plain mic-only voice message
        // or plain render-only media playback!
        const hasDuplex = hasMicActive && hasRenderActive
        if (hasDuplex) {
          qualifiesForStart = true
          isMutedJoin = false
          confidence = 'high'
        } else if (hasCallWindow && (hasMicActive || detectMuted || !hasRenderActive)) {
          qualifiesForStart = true
          isMutedJoin = !hasMicActive
          confidence = 'high'
        }
        qualifiesToKeepRecording = hasDuplex || hasCallWindow || hasRenderActive
        break
      }

      case 'browser': {
        if (hasMicActive && hasMatchingTitleWindow) {
          qualifiesForStart = true
          isMutedJoin = false
          confidence = 'high'
        }
        qualifiesToKeepRecording =
          (hasMicActive && hasMatchingTitleWindow) ||
          (hasRenderActive && hasMatchingTitleWindow)
        break
      }

      case 'custom': {
        if (hasMicActive) {
          qualifiesForStart = true
          isMutedJoin = false
          confidence = hasRenderActive ? 'high' : 'medium'
        }
        qualifiesToKeepRecording = hasMicActive || hasRenderActive
        break
      }
    }

    const primarySession = renderSessions[0] ?? captureSessions[0]
    const sinkInputSession = renderSessions.find((s) => typeof s.sinkInputId === 'number')
    const matchedWindowTitle =
      callWindow?.title || matchedTitleWindow?.title || appWindows[0]?.title || undefined

    results.set(appId, {
      descriptor,
      captureSessions,
      renderSessions,
      windows: appWindows,
      hasMicActive,
      hasRenderActive,
      hasMatchingTitleWindow,
      hasCallWindow,
      matchedWindowTitle,
      primaryPid: primarySession?.pid ?? callWindow?.pid ?? appWindows[0]?.pid ?? 0,
      primaryProcessName:
        primarySession?.processName || callWindow?.processName || appWindows[0]?.processName || '',
      sinkInputId: sinkInputSession?.sinkInputId,
      qualifiesForStart,
      qualifiesToKeepRecording,
      isMutedJoin,
      confidence
    })
  }

  return results
}

function evidencePriority(ev: AppEvidence): number {
  let score = 0
  if (ev.confidence === 'high') score += 100
  if (ev.hasMicActive && ev.hasRenderActive) score += 50
  if (ev.descriptor.category === 'dedicated') score += 40
  if (ev.descriptor.category === 'wechat') score += 35
  if (ev.descriptor.category === 'im') score += 30
  if (ev.descriptor.category === 'custom') score += 20
  if (ev.descriptor.category === 'browser') score += 10
  if (ev.hasCallWindow || ev.hasMatchingTitleWindow) score += 15
  return score
}

/**
 * Pure, deterministic state machine for meeting detection.
 * Driven by snapshots with explicit timestamps so unit tests can verify every
 * timing gate, anti-false-positive rule, cooldown, and stop debounce cleanly.
 */
export class MeetingDetectorStateMachine {
  private config: AppConfig
  private readonly platform: string
  private helperAvailable: boolean

  private state: DetectorStateKind = 'idle'
  private activeCandidate: DetectedMeetingCandidate | null = null
  private lastPollAt?: string
  private lastError?: string
  private lastSnapshot: DetectionSnapshot | null = null
  private lastEvidence = new Map<string, AppEvidence>()

  private trackers = new Map<string, CandidateTracker>()
  private cooldownUntilMs = new Map<string, number>()
  private dismissedOngoingApps = new Map<string, { absentSinceMs: number | null }>()
  private promptMissingSinceMs: number | null = null

  private recordingTarget: ActiveRecordingTarget | null = null
  private recordingMissingSinceMs: number | null = null

  public constructor(config: AppConfig, platform: string, helperAvailable = true) {
    this.config = config
    this.platform = platform
    this.helperAvailable = helperAvailable
    this.recomputeIdleOrDisabledState()
  }

  public updateConfig(config: AppConfig): DetectorStatus {
    this.config = config
    if (!config.detection.enabled || config.recordingMode === 'manual') {
      this.activeCandidate = null
      this.promptMissingSinceMs = null
      this.trackers.clear()
      if (!this.recordingTarget) {
        this.state = 'disabled'
      }
    } else if (this.state === 'disabled') {
      this.state = this.recordingTarget ? 'recording' : 'idle'
    }
    return this.getStatus()
  }

  public setHelperAvailable(available: boolean, error?: string): DetectorStatus {
    this.helperAvailable = available
    this.lastError = error
    if (!available && !this.recordingTarget) {
      this.state = 'error'
    } else if (available && this.state === 'error') {
      this.recomputeIdleOrDisabledState()
    }
    return this.getStatus()
  }

  public setRecordingActive(active: boolean, target?: ActiveRecordingTarget): DetectorStatus {
    if (active) {
      this.recordingTarget = target ?? {
        appId: null,
        appName: null,
        autoStopEligible: false
      }
      this.recordingMissingSinceMs = null
      this.activeCandidate = null
      this.promptMissingSinceMs = null
      this.trackers.clear()
      this.state = 'recording'
    } else {
      this.recordingTarget = null
      this.recordingMissingSinceMs = null
      this.recomputeIdleOrDisabledState()
    }
    return this.getStatus()
  }

  public respondPrompt(
    candidateId: string,
    action: PromptResponseAction,
    nowMs = Date.now()
  ): {
    acceptedCandidate: DetectedMeetingCandidate | null
    ignoredAppId: string | null
    status: DetectorStatus
  } {
    if (!this.activeCandidate || this.activeCandidate.candidateId !== candidateId) {
      return {
        acceptedCandidate: null,
        ignoredAppId: null,
        status: this.getStatus()
      }
    }

    const candidate = this.activeCandidate
    this.activeCandidate = null
    this.promptMissingSinceMs = null
    this.trackers.delete(candidate.appId)

    if (action === 'accept') {
      return {
        acceptedCandidate: candidate,
        ignoredAppId: null,
        status: this.getStatus()
      }
    }

    if (action === 'dismiss') {
      const cooldownMs = Math.max(0, this.config.detection.cooldownMinutes) * 60_000
      if (cooldownMs > 0) {
        this.cooldownUntilMs.set(candidate.appId, nowMs + cooldownMs)
      }
      // Also suppress re-prompting for the remainder of this same ongoing call
      this.dismissedOngoingApps.set(candidate.appId, { absentSinceMs: null })
      this.state = 'cooldown'
      return {
        acceptedCandidate: null,
        ignoredAppId: null,
        status: this.getStatus()
      }
    }

    // action === 'ignore-app'
    this.cooldownUntilMs.delete(candidate.appId)
    this.dismissedOngoingApps.delete(candidate.appId)
    this.recomputeIdleOrDisabledState()
    return {
      acceptedCandidate: null,
      ignoredAppId: candidate.appId,
      status: this.getStatus()
    }
  }

  public getStatus(): DetectorStatus {
    return {
      state: this.state,
      platform: this.platform,
      helperAvailable: this.helperAvailable,
      activeCandidate: this.activeCandidate ? { ...this.activeCandidate } : null,
      lastPollAt: this.lastPollAt,
      error: this.lastError
    }
  }

  public getLastSnapshot(): DetectionSnapshot | null {
    return this.lastSnapshot
  }

  public getTargetForApp(appId?: string): { pid?: number; sinkInputId?: number } {
    if (appId) {
      const ev = this.lastEvidence.get(appId)
      if (ev) {
        return {
          pid: ev.primaryPid > 0 ? ev.primaryPid : undefined,
          sinkInputId: ev.sinkInputId
        }
      }
    }

    // Fallback to highest-priority active evidence if no specific appId given
    let best: AppEvidence | null = null
    for (const ev of this.lastEvidence.values()) {
      if (!ev.qualifiesToKeepRecording) continue
      if (!best || evidencePriority(ev) > evidencePriority(best)) {
        best = ev
      }
    }
    if (!best) return {}
    return {
      pid: best.primaryPid > 0 ? best.primaryPid : undefined,
      sinkInputId: best.sinkInputId
    }
  }

  public processSnapshot(snapshot: DetectionSnapshot): DetectorStepOutput {
    const prevKey = this.statusSignature()
    const nowMs = snapshot.timestampMs
    this.lastPollAt = new Date(nowMs).toISOString()
    this.lastError = undefined
    this.helperAvailable = true
    this.lastSnapshot = snapshot

    const evidenceMap = evaluateSnapshotEvidence(snapshot, this.config)
    this.lastEvidence = evidenceMap

    let promptCandidate: DetectedMeetingCandidate | null = null
    let autoStartCandidate: DetectedMeetingCandidate | null = null
    let autoStop: { appId: string; appName: string; reason: 'meeting_ended' } | null = null
    let promptCleared = false

    const stopDebounceMs = Math.max(1, this.config.detection.stopDebounceSec) * 1000

    // Clean up dismissed ongoing-call suppressions once that app's call truly ends
    for (const [dismissedAppId, info] of this.dismissedOngoingApps.entries()) {
      const ev = evidenceMap.get(dismissedAppId)
      if (ev && ev.qualifiesToKeepRecording) {
        info.absentSinceMs = null
      } else {
        if (info.absentSinceMs === null) {
          info.absentSinceMs = nowMs
        } else if (nowMs - info.absentSinceMs >= stopDebounceMs) {
          this.dismissedOngoingApps.delete(dismissedAppId)
        }
      }
    }

    // Expire timed cooldowns
    for (const [appId, untilMs] of this.cooldownUntilMs.entries()) {
      if (nowMs >= untilMs) {
        this.cooldownUntilMs.delete(appId)
      }
    }

    // Case 1: Currently recording — handle auto-stop debounce if eligible
    if (this.recordingTarget) {
      this.state = 'recording'
      if (this.recordingTarget.autoStopEligible && this.recordingTarget.appId) {
        const ev = evidenceMap.get(this.recordingTarget.appId)
        if (ev && ev.qualifiesToKeepRecording) {
          this.recordingMissingSinceMs = null
        } else {
          if (this.recordingMissingSinceMs === null) {
            this.recordingMissingSinceMs = nowMs
          } else if (nowMs - this.recordingMissingSinceMs >= stopDebounceMs) {
            autoStop = {
              appId: this.recordingTarget.appId,
              appName: this.recordingTarget.appName || this.recordingTarget.appId,
              reason: 'meeting_ended'
            }
            this.recordingMissingSinceMs = null
          }
        }
      }
      return this.finishStep(prevKey, promptCandidate, autoStartCandidate, autoStop, promptCleared)
    }

    // Case 2: Detection disabled or manual-only mode
    if (!this.config.detection.enabled || this.config.recordingMode === 'manual') {
      this.state = 'disabled'
      this.activeCandidate = null
      this.trackers.clear()
      return this.finishStep(prevKey, promptCandidate, autoStartCandidate, autoStop, promptCleared)
    }

    // Case 3: Active Ask prompt already displayed — keep alive or clear if call ended
    if (this.activeCandidate) {
      const ev = evidenceMap.get(this.activeCandidate.appId)
      if (ev && (ev.qualifiesForStart || ev.qualifiesToKeepRecording)) {
        this.promptMissingSinceMs = null
        this.state = 'prompting'
      } else {
        if (this.promptMissingSinceMs === null) {
          this.promptMissingSinceMs = nowMs
        } else if (nowMs - this.promptMissingSinceMs >= stopDebounceMs) {
          this.activeCandidate = null
          this.promptMissingSinceMs = null
          promptCleared = true
          this.state = 'idle'
        }
      }
      return this.finishStep(prevKey, promptCandidate, autoStartCandidate, autoStop, promptCleared)
    }

    // Case 4: Idle / Candidate accumulation / Cooldown
    const qualifying = Array.from(evidenceMap.values())
      .filter((ev) => ev.qualifiesForStart)
      .filter((ev) => resolveEffectiveAppAction(this.config, ev.descriptor.appId) !== 'ignore')
      .sort((a, b) => evidencePriority(b) - evidencePriority(a))

    const presentIds = new Set(qualifying.map((ev) => ev.descriptor.appId))

    // Age out trackers whose evidence disappeared longer than allowedGapMs
    for (const [appId, tracker] of this.trackers.entries()) {
      if (!presentIds.has(appId)) {
        tracker.wasPresentLastTick = false
        const category = this.resolveCategoryForAppId(appId)
        if (nowMs - tracker.lastSeenMs > getAllowedGapMs(category)) {
          this.trackers.delete(appId)
        }
      }
    }

    let inCooldown = false
    let accumulating = false

    for (const ev of qualifying) {
      const appId = ev.descriptor.appId
      const effectiveAction = resolveEffectiveAppAction(this.config, appId)
      if (effectiveAction === 'ignore') continue

      const cooldownUntil = this.cooldownUntilMs.get(appId) ?? 0
      if (nowMs < cooldownUntil || this.dismissedOngoingApps.has(appId)) {
        inCooldown = true
        this.trackers.delete(appId)
        continue
      }

      const gateMs = getStartGateSec(this.config, ev.descriptor.category) * 1000
      const allowedGapMs = getAllowedGapMs(ev.descriptor.category)

      let tracker = this.trackers.get(appId)
      if (!tracker || nowMs - tracker.lastSeenMs > allowedGapMs) {
        tracker = {
          appId,
          firstSeenMs: nowMs,
          lastSeenMs: nowMs,
          accumulatedMs: 0,
          wasPresentLastTick: true
        }
        this.trackers.set(appId, tracker)
      } else {
        if (tracker.wasPresentLastTick) {
          const dt = Math.max(0, Math.min(nowMs - tracker.lastSeenMs, Math.max(this.config.detection.pollIntervalMs * 2, 10_000)))
          tracker.accumulatedMs += dt
        }
        tracker.lastSeenMs = nowMs
        tracker.wasPresentLastTick = true
      }

      if (gateMs === 0 || tracker.accumulatedMs >= gateMs) {
        const candidate: DetectedMeetingCandidate = {
          candidateId: randomUUID(),
          appId: ev.descriptor.appId,
          appName: ev.descriptor.appName,
          category: ev.descriptor.category,
          pid: ev.primaryPid,
          processName: ev.primaryProcessName,
          windowTitle: ev.matchedWindowTitle,
          hasMicActive: ev.hasMicActive,
          hasRenderActive: ev.hasRenderActive,
          isMutedJoin: ev.isMutedJoin,
          confidence: ev.confidence,
          detectedAt: new Date(nowMs).toISOString(),
          action: effectiveAction
        }

        this.trackers.delete(appId)

        if (effectiveAction === 'auto') {
          autoStartCandidate = candidate
          this.state = 'recording'
        } else {
          this.activeCandidate = candidate
          this.promptMissingSinceMs = null
          promptCandidate = candidate
          this.state = 'prompting'
        }
        return this.finishStep(
          prevKey,
          promptCandidate,
          autoStartCandidate,
          autoStop,
          promptCleared
        )
      }

      accumulating = true
    }

    if (accumulating) {
      this.state = 'candidate'
    } else if (inCooldown) {
      this.state = 'cooldown'
    } else {
      this.state = 'idle'
    }

    return this.finishStep(prevKey, promptCandidate, autoStartCandidate, autoStop, promptCleared)
  }

  private resolveCategoryForAppId(appId: string): MeetingAppCategory {
    if (appId.startsWith('custom:')) return 'custom'
    const preset = MEETING_APP_PRESETS.find((p) => p.id === appId)
    return preset?.category ?? 'im'
  }

  private recomputeIdleOrDisabledState(): void {
    if (!this.config.detection.enabled || this.config.recordingMode === 'manual') {
      this.state = 'disabled'
    } else if (!this.helperAvailable) {
      this.state = 'error'
    } else {
      this.state = 'idle'
    }
  }

  private statusSignature(): string {
    return JSON.stringify([
      this.state,
      this.helperAvailable,
      this.activeCandidate?.candidateId ?? null,
      this.lastError ?? null
    ])
  }

  private finishStep(
    prevKey: string,
    promptCandidate: DetectedMeetingCandidate | null,
    autoStartCandidate: DetectedMeetingCandidate | null,
    autoStop: { appId: string; appName: string; reason: 'meeting_ended' } | null,
    promptCleared: boolean
  ): DetectorStepOutput {
    const status = this.getStatus()
    return {
      status,
      statusChanged: this.statusSignature() !== prevKey,
      promptCandidate,
      autoStartCandidate,
      autoStop,
      promptCleared
    }
  }
}

export interface DetectorEngineCallbacks {
  onStatusChange?: (status: DetectorStatus) => void
  onPrompt?: (candidate: DetectedMeetingCandidate) => void
  onAutoStart?: (candidate: DetectedMeetingCandidate) => void
  onAutoStop?: (info: { appId: string; appName: string; reason: 'meeting_ended' }) => void
  onPromptAccepted?: (candidate: DetectedMeetingCandidate) => void
  onIgnoreApp?: (appId: string) => void
}

export interface DetectorEngineOptions {
  provider: PlatformDetectorProvider
  config: AppConfig
  callbacks?: DetectorEngineCallbacks
  /** On Windows, prefer persistent `detect --watch` stream with automatic polling fallback. */
  preferWinWatch?: boolean
}

export class MeetingDetectorEngine {
  private readonly provider: PlatformDetectorProvider
  private readonly machine: MeetingDetectorStateMachine
  private readonly callbacks: DetectorEngineCallbacks
  private readonly preferWinWatch: boolean

  private config: AppConfig
  private started = false
  private pollTimer: ReturnType<typeof setTimeout> | null = null
  private pollInFlight = false
  private winWatcher: WinDetectWatcher | null = null
  private consecutiveWatchFailures = 0

  public constructor(options: DetectorEngineOptions) {
    this.provider = options.provider
    this.config = options.config
    this.callbacks = options.callbacks ?? {}
    this.preferWinWatch = options.preferWinWatch ?? true
    this.machine = new MeetingDetectorStateMachine(
      options.config,
      options.provider.platform,
      options.provider.isAvailable()
    )
  }

  public start(): void {
    if (this.started) return
    this.started = true
    this.startLoop()
  }

  public async stop(): Promise<void> {
    this.started = false
    this.clearPollTimer()
    if (this.winWatcher) {
      const watcher = this.winWatcher
      this.winWatcher = null
      await watcher.stop()
    }
  }

  public updateConfig(config: AppConfig): void {
    const prevPoll = this.config.detection.pollIntervalMs
    this.config = config
    const prevStatus = this.machine.getStatus()
    const nextStatus = this.machine.updateConfig(config)
    if (prevStatus.state !== nextStatus.state || prevStatus.activeCandidate?.candidateId !== nextStatus.activeCandidate?.candidateId) {
      this.callbacks.onStatusChange?.(nextStatus)
    }

    if (this.started && prevPoll !== config.detection.pollIntervalMs) {
      void this.restartLoop()
    }
  }

  public getStatus(): DetectorStatus {
    return this.machine.getStatus()
  }

  public getLastSnapshot(): DetectionSnapshot | null {
    return this.machine.getLastSnapshot()
  }

  public getTargetForApp(appId?: string): { pid?: number; sinkInputId?: number } {
    return this.machine.getTargetForApp(appId)
  }

  public setRecordingState(active: boolean, target?: ActiveRecordingTarget): void {
    const status = this.machine.setRecordingActive(active, target)
    this.callbacks.onStatusChange?.(status)
  }

  public respondPrompt(candidateId: string, action: PromptResponseAction): void {
    const result = this.machine.respondPrompt(candidateId, action)
    this.callbacks.onStatusChange?.(result.status)
    if (result.acceptedCandidate) {
      this.callbacks.onPromptAccepted?.(result.acceptedCandidate)
    }
    if (result.ignoredAppId) {
      this.callbacks.onIgnoreApp?.(result.ignoredAppId)
    }
  }

  /**
   * Runs one immediate detection poll manually (useful for diagnostics or unit tests).
   */
  public async pollOnce(): Promise<DetectorStepOutput | null> {
    if (this.pollInFlight) return null
    this.pollInFlight = true
    try {
      const snapshot = await this.provider.detectSnapshot()
      return this.handleSnapshot(snapshot)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      const status = this.machine.setHelperAvailable(this.provider.isAvailable(), message)
      this.callbacks.onStatusChange?.(status)
      return null
    } finally {
      this.pollInFlight = false
    }
  }

  private handleSnapshot(snapshot: DetectionSnapshot): DetectorStepOutput {
    const step = this.machine.processSnapshot(snapshot)

    if (step.statusChanged) {
      this.callbacks.onStatusChange?.(step.status)
    }
    if (step.promptCandidate) {
      this.callbacks.onPrompt?.(step.promptCandidate)
    }
    if (step.autoStartCandidate) {
      this.callbacks.onAutoStart?.(step.autoStartCandidate)
    }
    if (step.autoStop) {
      this.callbacks.onAutoStop?.(step.autoStop)
    }

    return step
  }

  private async restartLoop(): Promise<void> {
    this.clearPollTimer()
    if (this.winWatcher) {
      const watcher = this.winWatcher
      this.winWatcher = null
      await watcher.stop()
    }
    if (this.started) {
      this.startLoop()
    }
  }

  private startLoop(): void {
    const intervalMs = Math.max(500, this.config.detection.pollIntervalMs || 2000)

    if (
      this.preferWinWatch &&
      this.provider instanceof WinHelperBridge &&
      this.provider.isAvailable() &&
      this.consecutiveWatchFailures < 3
    ) {
      this.winWatcher = this.provider.watchDetect(intervalMs, {
        onSnapshot: (snapshot) => {
          this.consecutiveWatchFailures = 0
          this.handleSnapshot(snapshot)
        },
        onError: (err) => {
          const status = this.machine.setHelperAvailable(this.provider.isAvailable(), err.message)
          this.callbacks.onStatusChange?.(status)
        },
        onExit: () => {
          this.winWatcher = null
          if (!this.started) return
          this.consecutiveWatchFailures += 1
          this.scheduleNextPoll(intervalMs)
        }
      })
      return
    }

    // Immediate first poll, then schedule subsequent polls
    void this.runPollCycle()
  }

  private async runPollCycle(): Promise<void> {
    if (!this.started) return
    await this.pollOnce()
    if (!this.started) return
    const intervalMs = Math.max(500, this.config.detection.pollIntervalMs || 2000)
    this.scheduleNextPoll(intervalMs)
  }

  private scheduleNextPoll(delayMs: number): void {
    this.clearPollTimer()
    if (!this.started) return
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null
      void this.runPollCycle()
    }, delayMs)
  }

  private clearPollTimer(): void {
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer)
      this.pollTimer = null
    }
  }
}
