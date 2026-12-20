/**
 * Native Linux meeting detector & audio device enumerator.
 *
 * Designed to work identically on Ubuntu 22.04 PulseAudio 15.99 AND PipeWire-Pulse:
 *  - NEVER relies on `pactl -f json` (uses `LC_ALL=C` plain-text parsing).
 *  - Caches `pactl list sources` for 10s to filter out `.monitor` / `Monitor of Sink != n/a`
 *    capture streams so screen sharing or loopback recording never falsely triggers.
 *  - Ignores `Corked: yes` streams in `source-outputs` and `sink-inputs`.
 *  - Records `sinkInputId` on render sessions for per-app `parec --monitor-stream=<id>`.
 *  - Walks up to 6 levels of `/proc/<pid>` ancestry (`stat`, `comm`, `cmdline`, `exe`) to
 *    resolve Electron/Flatpak/AppImage helper subprocesses back to their real meeting app.
 *  - Optional X11 window listing via `wmctrl -lp` with `xprop` fallback; silently returns
 *    `[]` on Wayland or when tools are absent.
 */

import { execFile } from 'node:child_process'
import { readFileSync, readlinkSync } from 'node:fs'
import { basename } from 'node:path'
import type { AudioDeviceInfo, AudioDeviceList } from '@shared/types'
import type {
  DetectionSnapshot,
  NormalizedAudioSession,
  NormalizedWindow,
  PlatformDetectorProvider,
  ProcessAncestor
} from './types'

const SELF_IGNORED_BINARIES = new Set([
  'parec',
  'pacat',
  'pw-record',
  'pw-cat',
  'meeting-relay',
  'pavucontrol',
  'gnome-control-center',
  'plasma-pa',
  'kded5',
  'kded6'
])

export interface PactlSourceInfo {
  index: number
  name: string
  description: string
  state: string
  monitorOfSink: string | null
  isMonitor: boolean
  properties: Record<string, string>
}

export interface PactlSinkInfo {
  index: number
  name: string
  description: string
  state: string
  monitorSource?: string
  properties: Record<string, string>
}

export interface PactlServerInfo {
  serverName: string
  audioBackend: 'pulseaudio' | 'pipewire' | 'unknown'
  defaultSource: string
  defaultSink: string
}

export interface PactlStreamInfo {
  kind: 'source-output' | 'sink-input'
  id: number
  deviceIndex: number | null
  corked: boolean
  muted: boolean
  driver: string
  properties: Record<string, string>
  pid: number | null
  processBinary: string
  applicationName: string
  mediaName: string
  mediaRole: string
}

export interface ProcStatParsed {
  pid: number
  comm: string
  state: string
  ppid: number
}

export interface ProcFsReader {
  readStat(pid: number): string | null
  readComm(pid: number): string | null
  readCmdline(pid: number): string | null
  readExe(pid: number): string | null
}

export interface LinuxProcessInfo {
  pid: number
  processName: string
  comm: string
  exePath?: string
  cmdline?: string
  ancestors: ProcessAncestor[]
}

export interface WmctrlWindowEntry {
  windowId: string
  desktop: string
  pid: number
  host: string
  title: string
}

export interface CommandRunner {
  (cmd: string, args: string[], timeoutMs?: number): Promise<string>
}

function unquotePactlProperty(rawValue: string): string {
  const trimmed = rawValue.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\')
  }
  return trimmed
}

function parsePropertyLine(line: string): [string, string] | null {
  const eqIdx = line.indexOf('=')
  if (eqIdx <= 0) {
    return null
  }
  const key = line.slice(0, eqIdx).trim()
  if (!key || !/^[A-Za-z0-9._-]+$/.test(key)) {
    return null
  }
  const value = unquotePactlProperty(line.slice(eqIdx + 1))
  return [key, value]
}

/**
 * Pure parser for `pactl list sources` (PulseAudio 15.99 & PipeWire-Pulse plain-text output).
 */
