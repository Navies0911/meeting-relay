import { describe, expect, it } from 'vitest'
import { createDefaultConfig } from '@shared/presets'
import {
  createNdjsonLineParser,
  evaluateSnapshotEvidence,
  LinuxAudioDetector,
  MeetingDetectorStateMachine,
  parsePactlInfo,
  parsePactlSinks,
  parsePactlSources,
  parsePactlStreams,
  parseProcStatPpid,
  parseWmctrlOutput,
  resolveEffectiveAppAction,
  walkLinuxProcessAncestry,
  WinHelperBridge,
  type DetectionSnapshot,
  type ProcFsReader
} from './index'

describe('Linux PulseAudio 15.99 & PipeWire-Pulse plain-text parsers', () => {
  it('parses pactl list sources and filters Monitor of Sink != n/a', () => {
    const sample = `
Source #0
\tState: RUNNING
\tName: alsa_output.pci-0000_00_1f.3.analog-stereo.monitor
\tDescription: Monitor of Built-in Audio Analog Stereo
\tMonitor of Sink: alsa_output.pci-0000_00_1f.3.analog-stereo
\tProperties:
\t\tdevice.class = "monitor"
\t\tdevice.bus_path = "pci-0000:00:1f.3"

Source #1
\tState: RUNNING
\tName: alsa_input.usb-Blue_Microphones-00.mono-fallback
\tDescription: Yeti Stereo Microphone
\tMonitor of Sink: n/a
\tProperties:
\t\tdevice.class = "sound"
\tPorts:
\t\tanalog-input-mic: Microphone (priority: 8700)
\tActive Port: analog-input-mic
`
    const sources = parsePactlSources(sample)
    expect(sources).toHaveLength(2)
    expect(sources[0].isMonitor).toBe(true)
    expect(sources[0].monitorOfSink).toBe('alsa_output.pci-0000_00_1f.3.analog-stereo')
    expect(sources[0].properties['device.bus_path']).toBe('pci-0000:00:1f.3')

    expect(sources[1].isMonitor).toBe(false)
    expect(sources[1].monitorOfSink).toBeNull()
    expect(sources[1].description).toBe('Yeti Stereo Microphone')
  })

  it('parses pactl info, sinks, source-outputs, and sink-inputs cleanly', () => {
    const info = parsePactlInfo(`
Server String: /run/user/1000/pulse/native
Server Name: PulseAudio (on PipeWire 0.3.48)
Default Sink: alsa_output.pci-0000_00_1f.3.analog-stereo
Default Source: alsa_input.usb-Blue_Microphones-00.mono-fallback
`)
    expect(info.audioBackend).toBe('pipewire')
    expect(info.defaultSource).toBe('alsa_input.usb-Blue_Microphones-00.mono-fallback')
    expect(info.defaultSink).toBe('alsa_output.pci-0000_00_1f.3.analog-stereo')

    const sinks = parsePactlSinks(`
Sink #0
\tState: RUNNING
\tName: alsa_output.pci-0000_00_1f.3.analog-stereo
\tDescription: Built-in Audio Analog Stereo
\tMonitor Source: alsa_output.pci-0000_00_1f.3.analog-stereo.monitor
`)
    expect(sinks).toHaveLength(1)
    expect(sinks[0].description).toBe('Built-in Audio Analog Stereo')

    const sourceOutputs = parsePactlStreams(
      `
Source Output #41
\tSource: 1
\tCorked: no
\tMute: no
\tProperties:
\t\tapplication.name = "Feishu"
\t\tapplication.process.id = "9005"
\t\tapplication.process.binary = "feishu"

Source Output #42
\tSource: 0
\tCorked: no
\tProperties:
\t\tapplication.name = "OBS Studio"
\t\tapplication.process.id = "9999"
\t\tapplication.process.binary = "obs"

Source Output #43
\tSource: 1
\tCorked: yes
\tProperties:
\t\tapplication.name = "Muted App"
\t\tapplication.process.id = "8888"
\t\tapplication.process.binary = "zoom"
`,
      'source-output'
    )
    expect(sourceOutputs).toHaveLength(3)
    expect(sourceOutputs[0].corked).toBe(false)
    expect(sourceOutputs[0].pid).toBe(9005)
    expect(sourceOutputs[2].corked).toBe(true)

    const sinkInputs = parsePactlStreams(
      `
Sink Input #77
\tSink: 0
\tCorked: no
\tProperties:
\t\tapplication.name = "Tencent Meeting"
\t\tapplication.process.id = "7001"
\t\tapplication.process.binary = "wemeetapp"
`,
      'sink-input'
    )
    expect(sinkInputs).toHaveLength(1)
    expect(sinkInputs[0].id).toBe(77)
    expect(sinkInputs[0].pid).toBe(7001)
  })

  it('safely parses /proc/<pid>/stat with spaces and parentheses in comm & walks 6-level ancestry', () => {
    const parsed = parseProcStatPpid('5005 (Web Content (Audio) 2) S 5004 5000 5000 0 -1')
    expect(parsed).toEqual({
      pid: 5005,
      comm: 'Web Content (Audio) 2',
      state: 'S',
      ppid: 5004
    })

    const procTable: Record<
      number,
      { stat: string; comm: string; cmdline: string; exe: string }
    > = {
      5005: {
        stat: '5005 (AudioThread (1)) S 5004 5000',
        comm: 'AudioThread (1)',
        cmdline: '/opt/bytedance/feishu/feishu --type=utility',
        exe: '/opt/bytedance/feishu/feishu'
      },
      5004: { stat: '5004 (utility) S 5003 5000', comm: 'utility', cmdline: 'utility', exe: '/usr/bin/helper' },
      5003: { stat: '5003 (zygote) S 5002 5000', comm: 'zygote', cmdline: 'zygote', exe: '/usr/bin/helper' },
      5002: { stat: '5002 (renderer) S 5001 5000', comm: 'renderer', cmdline: 'renderer', exe: '/usr/bin/helper' },
      5001: { stat: '5001 (bytedance-feish) S 5000 5000', comm: 'bytedance-feish', cmdline: '/opt/bytedance/feishu/bytedance-feishu', exe: '/opt/bytedance/feishu/bytedance-feishu' },
      5000: { stat: '5000 (systemd) S 1 1', comm: 'systemd', cmdline: '/lib/systemd/systemd --user', exe: '/lib/systemd/systemd' }
    }

    const fakeReader: ProcFsReader = {
      readStat: (p) => procTable[p]?.stat ?? null,
      readComm: (p) => procTable[p]?.comm ?? null,
      readCmdline: (p) => procTable[p]?.cmdline ?? null,
      readExe: (p) => procTable[p]?.exe ?? null
    }

    const info = walkLinuxProcessAncestry(5005, 6, fakeReader)
    expect(info.processName).toBe('feishu')
    expect(info.ancestors.map((a) => a.pid)).toEqual([5004, 5003, 5002, 5001, 5000])
    expect(info.ancestors.some((a) => a.name === 'bytedance-feishu')).toBe(true)
  })

  it('filters monitor-source capture streams and corked streams in LinuxAudioDetector', async () => {
    const detector = new LinuxAudioDetector({
      execCommand: async (cmd, args) => {
        if (cmd === 'pactl' && args[1] === 'sources') {
          return `
Source #0
\tName: alsa_output.default.monitor
\tDescription: Monitor of Speakers
\tMonitor of Sink: alsa_output.default
Source #1
\tName: alsa_input.mic
\tDescription: Built-in Mic
\tMonitor of Sink: n/a
`
        }
        if (cmd === 'pactl' && args[1] === 'source-outputs') {
          return `
Source Output #10
\tSource: 0
\tCorked: no
\tProperties:
\t\tapplication.process.id = "111"
\t\tapplication.process.binary = "obs"
Source Output #11
\tSource: 1
\tCorked: yes
\tProperties:
\t\tapplication.process.id = "222"
\t\tapplication.process.binary = "wemeetapp"
Source Output #12
\tSource: 1
\tCorked: no
\tProperties:
\t\tapplication.process.id = "333"
\t\tapplication.process.binary = "feishu"
`
        }
        if (cmd === 'pactl' && args[1] === 'sink-inputs') {
          return `
Sink Input #55
\tSink: 0
\tCorked: no
\tProperties:
\t\tapplication.process.id = "333"
\t\tapplication.process.binary = "feishu"
`
        }
        if (cmd === 'wmctrl') {
          return '0x03200003  0 333 ubuntu 飞书会议 - 商务沟通\n'
        }
        throw new Error(`Unexpected command ${cmd} ${args.join(' ')}`)
      },
      procReader: {
        readStat: () => null,
        readComm: (p) => (p === 333 ? 'feishu' : null),
        readCmdline: () => null,
        readExe: () => null
      }
    })

    const snap = await detector.detectSnapshot()
    expect(snap.captureSessions).toHaveLength(1)
    expect(snap.captureSessions[0].pid).toBe(333)
    expect(snap.renderSessions).toHaveLength(1)
    expect(snap.renderSessions[0].sinkInputId).toBe(55)
    expect(snap.windows).toHaveLength(1)
    expect(snap.windows[0].title).toBe('飞书会议 - 商务沟通')

    expect(parseWmctrlOutput('0x01 0 123 host Google Meet - Weekly Sync')).toHaveLength(1)
  })
})

