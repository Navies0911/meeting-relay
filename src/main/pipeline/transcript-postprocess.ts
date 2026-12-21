import type {
  AudioTrackType,
  CorpusEntry,
  SpeakerAliasMap,
  TermCorrection,
  TranscriptSegment
} from '@shared/types'
import type { CorpusAliasRule } from '../storage/corpus-service'

export interface RawAsrSegment {
  startSec: number
  endSec: number
  track: AudioTrackType
  speaker?: string
  text: string
  confidence?: number
  /** Approximate RMS energy of the source audio chunk/span (0..1) used for cross-track bleed suppression. */
  rms?: number
}

export interface CrossTrackDedupOptions {
  /** Max timestamp window overlap tolerance in seconds (default 1.5s). */
  overlapWindowSec?: number
  /** Minimum similarity score [0..1] to consider mic segment a duplicate of system audio (default 0.72). */
  similarityThreshold?: number
}

export interface PostProcessOptions {
  /** ASR prompt string injected during transcription (for PromptEcho filtering). */
  injectedPrompt?: string
  /** Enabled domain corpus entries (for PromptEcho standalone-term exception and alias normalization). */
  corpusEntries?: CorpusEntry[]
  /** Enable PromptEcho hallucination filter (default true). */
  enablePromptEchoFilter?: boolean
  /** Enable cross-track acoustic bleed deduplication (default true). */
  enableCrossTrackDedup?: boolean
  /** Enable deterministic alias -> canonical term normalization (default true). */
  enablePostCorrection?: boolean
  /** Speaker alias overrides keyed by track ('mic' / 'system'). */
  speakerAliases?: SpeakerAliasMap
  /** Default speaker names when alias not specified. */
  defaultSpeakers?: { mic: string; system: string }
  dedupOptions?: CrossTrackDedupOptions
}

const WHISPER_SPECIAL_TOKEN_RE = /<\|[^|<>]{1,40}\|>/g
const WHISPER_NOISE_TAG_RE = /^\s*(\[BLANK_AUDIO\]|\[SILENCE\]|\(silence\)|\[音乐\]|\[掌声\]|\[笑声\])\s*$/i

const KNOWN_SILENCE_BOILERPLATE = new Set([
  'thank you for watching',
  'thanks for watching',
  'please subscribe',
  'subtitles by',
  '字幕由',
  '请不吝点赞订阅转发打赏支持明镜与点点栏目',
  '感谢观看',
  '谢谢观看',
  '字幕制作'
])