export function parsePactlSources(stdout: string): PactlSourceInfo[] {
  const results: PactlSourceInfo[] = []
  const lines = stdout.split(/\r?\n/)

  let current: PactlSourceInfo | null = null
  let inProperties = false

  for (const rawLine of lines) {
    const headerMatch = /^Source #(\d+)\s*$/i.exec(rawLine.trim())
    if (headerMatch) {
      if (current) {
        finalizeSource(current)
        results.push(current)
      }
      current = {
        index: Number.parseInt(headerMatch[1], 10),
        name: '',
        description: '',
        state: '',
        monitorOfSink: null,
        isMonitor: false,
        properties: {}
      }
      inProperties = false
      continue
    }

    if (!current) {
      continue
    }

    const trimmed = rawLine.trim()
    if (!trimmed) {
      continue
    }

    // Detect leaving Properties section when a top-level (single indent) section header starts
    if (inProperties) {
      const prop = parsePropertyLine(trimmed)
      if (prop && /^(\t\t|\s{2,})/.test(rawLine)) {
        current.properties[prop[0]] = prop[1]
        continue
      }
      if (/^[A-Za-z][A-Za-z0-9 _/-]*:\s*/.test(trimmed)) {
        inProperties = false
      } else if (prop) {
        current.properties[prop[0]] = prop[1]
        continue
      }
    }

    if (trimmed === 'Properties:') {
      inProperties = true
      continue
    }

    const kvMatch = /^([A-Za-z][A-Za-z0-9 _/-]*):\s*(.*)$/.exec(trimmed)
    if (!kvMatch) {
      continue
    }
    const key = kvMatch[1].trim().toLowerCase()
    const val = kvMatch[2].trim()

    if (key === 'name') {
      current.name = val
    } else if (key === 'description') {
      current.description = val
    } else if (key === 'state') {
      current.state = val
    } else if (key === 'monitor of sink') {
      if (val && val.toLowerCase() !== 'n/a') {
        current.monitorOfSink = val
      } else {
        current.monitorOfSink = null
      }
    }
  }

  if (current) {
    finalizeSource(current)
    results.push(current)
  }

  return results
}

function finalizeSource(source: PactlSourceInfo): void {
  if (!source.description) {
    source.description = source.properties['device.description'] || source.name
  }
  const deviceClass = (source.properties['device.class'] ?? '').toLowerCase()
  source.isMonitor =
    source.monitorOfSink !== null ||
    source.name.toLowerCase().endsWith('.monitor') ||
    deviceClass === 'monitor'
}

/**
 * Pure parser for `pactl list sinks` (PulseAudio 15.99 & PipeWire-Pulse plain-text output).
 */
export function parsePactlSinks(stdout: string): PactlSinkInfo[] {
  const results: PactlSinkInfo[] = []
  const lines = stdout.split(/\r?\n/)

  let current: PactlSinkInfo | null = null
  let inProperties = false

  for (const rawLine of lines) {
    const headerMatch = /^Sink #(\d+)\s*$/i.exec(rawLine.trim())
    if (headerMatch) {
      if (current) {
        if (!current.description) {
          current.description = current.properties['device.description'] || current.name
        }
        results.push(current)
      }
      current = {
        index: Number.parseInt(headerMatch[1], 10),
        name: '',
        description: '',
        state: '',
        properties: {}
      }
      inProperties = false
      continue
    }

    if (!current) {
      continue
    }

    const trimmed = rawLine.trim()
    if (!trimmed) {
      continue
    }

    if (inProperties) {
      const prop = parsePropertyLine(trimmed)
      if (prop && /^(\t\t|\s{2,})/.test(rawLine)) {
        current.properties[prop[0]] = prop[1]
        continue
      }
      if (/^[A-Za-z][A-Za-z0-9 _/-]*:\s*/.test(trimmed)) {
        inProperties = false
      } else if (prop) {
        current.properties[prop[0]] = prop[1]
        continue
      }
    }

    if (trimmed === 'Properties:') {
      inProperties = true
      continue
    }

    const kvMatch = /^([A-Za-z][A-Za-z0-9 _/-]*):\s*(.*)$/.exec(trimmed)
    if (!kvMatch) {
      continue
    }
    const key = kvMatch[1].trim().toLowerCase()
    const val = kvMatch[2].trim()

    if (key === 'name') {
      current.name = val
    } else if (key === 'description') {
      current.description = val
    } else if (key === 'state') {
      current.state = val
    } else if (key === 'monitor source') {
      current.monitorSource = val
    }
  }

  if (current) {
    if (!current.description) {
      current.description = current.properties['device.description'] || current.name
    }
    results.push(current)
  }

  return results
}

/**
 * Pure parser for `pactl info`.
 */