describe('Cross-platform MeetingDetectorStateMachine rules', () => {
  const makeSnapshot = (
    timestampMs: number,
    partial: Partial<DetectionSnapshot>
  ): DetectionSnapshot => ({
    timestampMs,
    platform: 'win32',
    captureSessions: [],
    renderSessions: [],
    windows: [],
    ...partial
  })

  it('WeChat anti-false-positive: NEVER triggers on mic-only voice message; DOES trigger on duplex or call window', () => {
    const cfg = createDefaultConfig()
    cfg.recordingMode = 'ask'
    cfg.detection.wechatStartGateSec = 2

    // 1. Plain voice message (mic-only, normal chat window)
    const voiceMsgEv = evaluateSnapshotEvidence(
      makeSnapshot(1000, {
        captureSessions: [{ pid: 100, processName: 'WeChat.exe', ancestors: [] }],
        windows: [{ pid: 100, processName: 'WeChat.exe', className: 'WeChatMainWndForPC', title: '微信' }]
      }),
      cfg
    )
    expect(voiceMsgEv.get('wechat')?.qualifiesForStart).toBe(false)

    // 2. Duplex audio (mic + render) -> qualifies even without call window (e.g. Linux Wayland)
    const duplexEv = evaluateSnapshotEvidence(
      makeSnapshot(1000, {
        captureSessions: [{ pid: 100, processName: 'Weixin.exe', ancestors: [] }],
        renderSessions: [{ pid: 100, processName: 'Weixin.exe', ancestors: [] }]
      }),
      cfg
    )
    expect(duplexEv.get('wechat')?.qualifiesForStart).toBe(true)
    expect(duplexEv.get('wechat')?.isMutedJoin).toBe(false)

    // 3. Muted join with WeChat AudioWnd call window + render audio -> qualifies
    const mutedCallEv = evaluateSnapshotEvidence(
      makeSnapshot(1000, {
        renderSessions: [{ pid: 100, processName: 'WeChat.exe', ancestors: [] }],
        windows: [{ pid: 100, processName: 'WeChat.exe', className: 'AudioWnd', title: '语音通话' }]
      }),
      cfg
    )
    expect(mutedCallEv.get('wechat')?.qualifiesForStart).toBe(true)
    expect(mutedCallEv.get('wechat')?.isMutedJoin).toBe(true)
  })

  it('supports dedicated instant start, IM sustained gate with 6s gap tolerance, dismiss cooldown, and stop debounce', () => {
    const cfg = createDefaultConfig()
    cfg.recordingMode = 'auto'
    cfg.detection.dedicatedStartGateSec = 0
    cfg.detection.imStartGateSec = 4
    cfg.detection.stopDebounceSec = 10

    const machine = new MeetingDetectorStateMachine(cfg, 'win32', true)

    // Dedicated instant start (0s) for Tencent Meeting
    const step1 = machine.processSnapshot(
      makeSnapshot(1000, {
        captureSessions: [{ pid: 200, processName: 'wemeetapp.exe', ancestors: [] }]
      })
    )
    expect(step1.autoStartCandidate?.appId).toBe('tencent-meeting')

    // Simulate active recording -> muted user stays alive via render session -> hang up triggers stop after 10s
    machine.setRecordingActive(true, {
      appId: 'tencent-meeting',
      appName: '腾讯会议 / VooV',
      autoStopEligible: true
    })

    const stillAlive = machine.processSnapshot(
      makeSnapshot(5000, {
        renderSessions: [{ pid: 200, processName: 'wemeetapp.exe', ancestors: [] }]
      })
    )
    expect(stillAlive.autoStop).toBeNull()

    const gone0 = machine.processSnapshot(makeSnapshot(10000, {}))
    expect(gone0.autoStop).toBeNull()

    const gone10 = machine.processSnapshot(makeSnapshot(20000, {}))
    expect(gone10.autoStop?.appId).toBe('tencent-meeting')

    // Reset to idle and test IM sustained gate + 4s gap tolerance + ask dismiss cooldown
    machine.setRecordingActive(false)
    cfg.recordingMode = 'ask'
    machine.updateConfig(cfg)

    const feishuSnap = (t: number, active: boolean) =>
      makeSnapshot(t, {
        captureSessions: active
          ? [
              {
                pid: 305,
                processName: 'chrome',
                ancestors: [{ pid: 300, name: 'bytedance-feishu' }]
              }
            ]
          : []
      })

    expect(machine.processSnapshot(feishuSnap(30000, true)).promptCandidate).toBeNull()
    expect(machine.processSnapshot(feishuSnap(32000, true)).promptCandidate).toBeNull() // 2s accumulated
    // 4s gap (<= 6s allowed gap!) should not reset progress
    expect(machine.processSnapshot(feishuSnap(34000, false)).promptCandidate).toBeNull()
    expect(machine.processSnapshot(feishuSnap(36000, true)).promptCandidate).toBeNull()
    const prompted = machine.processSnapshot(feishuSnap(38000, true)) // 4s accumulated -> triggers!
    expect(prompted.promptCandidate?.appId).toBe('feishu')

    // Dismissing sets cooldown and does NOT re-prompt for the ongoing call
    const resp = machine.respondPrompt(prompted.promptCandidate!.candidateId, 'dismiss', 38000)
    expect(resp.status.state).toBe('cooldown')
    expect(machine.processSnapshot(feishuSnap(40000, true)).promptCandidate).toBeNull()
  })

  it('honors browser meeting title filter, custom processes, and manual mode override', () => {
    const cfg = createDefaultConfig()
    cfg.recordingMode = 'manual'
    // Even though browser.defaultAction is 'ask', global 'manual' must disable all triggers!
    expect(resolveEffectiveAppAction(cfg, 'browser')).toBe('ignore')

    cfg.recordingMode = 'ask'
    cfg.detection.customProcessNames = ['discord.exe']

    const browserMeeting = evaluateSnapshotEvidence(
      makeSnapshot(1000, {
        captureSessions: [{ pid: 400, processName: 'msedge.exe', ancestors: [] }],
        windows: [{ pid: 400, processName: 'msedge.exe', title: 'Google Meet - Q4 Client Review' }]
      }),
      cfg
    )
    expect(browserMeeting.get('browser')?.qualifiesForStart).toBe(true)

    const browserYouTube = evaluateSnapshotEvidence(
      makeSnapshot(1000, {
        captureSessions: [{ pid: 400, processName: 'msedge.exe', ancestors: [] }],
        windows: [{ pid: 400, processName: 'msedge.exe', title: 'YouTube - Music' }]
      }),
      cfg
    )
    expect(browserYouTube.get('browser')?.qualifiesForStart).toBe(false)

    const customMatch = evaluateSnapshotEvidence(
      makeSnapshot(1000, {
        captureSessions: [{ pid: 500, processName: 'Discord.exe', ancestors: [] }]
      }),
      cfg
    )
    expect(customMatch.get('custom:discord')?.qualifiesForStart).toBe(true)
  })

  it('parses fragmented NDJSON chunks cleanly and discovers Windows helper binary when present', async () => {
    const lines: string[] = []
    const parser = createNdjsonLineParser((line) => lines.push(line))
    parser.push('{"a":1}\r\n{"b":')
    parser.push('2}\n\n{"c":3}')
    parser.flush()
    expect(lines).toEqual(['{"a":1}', '{"b":2}', '{"c":3}'])

    if (process.platform === 'win32') {
      const bridge = new WinHelperBridge({ cwd: 'C:\\Windows\\Temp' })
      expect(bridge.isAvailable()).toBe(true)
      const devices = await bridge.listDevices()
      expect(devices.platform).toBe('win32')
      expect(devices.audioBackend).toBe('wasapi')
      expect(devices.error).toBeUndefined()
    }
  })
})
