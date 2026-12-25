import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Headphones,
  Loader2,
  Mic,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  Volume2,
  VolumeX
} from 'lucide-react'
import { t } from '../../../shared/i18n'
import type { LocaleCode, MeetingDetail } from '../../../shared/types'
import { formatDuration } from '../lib/format'
import { ui } from '../lib/uiText'

export type TrackMixMode = 'mixed' | 'system' | 'mic'

interface AudioPlayerProps {
  meeting: MeetingDetail
  locale: LocaleCode
  seekRequest: { sec: number; nonce: number } | null
  onTimeUpdate?: (sec: number) => void
}

const SPEEDS = [0.75, 1, 1.25, 1.5, 2]
const WAVE_BUCKETS = 110

function buildFallbackPeaks(seedStr: string, count: number): number[] {
  let seed = 0
  for (let i = 0; i < seedStr.length; i++) {
    seed = (seed * 31 + seedStr.charCodeAt(i)) >>> 0
  }
  const out: number[] = []
  for (let i = 0; i < count; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0
    const norm = (seed % 1000) / 1000
    const wave = 0.2 + 0.55 * Math.sin(i * 0.28) * Math.sin(i * 0.28) + norm * 0.25
    out.push(Math.max(0.1, Math.min(0.95, wave)))
  }
  return out
}