export function parsePactlInfo(stdout: string): PactlServerInfo {
  let serverName = ''
  let defaultSource = ''
  let defaultSink = ''

  for (const rawLine of stdout.split(/\r?\n/)) {
    const idx = rawLine.indexOf(':')
    if (idx <= 0) continue
    const key = rawLine.slice(0, idx).trim().toLowerCase()
    const value = rawLine.slice(idx + 1).trim()
    if (key === 'server name') {
      serverName = value
    } else if (key === 'default source') {
      defaultSource = value
    } else if (key === 'default sink') {
      defaultSink = value
    }
  }

  let audioBackend: 'pulseaudio' | 'pipewire' | 'unknown' = 'unknown'
  if (/pipewire/i.test(serverName)) {
    audioBackend = 'pipewire'
  } else if (/pulseaudio/i.test(serverName)) {
    audioBackend = 'pulseaudio'
  }

  return {
    serverName,
    audioBackend,
    defaultSource,
    defaultSink
  }
}

/**
 * Pure parser for `pactl list source-outputs` and `pactl list sink-inputs`.
 * Works identically on Ubuntu 22.04 PulseAudio 15.99 and PipeWire-Pulse.
 */
export function parsePactlStreams(
  stdout: string,
  kind: 'source-output' | 'sink-input'
): PactlStreamInfo[] {
  const results: PactlStreamInfo[] = []
  const lines = stdout.split(/\r?\n/)
  const headerRegex =
    kind === 'source-output' ? /^Source Output #(\d+)\s*$/i : /^Sink Input #(\d+)\s*$/i
  const deviceKey = kind === 'source-output' ? 'source' : 'sink'

  let current: PactlStreamInfo | null = null
  let inProperties = false

  const finalize = (item: PactlStreamInfo): void => {
    const rawPid = item.properties['application.process.id']
    const parsedPid = rawPid ? Number.parseInt(rawPid, 10) : Number.NaN
    item.pid = Number.isInteger(parsedPid) && parsedPid > 0 ? parsedPid : null
    item.processBinary = item.properties['application.process.binary'] ?? ''
    item.applicationName = item.properties['application.name'] ?? ''
    item.mediaName = item.properties['media.name'] ?? ''
    item.mediaRole = item.properties['media.role'] ?? ''
  }

  for (const rawLine of lines) {
    const headerMatch = headerRegex.exec(rawLine.trim())
    if (headerMatch) {
      if (current) {
        finalize(current)
        results.push(current)
      }
      current = {
        kind,
        id: Number.parseInt(headerMatch[1], 10),
        deviceIndex: null,
        corked: false,
        muted: false,
        driver: '',
        properties: {},
        pid: null,
        processBinary: '',
        applicationName: '',
        mediaName: '',
        mediaRole: ''
      }
      inProperties = false
      continue
    }

    if (!current) {
      continue
    }

    const trimmed = rawLine.trim()
    if (!trimmed) {
      continue
    }

    if (inProperties) {
      const prop = parsePropertyLine(trimmed)
      if (prop && /^(\t\t|\s{2,})/.test(rawLine)) {
        current.properties[prop[0]] = prop[1]
        continue
      }
      if (/^[A-Za-z][A-Za-z0-9 _/-]*:\s*/.test(trimmed)) {
        inProperties = false
      } else if (prop) {
        current.properties[prop[0]] = prop[1]
        continue
      }
    }

    if (trimmed === 'Properties:') {
      inProperties = true
      continue
    }

    const kvMatch = /^([A-Za-z][A-Za-z0-9 _/-]*):\s*(.*)$/.exec(trimmed)
    if (!kvMatch) {
      continue
    }

    const key = kvMatch[1].trim().toLowerCase()
    const val = kvMatch[2].trim()

    if (key === deviceKey) {
      const parsed = Number.parseInt(val, 10)
      current.deviceIndex = Number.isInteger(parsed) ? parsed : null
    } else if (key === 'corked') {
      current.corked = val.toLowerCase() === 'yes'
    } else if (key === 'mute') {
      current.muted = val.toLowerCase() === 'yes'
    } else if (key === 'driver') {
      current.driver = val
    }
  }

  if (current) {
    finalize(current)
    results.push(current)
  }

  return results
}

/**
 * Pure parser for `/proc/<pid>/stat` that safely extracts `ppid` AFTER the LAST `)`
 * in `comm` (handling process names containing spaces and parentheses).
 */
