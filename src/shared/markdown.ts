/**
 * Shared Markdown export/copy helpers for stripping inline audio jump timestamps
 * (e.g. `[01:23]`, `[00:12:34]`, `【01:23】`, `[01:23-02:45]`, `（[01:23]）`, `[01:20]、[02:35]`)
 * while preserving fenced code blocks, inline code spans, Markdown links/references,
 * task checkboxes (`- [ ]` / `- [x]`), and natural prose dates/clock times.
 */

const TIME_ATOM = '(?:\\d{1,3}:[0-5]\\d(?::[0-5]\\d)?)'
const TS_BODY = `${TIME_ATOM}(?:\\s*(?:[-~–—至]|to|[,、;/])\\s*${TIME_ATOM})*`
const TS_BRACKET = `(?:\\[\\s*${TS_BODY}\\s*\\]|【\\s*${TS_BODY}\\s*】)`
const TS_CHAIN = `${TS_BRACKET}(?:(?:[ \\t]*[,、;/~–—-][ \\t]*|[ \\t]*)${TS_BRACKET})*`

const EXACT_TS_BRACKET_RE = new RegExp(`^${TS_BRACKET}$`)

// Matches a timestamp chain, optional parenthesized wrapper `([01:23])` / `（[01:23]）`,
// or standalone bolded timestamp `**[01:23]**`, along with adjacent horizontal spaces.
const TIMESTAMP_SEGMENT_RE = new RegExp(
  `([ \\t]*)(?:\\*\\*[ \\t]*${TS_CHAIN}[ \\t]*\\*\\*|[（(][ \\t]*${TS_CHAIN}[ \\t]*[）)]|${TS_CHAIN})(?!\\()([ \\t]*)`,
  'g'
)

const FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})/
const LINK_REF_DEF_RE = /^[ \t]{0,3}\[[^\]]+\]:[ \t]*\S/
// Leading Markdown block structure prefix: indentation, blockquotes, ATX headings, list markers, task checkboxes
const BLOCK_PREFIX_RE =
  /^([ \t]*(?:(?:>[ \t]*)+)?(?:(?:#{1,6}[ \t]+)|(?:(?:[-*+]|[0-9]+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?))?)/

const CLOSING_PUNCT_RE = /^[。，；：！？、.,;!?）)\]】》」』]/
const OPENING_PUNCT_RE = /^[（(\[「『《【]/
const CJK_OPENING_PUNCT_RE = /^[（「『《【]/
const CJK_CHAR_RE = /[\u4e00-\u9fff\u3400-\u4dbf]/

interface LineSegment {
  text: string
  protected: boolean
}

function splitProtectedInlineSegments(line: string): LineSegment[] {
  const segments: LineSegment[] = []
  let bufStart = 0
  let i = 0
  const len = line.length

  const flushPlain = (end: number): void => {
    if (end > bufStart) {
      segments.push({ text: line.slice(bufStart, end), protected: false })
    }
  }

  while (i < len) {
    const ch = line[i]

    // 1. Inline code span (`...`, ``...``, etc.)
    if (ch === '`') {
      let tickCount = 1
      while (i + tickCount < len && line[i + tickCount] === '`') {
        tickCount++
      }
      const closer = '`'.repeat(tickCount)
      const closeIdx = line.indexOf(closer, i + tickCount)
      if (closeIdx !== -1) {
        flushPlain(i)
        const spanEnd = closeIdx + tickCount
        segments.push({ text: line.slice(i, spanEnd), protected: true })
        i = spanEnd
        bufStart = i
        continue
      }
      i += tickCount
      continue
    }

    // 2. Markdown inline link `[label](url)` / image `![alt](url)` or reference link `[label][ref]`
    if (ch === '[' || (ch === '!' && i + 1 < len && line[i + 1] === '[')) {
      const bracketStart = ch === '!' ? i + 1 : i
      let j = bracketStart + 1
      let depth = 1
      while (j < len && depth > 0) {
        if (line[j] === '\\' && j + 1 < len) {
          j += 2
          continue
        }
        if (line[j] === '[') depth++
        else if (line[j] === ']') depth--
        j++
      }

      if (depth === 0) {
        const bracketEnd = j // index right after ']'

        // Inline link: `[...](...)`
        if (bracketEnd < len && line[bracketEnd] === '(') {
          let k = bracketEnd + 1
          let parenDepth = 1
          while (k < len && parenDepth > 0) {
            if (line[k] === '\\' && k + 1 < len) {
              k += 2
              continue
            }
            if (line[k] === '(') parenDepth++
            else if (line[k] === ')') parenDepth--
            k++
          }
          if (parenDepth === 0) {
            flushPlain(i)
            segments.push({ text: line.slice(i, k), protected: true })
            i = k
            bufStart = i
            continue
          }
        }

        // Reference link: `[label][ref]` (protect UNLESS both brackets are adjacent timestamps like `[01:20][02:35]`)
        if (bracketEnd < len && line[bracketEnd] === '[') {
          let k = bracketEnd + 1
          while (k < len && line[k] !== ']') {
            if (line[k] === '\\' && k + 1 < len) {
              k += 2
              continue
            }
            k++
          }
          if (k < len && line[k] === ']') {
            const firstToken = line.slice(bracketStart, bracketEnd)
            const secondToken = line.slice(bracketEnd, k + 1)
            const bothTimestamps =
              ch !== '!' &&
              EXACT_TS_BRACKET_RE.test(firstToken) &&
              EXACT_TS_BRACKET_RE.test(secondToken)

            if (!bothTimestamps) {
              flushPlain(i)
              segments.push({ text: line.slice(i, k + 1), protected: true })
              i = k + 1
              bufStart = i
              continue
            }
          }
        }
      }
    }

    i++
  }

  flushPlain(len)
  return segments
}

function stripTimestampsFromPlainSegment(
  segment: string,
  prevContextChar: string,
  nextContextChar: string
): { text: string; changed: boolean } {
  let changed = false
  TIMESTAMP_SEGMENT_RE.lastIndex = 0

  const replaced = segment.replace(
    TIMESTAMP_SEGMENT_RE,
    (fullMatch: string, leadWs: string, trailWs: string, offset: number, source: string) => {
      changed = true
      const prevChar = offset > 0 ? source[offset - 1] : prevContextChar
      const afterIdx = offset + fullMatch.length
      const nextChar = afterIdx < source.length ? source[afterIdx] : nextContextChar

      // Start of body or immediately after opening punctuation
      if (!prevChar || OPENING_PUNCT_RE.test(prevChar)) {
        return ''
      }

      // End of line or immediately before closing/trailing punctuation
      if (!nextChar || CLOSING_PUNCT_RE.test(nextChar)) {
        return ''
      }

      // Preserve clean single-space cell padding inside Markdown tables
      if (prevChar === '|' || nextChar === '|') {
        return leadWs || trailWs ? ' ' : ''
      }

      // Closing/opening emphasis markers directly touching the timestamp (`**完成对齐 [02:10]**`, `**[01:23] 完成**`)
      if (trailWs === '' && (nextChar === '*' || nextChar === '_' || nextChar === '~')) {
        return ''
      }
      if (leadWs === '' && (prevChar === '*' || prevChar === '_' || prevChar === '~')) {
        return ''
      }

      // After colons (`**我**: [01:23] 你好`, `要点：[01:23] 推进`)
      if (prevChar === '：') {
        return ''
      }
      if (prevChar === ':') {
        return leadWs || trailWs ? ' ' : ''
      }

      // Immediately before Chinese opening punctuation (`已完成 [01:23]（待确认）`)
      if (CJK_OPENING_PUNCT_RE.test(nextChar) && CJK_CHAR_RE.test(prevChar)) {
        return ''
      }

      // Middle of sentence
      if (leadWs && trailWs) {
        return ' '
      }
      if (leadWs && !trailWs) {
        return CJK_OPENING_PUNCT_RE.test(nextChar) ? '' : ' '
      }
      if (!leadWs && trailWs) {
        return CJK_CHAR_RE.test(prevChar) ? '' : ' '
      }
      return ''
    }
  )

  const finalText = changed
    ? replaced
        .replace(/[ \t]{2,}/g, ' ')
        .replace(/[ \t]+(?=[。，；：！？、.,;!?）)\]】》」』])/g, '')
    : replaced

  return { text: finalText, changed }
}

function stripTimestampsFromLine(line: string): string {
  // Preserve link reference definitions like `[01:23]: https://...`
  if (LINK_REF_DEF_RE.test(line)) {
    return line
  }

  const prefixMatch = BLOCK_PREFIX_RE.exec(line)
  const blockPrefix = prefixMatch ? prefixMatch[1] : ''
  const body = line.slice(blockPrefix.length)

  if (!body || (!body.includes('[') && !body.includes('【'))) {
    return line
  }

  const segments = splitProtectedInlineSegments(body)
  let lineChanged = false
  const outSegments: LineSegment[] = []

  for (let idx = 0; idx < segments.length; idx++) {
    const seg = segments[idx]
    if (seg.protected) {
      outSegments.push(seg)
      continue
    }

    const prevSeg = outSegments.length > 0 ? outSegments[outSegments.length - 1] : null
    const prevContextChar = prevSeg && prevSeg.text ? prevSeg.text[prevSeg.text.length - 1] : ''
    const nextSeg = idx + 1 < segments.length ? segments[idx + 1] : null
    const nextContextChar = nextSeg && nextSeg.text ? nextSeg.text[0] : ''

    const { text, changed } = stripTimestampsFromPlainSegment(
      seg.text,
      prevContextChar,
      nextContextChar
    )
    if (changed) {
      lineChanged = true
    }
    outSegments.push({ text, protected: false })
  }

  if (!lineChanged) {
    return line
  }

  // Trim leading/trailing horizontal space introduced on plain boundary segments only
  if (outSegments.length > 0 && !outSegments[0].protected) {
    outSegments[0] = {
      text: outSegments[0].text.replace(/^[ \t]+/, ''),
      protected: false
    }
  }
  const lastIdx = outSegments.length - 1
  if (lastIdx >= 0 && !outSegments[lastIdx].protected) {
    outSegments[lastIdx] = {
      text: outSegments[lastIdx].text.replace(/[ \t]+$/, ''),
      protected: false
    }
  }

  const cleanedBody = outSegments.map((s) => s.text).join('')

  // If the entire body after a trailing-space block prefix became empty (e.g. `> [01:23]`), trim trailing space on prefix
  if (!cleanedBody) {
    return blockPrefix.replace(/[ \t]+$/, '')
  }

  return `${blockPrefix}${cleanedBody}`
}

/**
 * Strips inline audio jump timestamps (e.g. `[01:23]`, `[00:12:34]`, `【01:23】`,
 * `[01:23-02:45]`, `（[01:23]）`, `[01:20]、[02:35]`) from Markdown while preserving
 * fenced code blocks, inline code, links, task checkboxes, and real prose dates/times.
 */
export function stripMarkdownTimestamps(markdown: string): string {
  if (typeof markdown !== 'string' || !markdown) {
    return ''
  }

  const lineEnding = markdown.includes('\r\n') ? '\r\n' : '\n'
  const lines = markdown.split(/\r?\n/)
  const output: string[] = []

  let activeFenceChar: '`' | '~' | null = null
  let activeFenceLen = 0

  for (const line of lines) {
    if (activeFenceChar !== null) {
      output.push(line)
      const closeRe = new RegExp(`^[ \\t]{0,3}${activeFenceChar}{${activeFenceLen},}[ \\t]*$`)
      if (closeRe.test(line)) {
        activeFenceChar = null
        activeFenceLen = 0
      }
      continue
    }

    const openMatch = FENCE_OPEN_RE.exec(line)
    if (openMatch) {
      const marker = openMatch[1]
      const fenceChar = marker[0] as '`' | '~'
      // CommonMark: backtick info string cannot contain backticks
      const rest = line.slice(openMatch[0].length)
      if (fenceChar === '~' || !rest.includes('`')) {
        activeFenceChar = fenceChar
        activeFenceLen = marker.length
        output.push(line)
        continue
      }
    }

    output.push(stripTimestampsFromLine(line))
  }

  return output.join(lineEnding)
}

/**
 * Formats Markdown content for export, clipboard copy, or Feishu sharing.
 * Returns original Markdown when `includeTimestamps` is `true`, otherwise strips
 * inline audio jump timestamps cleanly.
 */
export function formatMarkdownForExport(markdown: string, includeTimestamps: boolean): string {
  if (typeof markdown !== 'string' || !markdown) {
    return ''
  }
  return includeTimestamps ? markdown : stripMarkdownTimestamps(markdown)
}