export function AudioPlayer({
  meeting,
  locale,
  seekRequest,
  onTimeUpdate
}: AudioPlayerProps) {
  const hasMic = Boolean(meeting.audioFiles?.mic?.exists || meeting.hasMicAudio)
  const hasSys = Boolean(meeting.audioFiles?.system?.exists || meeting.hasSystemAudio)
  const hasDual = hasMic && hasSys
  const hasAnyAudio = hasMic || hasSys

  const [micUrl, setMicUrl] = useState<string | null>(null)
  const [sysUrl, setSysUrl] = useState<string | null>(null)
  const [micPeaks, setMicPeaks] = useState<number[]>([])
  const [sysPeaks, setSysPeaks] = useState<number[]>([])
  const [loadingMedia, setLoadingMedia] = useState(false)
  const [loadError, setLoadError] = useState(false)

  const [mixMode, setMixMode] = useState<TrackMixMode>(
    hasDual ? 'mixed' : hasSys ? 'system' : 'mic'
  )
  const [isPlaying, setIsPlaying] = useState(false)
  const [currentTime, setCurrentTime] = useState(0)
  const [duration, setDuration] = useState(meeting.durationSec || 0)
  const [playbackRate, setPlaybackRate] = useState(1)
  const [hoverSec, setHoverSec] = useState<number | null>(null)
  const [hoverPct, setHoverPct] = useState<number | null>(null)

  const micAudioRef = useRef<HTMLAudioElement | null>(null)
  const sysAudioRef = useRef<HTMLAudioElement | null>(null)
  const waveRef = useRef<HTMLDivElement | null>(null)
  const draggingRef = useRef(false)
  const lastHandledNonceRef = useRef<number | null>(null)
  const pendingSeekRef = useRef<{ sec: number; autoPlay: boolean } | null>(null)
  const durationRef = useRef<number>(meeting.durationSec || 0)
  const loadedMeetingIdRef = useRef<string | null>(null)

  useEffect(() => {
    durationRef.current = duration
  }, [duration])

  // Reset player ONLY when switching to a different meeting ID (never on durationSec updates!)
  useEffect(() => {
    micAudioRef.current?.pause()
    sysAudioRef.current?.pause()
    setIsPlaying(false)
    setCurrentTime(0)
    setDuration(meeting.durationSec || 0)
    setLoadError(false)
    setMicUrl(null)
    setSysUrl(null)
    setMixMode(hasDual ? 'mixed' : hasSys ? 'system' : 'mic')
    lastHandledNonceRef.current = null
    pendingSeekRef.current = null
    loadedMeetingIdRef.current = null
    return () => {
      micAudioRef.current?.pause()
      sysAudioRef.current?.pause()
    }
  }, [meeting.id])

  // Keep duration synced when meeting metadata updates without pausing playback
  useEffect(() => {
    if (meeting.durationSec && meeting.durationSec > 0) {
      setDuration((prev) => (prev > 0 ? Math.max(prev, meeting.durationSec) : meeting.durationSec))
    }
  }, [meeting.durationSec])

  // Keep mixMode valid if available tracks change (without resetting playback)
  useEffect(() => {
    setMixMode((prev) => {
      if (hasDual) return prev
      if (hasSys) return 'system'
      if (hasMic) return 'mic'
      return prev
    })
  }, [hasDual, hasSys, hasMic])

  const micFilePath = meeting.audioFiles?.mic?.filePath ?? null
  const sysFilePath = meeting.audioFiles?.system?.filePath ?? null

  // Load local audio URLs and waveform peaks (also refreshes seamlessly if auto-rename updates file paths!)
  useEffect(() => {
    if (!hasAnyAudio || !window.meetingRelay?.meetings) {
      setMicUrl(null)
      setSysUrl(null)
      setMicPeaks([])
      setSysPeaks([])
      setLoadingMedia(false)
      return
    }

    let cancelled = false
    const isSameMeetingReload = loadedMeetingIdRef.current === meeting.id
    if (!isSameMeetingReload) {
      setLoadingMedia(true)
    }
    setLoadError(false)

    const tasks: Array<Promise<void>> = []

    if (hasMic) {
      tasks.push(
        window.meetingRelay.meetings
          .getAudioUrl(meeting.id, 'mic')
          .then((url) => {
            if (!cancelled) setMicUrl(url)
          })
          .catch(() => {
            if (!cancelled) setMicUrl(null)
          }),
        window.meetingRelay.meetings
          .getAudioPeaks(meeting.id, 'mic', WAVE_BUCKETS)
          .then((peaks) => {
            if (!cancelled) setMicPeaks(Array.isArray(peaks) ? peaks : [])
          })
          .catch(() => {
            if (!cancelled) setMicPeaks([])
          })
      )
    } else {
      setMicUrl(null)
      setMicPeaks([])
    }

    if (hasSys) {
      tasks.push(
        window.meetingRelay.meetings
          .getAudioUrl(meeting.id, 'system')
          .then((url) => {
            if (!cancelled) setSysUrl(url)
          })
          .catch(() => {
            if (!cancelled) setSysUrl(null)
          }),
        window.meetingRelay.meetings
          .getAudioPeaks(meeting.id, 'system', WAVE_BUCKETS)
          .then((peaks) => {
            if (!cancelled) setSysPeaks(Array.isArray(peaks) ? peaks : [])
          })
          .catch(() => {
            if (!cancelled) setSysPeaks([])
          })
      )
    } else {
      setSysUrl(null)
      setSysPeaks([])
    }

    Promise.all(tasks).finally(() => {
      if (!cancelled) {
        loadedMeetingIdRef.current = meeting.id
        setLoadingMedia(false)
      }
    })

    return () => {
      cancelled = true
    }
  }, [meeting.id, meeting.dirPath, hasAnyAudio, hasMic, hasSys, micFilePath, sysFilePath])

  // Primary & secondary audio elements for dual-track sync
  const getAudioElements = useCallback((): {
    primary: HTMLAudioElement | null
    secondary: HTMLAudioElement | null
  } => {
    const sysEl = sysUrl ? sysAudioRef.current : null
    const micEl = micUrl ? micAudioRef.current : null
    if (mixMode === 'mic' && micEl) return { primary: micEl, secondary: sysEl }
    if (sysEl) return { primary: sysEl, secondary: micEl }
    return { primary: micEl, secondary: null }
  }, [mixMode, micUrl, sysUrl])

  // Apply mute/volume & playbackRate across tracks
  useEffect(() => {
    const micEl = micAudioRef.current
    const sysEl = sysAudioRef.current
    if (micEl) {
      micEl.playbackRate = playbackRate
      micEl.muted = hasDual && mixMode === 'system'
    }
    if (sysEl) {
      sysEl.playbackRate = playbackRate
      sysEl.muted = hasDual && mixMode === 'mic'
    }
  }, [mixMode, playbackRate, hasDual, micUrl, sysUrl])

  const seekTo = useCallback(
    (targetSec: number, autoPlay = false) => {
      const { primary, secondary } = getAudioElements()
      if (!primary || primary.readyState < 1) {
        // Defer seek until media URL & metadata are ready
        pendingSeekRef.current = { sec: targetSec, autoPlay }
        setCurrentTime(Math.max(0, targetSec))
        onTimeUpdate?.(Math.max(0, targetSec))
        return
      }

      const maxDur =
        Number.isFinite(primary.duration) && primary.duration > 0
          ? primary.duration
          : durationRef.current || Infinity
      const clamped = Math.max(0, Math.min(maxDur, targetSec))
      const micEl = micUrl ? micAudioRef.current : null
      const sysEl = sysUrl ? sysAudioRef.current : null

      if (micEl && micEl.readyState >= 1 && Number.isFinite(clamped)) {
        try {
          micEl.currentTime = Math.min(
            clamped,
            Number.isFinite(micEl.duration) ? micEl.duration : clamped
          )
        } catch {
          // ignore
        }
      }
      if (sysEl && sysEl.readyState >= 1 && Number.isFinite(clamped)) {
        try {
          sysEl.currentTime = Math.min(
            clamped,
            Number.isFinite(sysEl.duration) ? sysEl.duration : clamped
          )
        } catch {
          // ignore
        }
      }
      setCurrentTime(clamped)
      onTimeUpdate?.(clamped)

      if (autoPlay) {
        primary
          .play()
          .then(() => {
            setIsPlaying(true)
            if (secondary && secondary.readyState >= 1) {
              try {
                secondary.currentTime = primary.currentTime
              } catch {
                // ignore
              }
              secondary.play().catch(() => undefined)
            }
          })
          .catch(() => {
            setIsPlaying(false)
          })
      }
    },
    [micUrl, sysUrl, onTimeUpdate, getAudioElements]
  )

  // Handle each external seek request strictly ONCE per nonce (never re-fires on mixMode/duration change!)
  useEffect(() => {
    if (!seekRequest || !hasAnyAudio) return
    if (lastHandledNonceRef.current === seekRequest.nonce) return
    lastHandledNonceRef.current = seekRequest.nonce
    seekTo(seekRequest.sec, true)
  }, [seekRequest, hasAnyAudio, seekTo])

  // Apply deferred seek once media URLs mount and metadata is already ready
  useEffect(() => {
    if (!pendingSeekRef.current) return
    const { primary } = getAudioElements()
    if (primary && primary.readyState >= 1) {
      const pending = pendingSeekRef.current
      pendingSeekRef.current = null
      seekTo(pending.sec, pending.autoPlay)
    }
  }, [micUrl, sysUrl, getAudioElements, seekTo])

  const togglePlay = useCallback(() => {
    const { primary, secondary } = getAudioElements()
    if (!primary) return

    if (!primary.paused) {
      primary.pause()
      secondary?.pause()
      setIsPlaying(false)
    } else {
      if (secondary && secondary.readyState >= 1) {
        try {
          secondary.currentTime = primary.currentTime
        } catch {
          // ignore
        }
      }
      primary
        .play()
        .then(() => {
          setIsPlaying(true)
          secondary?.play().catch(() => undefined)
        })
        .catch(() => {
          setIsPlaying(false)
        })
    }
  }, [getAudioElements])

  const cycleSpeed = () => {
    const idx = SPEEDS.indexOf(playbackRate)
    const next = SPEEDS[(idx + 1) % SPEEDS.length]
    setPlaybackRate(next)
  }

  const handleTimeUpdate = () => {
    const { primary, secondary } = getAudioElements()
    if (!primary) return
    const now = primary.currentTime
    setCurrentTime(now)
    onTimeUpdate?.(now)

    // Keep secondary track gently synchronized
    if (!primary.paused && secondary && !secondary.paused) {
      const drift = Math.abs(secondary.currentTime - now)
      if (drift > 0.18 && Number.isFinite(secondary.duration) && now < secondary.duration) {
        secondary.currentTime = now
      }
    }
  }

  const handleLoadedMetadata = () => {
    const micDur = micUrl && micAudioRef.current ? micAudioRef.current.duration : 0
    const sysDur = sysUrl && sysAudioRef.current ? sysAudioRef.current.duration : 0
    const best = Math.max(
      Number.isFinite(micDur) ? micDur : 0,
      Number.isFinite(sysDur) ? sysDur : 0,
      meeting.durationSec || 0
    )
    if (best > 0) {
      durationRef.current = best
      setDuration(best)
    }

    // Flush any deferred seek (e.g. search-result jump to another meeting)
    if (pendingSeekRef.current) {
      const { primary } = getAudioElements()
      if (primary && primary.readyState >= 1) {
        const pending = pendingSeekRef.current
        pendingSeekRef.current = null
        seekTo(pending.sec, pending.autoPlay)
      }
    }
  }

  const handlePrimaryPlay = () => {
    setIsPlaying(true)
    const { primary, secondary } = getAudioElements()
    if (primary && secondary && secondary.paused && secondary.readyState >= 1) {
      try {
        secondary.currentTime = primary.currentTime
      } catch {
        // ignore
      }
      secondary.play().catch(() => undefined)
    }
  }

  const handlePrimaryPause = () => {
    setIsPlaying(false)
    const { secondary } = getAudioElements()
    if (secondary && !secondary.paused) {
      secondary.pause()
    }
  }

  const handleEnded = () => {
    micAudioRef.current?.pause()
    sysAudioRef.current?.pause()
    setIsPlaying(false)
  }

  // Compute displayed waveform peaks based on active mix mode
  const displayPeaks = useMemo(() => {
    const pick = (arr: number[]) => (arr.length > 0 ? arr : null)
    const m = pick(micPeaks)
    const s = pick(sysPeaks)

    if (mixMode === 'mic' && m) return m
    if (mixMode === 'system' && s) return s
    if (m && s) {
      const len = Math.max(m.length, s.length)
      return Array.from({ length: len }, (_, i) => {
        const mv = m[Math.min(i, m.length - 1)] ?? 0
        const sv = s[Math.min(i, s.length - 1)] ?? 0
        return Math.max(mv, sv)
      })
    }
    return s || m || buildFallbackPeaks(meeting.id, WAVE_BUCKETS)
  }, [mixMode, micPeaks, sysPeaks, meeting.id])

  const calcSecFromClientX = (clientX: number): { sec: number; pct: number } => {
    const el = waveRef.current
    if (!el || duration <= 0) return { sec: 0, pct: 0 }
    const rect = el.getBoundingClientRect()
    const pct = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width))
    return { sec: pct * duration, pct }
  }

  const progressPct = duration > 0 ? Math.min(100, (currentTime / duration) * 100) : 0

  const isSysPrimary = Boolean(sysUrl) && (mixMode !== 'mic' || !micUrl)
  const isMicPrimary = Boolean(micUrl) && (!sysUrl || mixMode === 'mic')

  // Graceful state when audio files were deleted or don't exist
  if (!hasAnyAudio) {
    return (
      <div className="flex items-center gap-3 rounded-xl border border-[#ECEEF2] bg-[#F8F9FB] px-4 py-3 text-xs text-[#6B7280] dark:border-[#252A36] dark:bg-[#141720] dark:text-[#9CA3AF]">
        <VolumeX className="h-4 w-4 shrink-0 text-slate-400" />
        <span>{t(locale, 'workspace.audioMissing')}</span>
      </div>
    )
  }

  return (
    <div className="mr-card rounded-2xl p-4">
      {/* Hidden synchronized audio elements (only rendered with valid non-empty URL) */}
      {sysUrl && (
        <audio
          ref={sysAudioRef}
          src={sysUrl}
          preload="metadata"
          onLoadedMetadata={handleLoadedMetadata}
          onPlay={isSysPrimary ? handlePrimaryPlay : undefined}
          onPause={isSysPrimary ? handlePrimaryPause : undefined}
          onTimeUpdate={isSysPrimary ? handleTimeUpdate : undefined}
          onEnded={isSysPrimary ? handleEnded : undefined}
          onError={() => setLoadError(true)}
        />
      )}
      {micUrl && (
        <audio
          ref={micAudioRef}
          src={micUrl}
          preload="metadata"
          onLoadedMetadata={handleLoadedMetadata}
          onPlay={isMicPrimary ? handlePrimaryPlay : undefined}
          onPause={isMicPrimary ? handlePrimaryPause : undefined}
          onTimeUpdate={isMicPrimary ? handleTimeUpdate : undefined}
          onEnded={isMicPrimary ? handleEnded : undefined}
          onError={() => {
            if (!sysUrl) setLoadError(true)
          }}
        />
      )}

      {/* Waveform Bar */}
      <div className="relative mb-3">
        <div
          ref={waveRef}
          role="slider"
          aria-label="Audio timeline"
          aria-valuemin={0}
          aria-valuemax={Math.round(duration)}
          aria-valuenow={Math.round(currentTime)}
          tabIndex={0}
          onPointerDown={(e) => {
            draggingRef.current = true
            e.currentTarget.setPointerCapture(e.pointerId)
            const { sec } = calcSecFromClientX(e.clientX)
            seekTo(sec, false)
          }}
          onPointerMove={(e) => {
            const { sec, pct } = calcSecFromClientX(e.clientX)
            setHoverSec(sec)
            setHoverPct(pct * 100)
            if (draggingRef.current) {
              seekTo(sec, false)
            }
          }}
          onPointerUp={(e) => {
            if (draggingRef.current) {
              draggingRef.current = false
              e.currentTarget.releasePointerCapture(e.pointerId)
            }
          }}
          onPointerLeave={() => {
            setHoverSec(null)
            setHoverPct(null)
          }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowLeft') seekTo(currentTime - 5, false)
            if (e.key === 'ArrowRight') seekTo(currentTime + 5, false)
            if (e.key === ' ') {
              e.preventDefault()
              togglePlay()
            }
          }}
          className="group relative flex h-13 w-full cursor-pointer items-center rounded-xl border border-[#EBEEF5] bg-[#F6F8FC] px-2.5 select-none focus-visible:ring-2 focus-visible:ring-indigo-500/40 focus-visible:outline-none dark:border-white/[0.06] dark:bg-[#0B0E15]"
        >
          {loadingMedia ? (
            <div className="flex w-full items-center justify-center gap-2 text-xs text-[#6B7280]">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-500" />
              <span>{ui(locale, 'player.loading')}</span>
            </div>
          ) : (
            <svg
              viewBox={`0 0 ${displayPeaks.length * 4} 40`}
              preserveAspectRatio="none"
              className="h-9.5 w-full overflow-visible"
            >
              <defs>
                <linearGradient id={`wave-grad-${meeting.id}`} x1="0%" y1="0%" x2="100%" y2="0%">
                  <stop offset="0%" stopColor="#4F46E5" />
                  <stop offset="100%" stopColor="#7C3AED" />
                </linearGradient>
              </defs>
              {displayPeaks.map((amp, i) => {
                const barPct = ((i + 0.5) / displayPeaks.length) * 100
                const played = barPct <= progressPct
                const normalized = Math.max(0.14, Math.min(1, amp))
                const barH = Math.max(4, normalized * 34)
                const y = (40 - barH) / 2
                return (
                  <rect
                    key={i}
                    x={i * 4 + 0.8}
                    y={y}
                    width="2.4"
                    height={barH}
                    rx="1.2"
                    fill={played ? `url(#wave-grad-${meeting.id})` : undefined}
                    className={
                      played
                        ? 'transition-opacity'
                        : 'fill-slate-300/80 transition-colors group-hover:fill-slate-400/80 dark:fill-slate-700/75 dark:group-hover:fill-slate-600'
                    }
                  />
                )
              })}
            </svg>
          )}

          {/* Hover Playhead & Time Tooltip */}
          {hoverPct !== null && hoverSec !== null && !loadingMedia && (
            <>
              <div
                style={{ left: `${hoverPct}%` }}
                className="pointer-events-none absolute top-1 bottom-1 w-px bg-indigo-500/50"
              />
              <div
                style={{ left: `clamp(24px, ${hoverPct}%, calc(100% - 24px))` }}
                className="pointer-events-none absolute -top-7 -translate-x-1/2 rounded-md bg-[#111827] px-1.5 py-0.5 font-mono text-[10.5px] text-white tabular-nums shadow-sm dark:bg-slate-200 dark:text-slate-900"
              >
                {formatDuration(hoverSec)}
              </div>
            </>
          )}
        </div>
      </div>

      {/* Controls Row */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        {/* Transport Controls + Time */}
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={loadingMedia || (!micUrl && !sysUrl)}
            onClick={togglePlay}
            aria-label={isPlaying ? 'Pause' : 'Play'}
            className="mr-btn-primary flex h-8.5 w-8.5 items-center justify-center rounded-full text-white transition-all active:scale-95 disabled:opacity-40"
          >
            {isPlaying ? (
              <Pause className="h-3.5 w-3.5 fill-current" />
            ) : (
              <Play className="ml-0.5 h-3.5 w-3.5 fill-current" />
            )}
          </button>

          <button
            type="button"
            disabled={loadingMedia}
            onClick={() => seekTo(currentTime - 10, false)}
            title={ui(locale, 'player.back10')}
            className="inline-flex items-center gap-0.5 rounded-lg px-2 py-1 text-xs font-medium text-[#6B7280] transition-colors hover:bg-[#F3F4F6] hover:text-[#111827] dark:text-[#9CA3AF] dark:hover:bg-[#1C202B] dark:hover:text-slate-100"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            <span className="font-mono text-[11px] tabular-nums">10s</span>
          </button>

          <button
            type="button"
            disabled={loadingMedia}
            onClick={() => seekTo(currentTime + 10, false)}
            title={ui(locale, 'player.forward10')}
            className="inline-flex items-center gap-0.5 rounded-lg px-2 py-1 text-xs font-medium text-[#6B7280] transition-colors hover:bg-[#F3F4F6] hover:text-[#111827] dark:text-[#9CA3AF] dark:hover:bg-[#1C202B] dark:hover:text-slate-100"
          >
            <span className="font-mono text-[11px] tabular-nums">10s</span>
            <RotateCw className="h-3.5 w-3.5" />
          </button>

          <div className="ml-1.5 flex items-center gap-1 font-mono text-xs tabular-nums">
            <span className="font-semibold text-[#111827] dark:text-[#F3F4F6]">
              {formatDuration(currentTime)}
            </span>
            <span className="text-[#9CA3AF]">/</span>
            <span className="text-[#6B7280] dark:text-[#9CA3AF]">
              {formatDuration(duration)}
            </span>
          </div>
        </div>

        {/* Track Mixer & Speed */}
        <div className="flex items-center gap-2">
          {hasDual ? (
            <div className="inline-flex rounded-lg border border-[#ECEEF2] bg-[#F8F9FB] p-0.5 text-[11.5px] dark:border-[#252A36] dark:bg-[#0F1117]">
              {(
                [
                  { id: 'mixed', label: ui(locale, 'player.mixed'), icon: Volume2 },
                  { id: 'system', label: ui(locale, 'player.remoteOnly'), icon: Headphones },
                  { id: 'mic', label: ui(locale, 'player.meOnly'), icon: Mic }
                ] as const
              ).map((item) => {
                const Icon = item.icon
                const active = mixMode === item.id
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setMixMode(item.id)}
                    className={`inline-flex items-center gap-1 rounded-md px-2 py-1 font-medium transition-all ${
                      active
                        ? 'bg-white text-[#4338CA] shadow-2xs dark:bg-[#1C202B] dark:text-indigo-300'
                        : 'text-[#6B7280] hover:text-[#111827] dark:text-[#9CA3AF] dark:hover:text-slate-200'
                    }`}
                  >
                    <Icon className="h-3 w-3" />
                    <span>{item.label}</span>
                  </button>
                )
              })}
            </div>
          ) : (
            <span className="inline-flex items-center gap-1 rounded-md border border-[#ECEEF2] bg-[#F8F9FB] px-2 py-1 text-[11px] font-medium text-[#6B7280] dark:border-[#252A36] dark:bg-[#0F1117] dark:text-[#9CA3AF]">
              {hasSys ? <Headphones className="h-3 w-3" /> : <Mic className="h-3 w-3" />}
              <span>
                {hasSys
                  ? ui(locale, 'player.singleTrackRemote')
                  : ui(locale, 'player.singleTrackMe')}
              </span>
            </span>
          )}

          <button
            type="button"
            onClick={cycleSpeed}
            title={ui(locale, 'player.speed')}
            className="rounded-lg border border-[#ECEEF2] bg-[#F8F9FB] px-2 py-1 font-mono text-[11.5px] font-semibold text-[#374151] tabular-nums transition-colors hover:border-indigo-300 hover:text-[#4F46E5] dark:border-[#252A36] dark:bg-[#0F1117] dark:text-slate-300 dark:hover:border-indigo-500/40 dark:hover:text-indigo-300"
          >
            {playbackRate}x
          </button>
        </div>
      </div>

      {loadError && (
        <div className="mt-2 rounded-lg bg-rose-50 px-2.5 py-1.5 text-[11.5px] text-rose-600 dark:bg-rose-500/10 dark:text-rose-300">
          {ui(locale, 'player.audioLoadError')}
        </div>
      )}
    </div>
  )
}