export function parseProcStatPpid(statContent: string): ProcStatParsed | null {
  const firstOpen = statContent.indexOf('(')
  const lastClose = statContent.lastIndexOf(')')
  if (firstOpen <= 0 || lastClose <= firstOpen) {
    return null
  }

  const pid = Number.parseInt(statContent.slice(0, firstOpen).trim(), 10)
  if (!Number.isInteger(pid) || pid <= 0) {
    return null
  }

  const comm = statContent.slice(firstOpen + 1, lastClose)
  const rest = statContent.slice(lastClose + 1).trim()
  if (!rest) {
    return null
  }

  const fields = rest.split(/\s+/)
  if (fields.length < 2) {
    return null
  }

  const state = fields[0]
  const ppid = Number.parseInt(fields[1], 10)
  if (!Number.isInteger(ppid) || ppid < 0) {
    return null
  }

  return { pid, comm, state, ppid }
}

/**
 * Pure parser for `wmctrl -lp` output:
 * `<windowId> <desktop> <pid> <hostname> <window title...>`
 */
export function parseWmctrlOutput(stdout: string): WmctrlWindowEntry[] {
  const windows: WmctrlWindowEntry[] = []
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const match = /^(0x[0-9a-fA-F]+)\s+(-?\d+)\s+(\d+)\s+(\S+)\s*(.*)$/.exec(line)
    if (!match) continue
    const pid = Number.parseInt(match[3], 10)
    const title = match[5].trim()
    if (!Number.isInteger(pid) || pid <= 0 || !title) continue
    windows.push({
      windowId: match[1],
      desktop: match[2],
      pid,
      host: match[4],
      title
    })
  }
  return windows
}

const defaultProcFsReader: ProcFsReader = {
  readStat(pid: number): string | null {
    try {
      return readFileSync(`/proc/${pid}/stat`, 'utf8')
    } catch {
      return null
    }
  },
  readComm(pid: number): string | null {
    try {
      return readFileSync(`/proc/${pid}/comm`, 'utf8').trim()
    } catch {
      return null
    }
  },
  readCmdline(pid: number): string | null {
    try {
      const buf = readFileSync(`/proc/${pid}/cmdline`)
      if (buf.length === 0) return null
      return buf
        .toString('utf8')
        .replace(/\0+/g, ' ')
        .trim()
    } catch {
      return null
    }
  },
  readExe(pid: number): string | null {
    try {
      const target = readlinkSync(`/proc/${pid}/exe`)
      return target.replace(/ \(deleted\)$/, '')
    } catch {
      return null
    }
  }
}

function cleanExeBasename(exePath?: string): string {
  if (!exePath) return ''
  return basename(exePath.replace(/ \(deleted\)$/, '')).trim()
}

function deriveEffectiveProcessName(
  exePath: string | undefined,
  comm: string,
  cmdline: string | undefined,
  fallback = ''
): string {
  const exeBase = cleanExeBasename(exePath)
  if (exeBase) {
    return exeBase
  }
  if (comm) {
    return comm
  }
  if (cmdline) {
    const firstArg = cmdline.split(/\s+/)[0]
    if (firstArg) {
      return basename(firstArg)
    }
  }
  return fallback
}

/**
 * Walks up to `maxDepth` (default 6) parent PIDs in `/proc` using `stat`, `comm`, `cmdline`,
 * and `exe` symlink so Electron/Flatpak/AppImage audio subprocesses resolve reliably.
 */