const PUNCTUATION_AND_SPACE_RE =
  /[\s,，、。.;；:：!?！？()（）[\]【】"'“”‘’\-—_/+|\\~`@#$%^&*=<>《》·…]+/g

function stripPunctuation(text: string): string {
  return text.normalize('NFKC').replace(PUNCTUATION_AND_SPACE_RE, '').toLowerCase()
}

function tokenizeWordsAndPhrases(text: string): string[] {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .split(PUNCTUATION_AND_SPACE_RE)
    .map((tok) => tok.trim())
    .filter(Boolean)
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function isPureAsciiLatinLike(text: string): boolean {
  return /^[\x20-\x7e]+$/.test(text)
}

/**
 * Strips Whisper special tokens (`<|...|>`) and normalizes whitespace.
 */
export function stripWhisperArtifacts(text: string): string {
  const cleaned = text
    .replace(WHISPER_SPECIAL_TOKEN_RE, ' ')
    .replace(/\u200b|\ufeff/g, '')
    .replace(/\s+/g, ' ')
    .trim()

  if (!cleaned || WHISPER_NOISE_TAG_RE.test(cleaned)) {
    return ''
  }
  return cleaned
}

function isKnownSilenceHallucination(text: string): boolean {
  const compact = stripPunctuation(text)
  if (!compact) return true
  if (KNOWN_SILENCE_BOILERPLATE.has(compact)) {
    return true
  }
  // Detect extreme single-character / 2-character looping hallucinations (e.g. "谢谢谢谢谢谢谢谢")
  if (compact.length >= 10) {
    const unit1 = compact[0]
    if (compact.split('').every((ch) => ch === unit1)) {
      return true
    }
    const unit2 = compact.slice(0, 2)
    if (compact.length % 2 === 0 && unit2.repeat(compact.length / 2) === compact) {
      return true
    }
  }
  return false
}

/**
 * Clean-room `PromptEcho` anti-hallucination detector:
 * Detects when Whisper/ASR echoes back the injected vocabulary prompt during silence or noise.
 *
 * Rules:
 * - Never drops a single standalone canonical term (e.g., speaker genuinely saying "Kubernetes").
 * - Drops if a decoded segment has >= 2 non-punctuation tokens and all of them belong to the
 *   injected vocabulary prompt (or if an unspaced CJK segment is >= 88% composed of >= 2
 *   distinct prompt vocabulary phrases).
 */
export function isPromptEcho(
  text: string,
  injectedPrompt: string,
  canonicalTerms: string[] = []
): boolean {
  const cleanText = stripWhisperArtifacts(text)
  const cleanPrompt = injectedPrompt.trim()
  if (!cleanText || !cleanPrompt) {
    return false
  }

  const textCompact = stripPunctuation(cleanText)
  if (!textCompact) {
    return true
  }

  // Extract listed canonical terms and prompt tokens/phrases
  const promptTokens = tokenizeWordsAndPhrases(cleanPrompt)
  if (promptTokens.length === 0) {
    return false
  }

  const standaloneTerms = new Set<string>()
  for (const term of canonicalTerms) {
    const c = stripPunctuation(term)
    if (c) standaloneTerms.add(c)
  }
  // Also include prompt delimiter-separated items (after optional prefix before colon)
  const colonIdx = Math.max(cleanPrompt.indexOf('：'), cleanPrompt.indexOf(':'))
  const promptListPart = colonIdx >= 0 ? cleanPrompt.slice(colonIdx + 1) : cleanPrompt
  const promptItems = promptListPart
    .split(/[,，、;；\n]+/)
    .map((s) => s.trim())
    .filter(Boolean)

  for (const item of promptItems) {
    const c = stripPunctuation(item)
    if (c) standaloneTerms.add(c)
  }

  // Exception: do NOT drop if the utterance is a single standalone listed term
  if (standaloneTerms.has(textCompact)) {
    return false
  }

  // Build lookup set of prompt tokens (including prefix words & sub-tokens)
  const promptTokenSet = new Set<string>(promptTokens)
  const promptCompact = stripPunctuation(cleanPrompt)

  const textTokens = tokenizeWordsAndPhrases(cleanText)
  if (textTokens.length >= 2) {
    const allInPrompt = textTokens.every(
      (tok) => promptTokenSet.has(tok) || (tok.length >= 2 && promptCompact.includes(tok))
    )
    if (allInPrompt) {
      return true
    }
  }

  // Unspaced CJK / concatenated prompt echo check:
  // If segment contains >= 2 distinct prompt phrases/prefix tokens covering >= 88% of characters
  const candidatePhrases = Array.from(
    new Set([
      ...promptTokens.filter((t) => t.length >= 2),
      ...Array.from(standaloneTerms).filter((t) => t.length >= 2)
    ])
  ).sort((a, b) => b.length - a.length)

  if (candidatePhrases.length >= 2 && textCompact.length >= 4) {
    const covered = new Uint8Array(textCompact.length)
    const matchedPhrases = new Set<string>()

    for (const phrase of candidatePhrases) {
      let searchFrom = 0
      while (searchFrom < textCompact.length) {
        const idx = textCompact.indexOf(phrase, searchFrom)
        if (idx === -1) break
        let anyNew = false
        for (let i = idx; i < idx + phrase.length; i++) {
          if (covered[i] === 0) {
            covered[i] = 1
            anyNew = true
          }
        }
        if (anyNew) {
          matchedPhrases.add(phrase)
        }
        searchFrom = idx + phrase.length
      }
    }

    if (matchedPhrases.size >= 2) {
      let coveredCount = 0
      for (let i = 0; i < covered.length; i++) {
        if (covered[i] === 1) coveredCount++
      }
      if (coveredCount / textCompact.length >= 0.88) {
        return true
      }
    }
  }

  return false
}

function levenshteinDistance(a: string, b: string): number {
  const m = a.length
  const n = b.length
  if (m === 0) return n
  if (n === 0) return m

  let prev = new Uint16Array(n + 1)
  let curr = new Uint16Array(n + 1)
  for (let j = 0; j <= n; j++) prev[j] = j

  for (let i = 1; i <= m; i++) {
    curr[0] = i
    const charA = a.charCodeAt(i - 1)
    for (let j = 1; j <= n; j++) {
      const cost = charA === b.charCodeAt(j - 1) ? 0 : 1
      const del = prev[j] + 1
      const ins = curr[j - 1] + 1
      const sub = prev[j - 1] + cost
      curr[j] = del < ins ? (del < sub ? del : sub) : ins < sub ? ins : sub
    }
    const tmp = prev
    prev = curr
    curr = tmp
  }
  return prev[n]
}

function bigramJaccardSimilarity(a: string, b: string): number {
  if (a.length < 2 || b.length < 2) {
    return a === b ? 1 : 0
  }
  const bigramsA = new Map<string, number>()
  for (let i = 0; i < a.length - 1; i++) {
    const bg = a.slice(i, i + 2)
    bigramsA.set(bg, (bigramsA.get(bg) ?? 0) + 1)
  }

  const bigramsB = new Map<string, number>()
  for (let i = 0; i < b.length - 1; i++) {
    const bg = b.slice(i, i + 2)
    bigramsB.set(bg, (bigramsB.get(bg) ?? 0) + 1)
  }

  let intersection = 0
  let totalA = 0
  let totalB = 0

  for (const [bg, countA] of bigramsA.entries()) {
    totalA += countA
    const countB = bigramsB.get(bg) ?? 0
    intersection += Math.min(countA, countB)
  }
  for (const countB of bigramsB.values()) {
    totalB += countB
  }

  const union = totalA + totalB - intersection
  return union > 0 ? intersection / union : 0
}

/**
 * Computes combined normalized Levenshtein + character bigram Jaccard similarity in [0, 1]
 * suitable for both CJK and English utterances.
 */
export function computeTextSimilarity(a: string, b: string): number {
  const normA = stripPunctuation(a)
  const normB = stripPunctuation(b)
  if (!normA || !normB) {
    return 0
  }
  if (normA === normB) {
    return 1
  }
  if (normA.length <= 2 && normB.length <= 2) {
    return 0
  }

  const maxLen = Math.max(normA.length, normB.length)
  const levSim = 1 - levenshteinDistance(normA, normB) / maxLen
  const bigramSim = bigramJaccardSimilarity(normA, normB)
  return Math.max(levSim, bigramSim)
}

/**
 * Suppresses acoustic bleed / cross-track echo duplicates between `mic` and `system` tracks.
 * When `mic` and `system` segments overlap within ±overlapWindowSec (1.5s) and text similarity
 * >= similarityThreshold (0.72), drops the leaked duplicate on `mic` if `mic` has lower RMS
 * energy or `system` has the clearer match.
 */
export function suppressCrossTrackBleed<
  T extends {
    track: AudioTrackType
    startSec: number
    endSec: number
    text: string
    confidence?: number
    rms?: number
  }
>(segments: T[], options?: CrossTrackDedupOptions): T[] {
  const overlapWindowSec = options?.overlapWindowSec ?? 1.5
  const similarityThreshold = options?.similarityThreshold ?? 0.72

  const systemSegments = segments.filter((s) => s.track === 'system')
  if (systemSegments.length === 0) {
    return [...segments]
  }

  const result: T[] = []

  for (const seg of segments) {
    if (seg.track !== 'mic') {
      result.push(seg)
      continue
    }

    let isBleedDuplicate = false
    for (const sys of systemSegments) {
      const overlaps =
        seg.startSec <= sys.endSec + overlapWindowSec &&
        sys.startSec <= seg.endSec + overlapWindowSec
      if (!overlaps) {
        continue
      }

      const sim = computeTextSimilarity(seg.text, sys.text)
      if (sim < similarityThreshold) {
        continue
      }

      const micRms = seg.rms
      const sysRms = sys.rms
      const micLowerEnergy =
        micRms !== undefined && sysRms !== undefined ? micRms <= sysRms : false
      const systemClearerMatch =
        sys.text.trim().length >= seg.text.trim().length ||
        (sys.confidence !== undefined &&
          seg.confidence !== undefined &&
          sys.confidence >= seg.confidence)

      if (micLowerEnergy) {
        isBleedDuplicate = true
        break
      }

      if (
        (micRms === undefined || sysRms === undefined || micRms <= sysRms * 1.15) &&
        systemClearerMatch
      ) {
        isBleedDuplicate = true
        break
      }
    }

    if (!isBleedDuplicate) {
      result.push(seg)
    }
  }

  return result
}

function buildRulesFromEntries(entries: CorpusEntry[]): CorpusAliasRule[] {
  const rules: CorpusAliasRule[] = []
  for (const entry of entries) {
    if (!entry.enabled) continue
    const term = entry.term.trim()
    if (!term) continue
    for (const alias of entry.aliases) {
      const cleanAlias = alias.trim()
      if (cleanAlias && cleanAlias.toLowerCase() !== term.toLowerCase()) {
        rules.push({
          alias: cleanAlias,
          term,
          corpusEntryId: entry.id
        })
      }
    }
  }
  rules.sort((a, b) => b.alias.length - a.alias.length)
  return rules
}

/**
 * Applies deterministic `alias -> canonical term` replacements in a single pass
 * (longest alias first to avoid double-replacement bugs), preserving `rawText` and
 * recording `TermCorrection[]` (`from`, `to`, `corpusEntryId`).
 */
export function applyCorpusCorrectionsToText(
  rawText: string,
  rules: CorpusAliasRule[]
): { text: string; corrections: TermCorrection[] } {
  if (!rawText || rules.length === 0) {
    return { text: rawText, corrections: [] }
  }

  // Deduplicate rules by lowercase alias (longest first)
  const dedupedRules: CorpusAliasRule[] = []
  const seenAliases = new Set<string>()
  const sorted = [...rules].sort((a, b) => b.alias.length - a.alias.length)
  for (const rule of sorted) {
    const key = rule.alias.toLowerCase()
    if (!key || seenAliases.has(key)) continue
    seenAliases.add(key)
    dedupedRules.push(rule)
  }

  if (dedupedRules.length === 0) {
    return { text: rawText, corrections: [] }
  }

  // Build single-pass alternation regex with ASCII word boundaries for Latin aliases
  // and direct substring match for CJK/mixed aliases.
  const ruleLookup = new Map<string, CorpusAliasRule>()
  const parts: string[] = []
  for (const rule of dedupedRules) {
    ruleLookup.set(rule.alias.toLowerCase(), rule)
    const escaped = escapeRegExp(rule.alias)
    if (isPureAsciiLatinLike(rule.alias)) {
      parts.push(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`)
    } else {
      parts.push(escaped)
    }
  }

  const combinedRe = new RegExp(parts.join('|'), 'gi')
  const corrections: TermCorrection[] = []

  const text = rawText.replace(combinedRe, (matched) => {
    const rule = ruleLookup.get(matched.toLowerCase())
    if (!rule) {
      return matched
    }
    if (matched === rule.term) {
      return matched
    }
    corrections.push({
      from: matched,
      to: rule.term,
      corpusEntryId: rule.corpusEntryId
    })
    return rule.term
  })

  return { text, corrections }
}

export function applyCorpusCorrections(
  segments: TranscriptSegment[],
  entriesOrRules: CorpusEntry[] | CorpusAliasRule[]
): TranscriptSegment[] {
  const rules: CorpusAliasRule[] =
    entriesOrRules.length === 0
      ? []
      : 'alias' in entriesOrRules[0]
        ? (entriesOrRules as CorpusAliasRule[])
        : buildRulesFromEntries(entriesOrRules as CorpusEntry[])

  if (rules.length === 0) {
    return segments
  }

  return segments.map((seg) => {
    const rawText = seg.rawText || seg.text
    const { text, corrections } = applyCorpusCorrectionsToText(rawText, rules)
    return {
      ...seg,
      rawText,
      text,
      corrections: corrections.length > 0 ? corrections : undefined
    }
  })
}

/**
 * Full transcript post-processing pipeline:
 * 1. Strip Whisper special tokens & known silence hallucinations
 * 2. PromptEcho anti-hallucination filter
 * 3. Chronological merge across tracks
 * 4. Cross-track bleed / echo suppression
 * 5. Deterministic corpus alias normalization (preserving `rawText`)
 */
export function mergeAndPostProcessTranscript(
  rawSegments: RawAsrSegment[],
  options?: PostProcessOptions
): TranscriptSegment[] {
  const enablePromptEcho = options?.enablePromptEchoFilter !== false
  const enableCrossTrackDedup = options?.enableCrossTrackDedup !== false
  const enablePostCorrection = options?.enablePostCorrection !== false
  const injectedPrompt = options?.injectedPrompt ?? ''
  const corpusEntries = options?.corpusEntries ?? []
  const canonicalTerms = corpusEntries.filter((e) => e.enabled).map((e) => e.term)
  const speakerAliases = options?.speakerAliases ?? {}
  const defaultSpeakers = options?.defaultSpeakers ?? { mic: '我', system: '对方' }

  // 1 & 2. Clean artifacts, filter boilerplate & PromptEcho
  const cleaned: Array<RawAsrSegment & { text: string }> = []
  for (const seg of rawSegments) {
    const cleanText = stripWhisperArtifacts(seg.text)
    if (!cleanText) continue
    if (isKnownSilenceHallucination(cleanText)) continue
    if (enablePromptEcho && injectedPrompt && isPromptEcho(cleanText, injectedPrompt, canonicalTerms)) {
      continue
    }
    const startSec = Math.max(0, Number.isFinite(seg.startSec) ? seg.startSec : 0)
    const endSec = Math.max(startSec, Number.isFinite(seg.endSec) ? seg.endSec : startSec)
    cleaned.push({
      ...seg,
      startSec: Number(startSec.toFixed(3)),
      endSec: Number(endSec.toFixed(3)),
      text: cleanText
    })
  }

  // 3. Chronological sort
  cleaned.sort((a, b) => {
    if (a.startSec !== b.startSec) return a.startSec - b.startSec
    if (a.endSec !== b.endSec) return a.endSec - b.endSec
    // System first on exact timestamp tie
    if (a.track !== b.track) return a.track === 'system' ? -1 : 1
    return 0
  })

  // 4. Cross-track acoustic bleed deduplication
  const deduped = enableCrossTrackDedup
    ? suppressCrossTrackBleed(cleaned, options?.dedupOptions)
    : cleaned

  // Build TranscriptSegment[]
  const baseSegments: TranscriptSegment[] = deduped.map((seg, idx) => {
    const rawSpeaker = seg.speaker?.trim()
    const speaker =
      (rawSpeaker ? speakerAliases[rawSpeaker]?.trim() : undefined) ||
      rawSpeaker ||
      speakerAliases[seg.track]?.trim() ||
      (seg.track === 'mic' ? defaultSpeakers.mic : defaultSpeakers.system)

    return {
      id: `seg-${String(idx + 1).padStart(4, '0')}`,
      startSec: seg.startSec,
      endSec: seg.endSec,
      track: seg.track,
      speaker,
      text: seg.text,
      rawText: seg.text,
      confidence: seg.confidence !== undefined ? Number(seg.confidence.toFixed(4)) : undefined
    }
  })

  // 5. Deterministic corpus alias normalization
  if (enablePostCorrection && corpusEntries.length > 0) {
    return applyCorpusCorrections(baseSegments, corpusEntries)
  }

  return baseSegments
}