export function walkLinuxProcessAncestry(
  pid: number,
  maxDepth = 6,
  reader: ProcFsReader = defaultProcFsReader,
  fallbackName = ''
): LinuxProcessInfo {
  const readSingle = (
    targetPid: number
  ): { comm: string; exePath?: string; cmdline?: string; ppid: number | null } => {
    const statRaw = reader.readStat(targetPid)
    const parsedStat = statRaw ? parseProcStatPpid(statRaw) : null
    const comm = reader.readComm(targetPid)?.trim() || parsedStat?.comm || ''
    const cmdline = reader.readCmdline(targetPid)?.trim() || undefined
    const exePath = reader.readExe(targetPid)?.trim() || undefined
    return {
      comm,
      exePath,
      cmdline,
      ppid: parsedStat ? parsedStat.ppid : null
    }
  }

  const self = readSingle(pid)
  const selfName = deriveEffectiveProcessName(self.exePath, self.comm, self.cmdline, fallbackName)
  const ancestors: ProcessAncestor[] = []
  const visited = new Set<number>([pid])

  let currentPpid = self.ppid
  for (let depth = 0; depth < maxDepth; depth++) {
    if (currentPpid === null || currentPpid <= 1 || visited.has(currentPpid)) {
      break
    }
    visited.add(currentPpid)

    const parent = readSingle(currentPpid)
    const parentName = deriveEffectiveProcessName(parent.exePath, parent.comm, parent.cmdline)
    if (!parentName && !parent.exePath && !parent.cmdline && parent.ppid === null) {
      break
    }

    ancestors.push({
      pid: currentPpid,
      name: parentName || String(currentPpid),
      exePath: parent.exePath,
      cmdline: parent.cmdline
    })

    currentPpid = parent.ppid
  }

  return {
    pid,
    processName: selfName,
    comm: self.comm,
    exePath: self.exePath,
    cmdline: self.cmdline,
    ancestors
  }
}

function defaultExecCommand(cmd: string, args: string[], timeoutMs = 4000): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    execFile(
      cmd,
      args,
      {
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        env: {
          ...process.env,
          LC_ALL: 'C',
          LANG: 'C'
        }
      },
      (err, stdout) => {
        if (err) {
          reject(err)
          return
        }
        resolve(stdout)
      }
    )
  })
}

function isSelfOrIgnoredStream(stream: PactlStreamInfo, procName: string): boolean {
  if (stream.pid !== null && stream.pid === process.pid) {
    return true
  }
  const binary = (stream.processBinary || procName || '').toLowerCase()
  const appName = (stream.applicationName || '').toLowerCase()
  const mediaName = (stream.mediaName || '').toLowerCase()

  if (SELF_IGNORED_BINARIES.has(binary)) {
    return true
  }
  if (appName.includes('meeting relay') || mediaName.includes('peak detect')) {
    return true
  }
  return false
}

export interface LinuxDetectorOptions {
  execCommand?: CommandRunner
  procReader?: ProcFsReader
  sourcesCacheTtlMs?: number
}

export class LinuxAudioDetector implements PlatformDetectorProvider {
  public readonly platform = 'linux' as const
  private readonly execCommand: CommandRunner
  private readonly procReader: ProcFsReader
  private readonly sourcesCacheTtlMs: number

  private cachedSources: PactlSourceInfo[] | null = null
  private cachedSourcesAt = 0
  private pactlAvailable: boolean | null = null

  public constructor(options: LinuxDetectorOptions = {}) {
    this.execCommand = options.execCommand ?? defaultExecCommand
    this.procReader = options.procReader ?? defaultProcFsReader
    this.sourcesCacheTtlMs = options.sourcesCacheTtlMs ?? 10_000
  }

  public isAvailable(): boolean {
    if (process.platform !== 'linux' && this.execCommand === defaultExecCommand) {
      return false
    }
    return this.pactlAvailable !== false
  }

  public invalidateSourcesCache(): void {
    this.cachedSources = null
    this.cachedSourcesAt = 0
  }

  private async getSources(forceRefresh = false): Promise<PactlSourceInfo[]> {
    const now = Date.now()
    if (
      !forceRefresh &&
      this.cachedSources !== null &&
      now - this.cachedSourcesAt < this.sourcesCacheTtlMs
    ) {
      return this.cachedSources
    }

    const stdout = await this.execCommand('pactl', ['list', 'sources'], 4000)
    const parsed = parsePactlSources(stdout)
    this.cachedSources = parsed
    this.cachedSourcesAt = now
    this.pactlAvailable = true
    return parsed
  }

  public async listDevices(): Promise<AudioDeviceList> {
    try {
      const [infoStdout, sources, sinksStdout] = await Promise.all([
        this.execCommand('pactl', ['info'], 4000),
        this.getSources(true),
        this.execCommand('pactl', ['list', 'sinks'], 4000)
      ])

      const info = parsePactlInfo(infoStdout)
      const sinks = parsePactlSinks(sinksStdout)
      this.pactlAvailable = true

      // Filter `.monitor` sources out of microphone list so loopbacks never appear as mics
      const microphones: AudioDeviceInfo[] = sources
        .filter((s) => !s.isMonitor)
        .map((s) => ({
          id: s.name,
          name: s.description || s.name,
          isDefault: s.name === info.defaultSource
        }))

      const outputs: AudioDeviceInfo[] = sinks.map((s) => ({
        id: s.name,
        name: s.description || s.name,
        isDefault: s.name === info.defaultSink
      }))

      return {
        platform: 'linux',
        supportsProcessLoopback: true,
        audioBackend: info.audioBackend,
        microphones,
        outputs
      }
    } catch (err) {
      this.pactlAvailable = false
      return {
        platform: 'linux',
        supportsProcessLoopback: false,
        audioBackend: 'unknown',
        microphones: [],
        outputs: [],
        error: err instanceof Error ? err.message : String(err)
      }
    }
  }

  public async detectSnapshot(): Promise<DetectionSnapshot> {
    const [sources, sourceOutputsStdout, sinkInputsStdout, windows] = await Promise.all([
      this.getSources(false),
      this.execCommand('pactl', ['list', 'source-outputs'], 4000),
      this.execCommand('pactl', ['list', 'sink-inputs'], 4000),
      this.listX11WindowsSafe()
    ])

    this.pactlAvailable = true

    const sourceByIndex = new Map<number, PactlSourceInfo>()
    for (const src of sources) {
      sourceByIndex.set(src.index, src)
    }

    const rawSourceOutputs = parsePactlStreams(sourceOutputsStdout, 'source-output')
    const rawSinkInputs = parsePactlStreams(sinkInputsStdout, 'sink-input')

    const procCache = new Map<number, LinuxProcessInfo>()
    const getProcInfo = (pid: number, fallback: string): LinuxProcessInfo => {
      const existing = procCache.get(pid)
      if (existing) return existing
      const walked = walkLinuxProcessAncestry(pid, 6, this.procReader, fallback)
      procCache.set(pid, walked)
      return walked
    }

    const captureSessions: NormalizedAudioSession[] = []
    for (const stream of rawSourceOutputs) {
      if (stream.corked) {
        continue
      }
      // Exclude streams reading from a `.monitor` source (Monitor of Sink != n/a)
      if (stream.deviceIndex !== null) {
        const source = sourceByIndex.get(stream.deviceIndex)
        if (source?.isMonitor) {
          continue
        }
      }
      const fallbackName = stream.processBinary || stream.applicationName
      if (isSelfOrIgnoredStream(stream, fallbackName)) {
        continue
      }

      const procInfo =
        stream.pid !== null
          ? getProcInfo(stream.pid, fallbackName)
          : {
              pid: 0,
              processName: fallbackName,
              comm: fallbackName,
              ancestors: []
            }

      if (isSelfOrIgnoredStream(stream, procInfo.processName)) {
        continue
      }

      captureSessions.push({
        pid: procInfo.pid,
        processName: procInfo.processName || fallbackName,
        exePath: procInfo.exePath,
        cmdline: procInfo.cmdline,
        ancestors: procInfo.ancestors,
        sourceOutputId: stream.id,
        appNameHint: stream.applicationName || stream.mediaName || undefined
      })
    }

    const renderSessions: NormalizedAudioSession[] = []
    for (const stream of rawSinkInputs) {
      if (stream.corked) {
        continue
      }
      const fallbackName = stream.processBinary || stream.applicationName
      if (isSelfOrIgnoredStream(stream, fallbackName)) {
        continue
      }

      const procInfo =
        stream.pid !== null
          ? getProcInfo(stream.pid, fallbackName)
          : {
              pid: 0,
              processName: fallbackName,
              comm: fallbackName,
              ancestors: []
            }

      if (isSelfOrIgnoredStream(stream, procInfo.processName)) {
        continue
      }

      renderSessions.push({
        pid: procInfo.pid,
        processName: procInfo.processName || fallbackName,
        exePath: procInfo.exePath,
        cmdline: procInfo.cmdline,
        ancestors: procInfo.ancestors,
        sinkInputId: stream.id,
        appNameHint: stream.applicationName || stream.mediaName || undefined
      })
    }

    return {
      timestampMs: Date.now(),
      platform: 'linux',
      captureSessions,
      renderSessions,
      windows
    }
  }

  /**
   * Finds the best active PulseAudio/PipeWire `sinkInputId` for a target PID or process tree,
   * enabling per-app recording via `parec --monitor-stream=<sinkInputId>`.
   */
  public async findActiveSinkInputForPid(targetPid: number): Promise<number | null> {
    if (!Number.isInteger(targetPid) || targetPid <= 0) {
      return null
    }

    try {
      const stdout = await this.execCommand('pactl', ['list', 'sink-inputs'], 3000)
      const streams = parsePactlStreams(stdout, 'sink-input').filter((s) => !s.corked)
      if (streams.length === 0) {
        return null
      }

      // 1. Direct PID match
      const direct = streams.find((s) => s.pid === targetPid)
      if (direct) {
        return direct.id
      }

      // 2. Same process tree match (either stream descends from targetPid, or shares targetPid's root app)
      const targetInfo = walkLinuxProcessAncestry(targetPid, 6, this.procReader)
      const targetLineagePids = new Set<number>([
        targetPid,
        ...targetInfo.ancestors.map((a) => a.pid)
      ])
      const targetName = targetInfo.processName.toLowerCase()

      for (const stream of streams) {
        if (stream.pid === null) continue
        const info = walkLinuxProcessAncestry(
          stream.pid,
          6,
          this.procReader,
          stream.processBinary
        )
        if (
          info.ancestors.some((a) => a.pid === targetPid) ||
          targetLineagePids.has(stream.pid)
        ) {
          return stream.id
        }
        if (
          targetName &&
          (info.processName.toLowerCase() === targetName ||
            info.ancestors.some((a) => a.name.toLowerCase() === targetName))
        ) {
          return stream.id
        }
      }
    } catch {
      return null
    }

    return null
  }

  /**
   * Optional X11 window listing (`wmctrl -lp` with `xprop` fallback).
   * Silently returns `[]` on Wayland or when X11 tools are unavailable; never throws.
   */
  public async listX11WindowsSafe(): Promise<NormalizedWindow[]> {
    // Skip X11 probing when DISPLAY is completely unset (pure headless / non-XWayland)
    if (this.execCommand === defaultExecCommand && !process.env.DISPLAY) {
      return []
    }

    try {
      const wmctrlOut = await this.execCommand('wmctrl', ['-lp'], 1500)
      const entries = parseWmctrlOutput(wmctrlOut)
      return entries.map((entry) => {
        const proc = walkLinuxProcessAncestry(entry.pid, 2, this.procReader)
        return {
          pid: entry.pid,
          processName: proc.processName,
          title: entry.title
        }
      })
    } catch {
      // Fallback to xprop if wmctrl is not installed
    }

    try {
      const rootOut = await this.execCommand('xprop', ['-root', '_NET_CLIENT_LIST'], 1500)
      const ids = rootOut.match(/0x[0-9a-fA-F]+/g)
      if (!ids || ids.length === 0) {
        return []
      }

      // Limit probing to avoid spawning excessive subprocesses on crowded desktops
      const boundedIds = ids.slice(0, 32)
      const windows: NormalizedWindow[] = []

      await Promise.all(
        boundedIds.map(async (winId) => {
          try {
            const propOut = await this.execCommand(
              'xprop',
              ['-id', winId, '_NET_WM_PID', '_NET_WM_NAME', 'WM_NAME', 'WM_CLASS'],
              1000
            )
            const pidMatch = /_NET_WM_PID\([^)]+\)\s*=\s*(\d+)/.exec(propOut)
            const nameMatch =
              /_NET_WM_NAME\([^)]+\)\s*=\s*"([^"]+)"/.exec(propOut) ??
              /WM_NAME\([^)]+\)\s*=\s*"([^"]+)"/.exec(propOut)
            const classMatch = /WM_CLASS\([^)]+\)\s*=\s*"([^"]+)"(?:,\s*"([^"]+)")?/.exec(propOut)

            const pid = pidMatch ? Number.parseInt(pidMatch[1], 10) : 0
            const title = nameMatch ? nameMatch[1].trim() : ''
            const className = classMatch ? classMatch[2] || classMatch[1] : undefined
            if (!title && !className) return

            const proc =
              pid > 0 ? walkLinuxProcessAncestry(pid, 2, this.procReader) : { processName: '' }
            windows.push({
              pid,
              processName: proc.processName || className || '',
              className,
              title
            })
          } catch {
            // Ignore transient window destruction errors.
          }
        })
      )

      return windows
    } catch {
      return []
    }
  }
}
