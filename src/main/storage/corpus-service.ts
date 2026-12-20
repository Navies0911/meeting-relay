import { randomUUID } from 'node:crypto'
import type {
  CorpusBulkImportRequest,
  CorpusEntry,
  CorpusEntryInput,
  CorpusImportResult,
  CorpusInjectionPreview,
  ExportResult
} from '@shared/types'
import { type CorpusDbRow, type MeetingDatabase, normalizeRow, normalizeRows } from './database'
import { atomicWriteFileSync } from './paths'

export interface CorpusAliasRule {
  alias: string
  term: string
  corpusEntryId: string
}

export interface CorpusInjectionPreviewResult extends CorpusInjectionPreview {
  aliasMap: Record<string, string>
}

const DEFAULT_ASR_PROMPT_MAX_CHARS = 480

function rowToCorpusEntry(row: CorpusDbRow): CorpusEntry {
  let aliases: string[] = []
  try {
    const parsed = JSON.parse(row.aliases_json) as unknown
    if (Array.isArray(parsed)) {
      aliases = parsed.filter((v): v is string => typeof v === 'string')
    }
  } catch {
    aliases = []
  }

  return {
    id: row.id,
    term: row.term,
    aliases,
    description: row.description,
    category: row.category,
    enabled: row.enabled === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

function normalizeAliases(aliases: string[] | string | undefined, canonicalTerm: string): string[] {
  const rawList = Array.isArray(aliases)
    ? aliases
    : typeof aliases === 'string'
      ? aliases.split(/[,，、;；]+/)
      : []

  const termLower = canonicalTerm.trim().toLowerCase()
  const seen = new Set<string>()
  const result: string[] = []

  for (const raw of rawList) {
    if (typeof raw !== 'string') continue
    const clean = raw.trim()
    if (!clean) continue
    const lower = clean.toLowerCase()
    if (lower === termLower || seen.has(lower)) {
      continue
    }
    seen.add(lower)
    result.push(clean)
  }
  return result
}

function parseBooleanFlexible(value: unknown, fallback = true): boolean {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase()
    if (['false', '0', 'no', 'off', '否', '禁用'].includes(lower)) return false
    if (['true', '1', 'yes', 'on', '是', '启用'].includes(lower)) return true
  }
  return fallback
}

function parseCsvRows(content: string): string[][] {
  const rows: string[][] = []
  let currentRow: string[] = []
  let currentField = ''
  let inQuotes = false
  const text = content.replace(/^\uFEFF/, '')

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          currentField += '"'
          i++
        } else {
          inQuotes = false
        }
      } else {
        currentField += ch
      }
    } else if (ch === '"') {
      inQuotes = true
    } else if (ch === ',') {
      currentRow.push(currentField)
      currentField = ''
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') {
        i++
      }
      currentRow.push(currentField)
      if (currentRow.some((cell) => cell.trim().length > 0)) {
        rows.push(currentRow)
      }
      currentRow = []
      currentField = ''
    } else {
      currentField += ch
    }
  }

  currentRow.push(currentField)
  if (currentRow.some((cell) => cell.trim().length > 0)) {
    rows.push(currentRow)
  }

  return rows
}

function escapeCsvCell(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`
  }
  return value
}

export function buildCorpusInjection(
  entries: CorpusEntry[],
  maxAsrPromptChars = DEFAULT_ASR_PROMPT_MAX_CHARS
): CorpusInjectionPreviewResult {
  const enabledEntries = entries.filter((e) => e.enabled && e.term.trim().length > 0)
  if (enabledEntries.length === 0) {
    return {
      asrPrompt: '',
      aiGlossary: '',
      enabledCount: 0,
      aliasMap: {}
    }
  }

  // 1. Build ASR prompt cleanly capped at ~480 chars without mid-term truncation
  const prefix = '领域术语与专有名词参考：'
  const includedTerms: string[] = []
  let currentLen = prefix.length
  const seenTerms = new Set<string>()

  for (const entry of enabledEntries) {
    const term = entry.term.trim()
    const key = term.toLowerCase()
    if (seenTerms.has(key)) continue
    seenTerms.add(key)

    const separatorLen = includedTerms.length === 0 ? 0 : 1 // '、'
    if (currentLen + separatorLen + term.length > maxAsrPromptChars) {
      break
    }
    includedTerms.push(term)
    currentLen += separatorLen + term.length
  }

  const asrPrompt = includedTerms.length > 0 ? `${prefix}${includedTerms.join('、')}` : ''

  // 2. Build structured Markdown glossary for AI summarization
  const glossaryLines: string[] = []
  for (const entry of enabledEntries) {
    const term = entry.term.trim()
    const aliasesPart =
      entry.aliases.length > 0 ? ` (常见误识: ${entry.aliases.join(', ')})` : ''
    const descPart = entry.description.trim() ? `: ${entry.description.trim()}` : ''
    glossaryLines.push(`- **${term}**${aliasesPart}${descPart}`)
  }

  // 3. Build deterministic aliasMap (`alias -> canonical term`)
  const aliasMap: Record<string, string> = {}
  for (const entry of enabledEntries) {
    const term = entry.term.trim()
    for (const alias of entry.aliases) {
      const cleanAlias = alias.trim()
      if (cleanAlias && cleanAlias.toLowerCase() !== term.toLowerCase()) {
        aliasMap[cleanAlias] = term
      }
    }
  }

  return {
    asrPrompt,
    aiGlossary: glossaryLines.join('\n'),
    enabledCount: enabledEntries.length,
    aliasMap
  }
}

export class CorpusService {
  private readonly db: MeetingDatabase

  constructor(db: MeetingDatabase) {
    this.db = db
  }

  list(): CorpusEntry[] {
    const rows = normalizeRows<CorpusDbRow>(
      this.db.connection
        .prepare(
          `SELECT * FROM corpus_entries
           ORDER BY enabled DESC, category COLLATE NOCASE ASC, term COLLATE NOCASE ASC`
        )
        .all()
    )
    return rows.map(rowToCorpusEntry)
  }

  getEnabledEntries(): CorpusEntry[] {
    const rows = normalizeRows<CorpusDbRow>(
      this.db.connection
        .prepare(
          `SELECT * FROM corpus_entries
           WHERE enabled = 1
           ORDER BY category COLLATE NOCASE ASC, term COLLATE NOCASE ASC`
        )
        .all()
    )
    return rows.map(rowToCorpusEntry)
  }

  get(id: string): CorpusEntry | null {
    const raw = this.db.connection.prepare('SELECT * FROM corpus_entries WHERE id = ?').get(id)
    if (!raw) return null
    return rowToCorpusEntry(normalizeRow<CorpusDbRow>(raw))
  }

  findByTerm(term: string): CorpusEntry | null {
    const raw = this.db.connection
      .prepare('SELECT * FROM corpus_entries WHERE term = ? COLLATE NOCASE LIMIT 1')
      .get(term.trim())
    if (!raw) return null
    return rowToCorpusEntry(normalizeRow<CorpusDbRow>(raw))
  }

  create(input: CorpusEntryInput): CorpusEntry {
    const term = input.term.trim()
    if (!term) {
      throw new Error('Corpus term cannot be empty')
    }

    const now = new Date().toISOString()
    const id = randomUUID()
    const aliases = normalizeAliases(input.aliases, term)
    const description = (input.description ?? '').trim()
    const category = (input.category ?? '').trim() || '通用'
    const enabled = input.enabled !== false

    this.db.connection
      .prepare(
        `INSERT INTO corpus_entries (
           id, term, aliases_json, description, category, enabled, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        term,
        JSON.stringify(aliases),
        description,
        category,
        enabled ? 1 : 0,
        now,
        now
      )

    return {
      id,
      term,
      aliases,
      description,
      category,
      enabled,
      createdAt: now,
      updatedAt: now
    }
  }

  update(id: string, patch: Partial<CorpusEntryInput>): CorpusEntry {
    const existing = this.get(id)
    if (!existing) {
      throw new Error(`Corpus entry not found: ${id}`)
    }

    const term = patch.term !== undefined ? patch.term.trim() : existing.term
    if (!term) {
      throw new Error('Corpus term cannot be empty')
    }

    const aliases =
      patch.aliases !== undefined
        ? normalizeAliases(patch.aliases, term)
        : normalizeAliases(existing.aliases, term)
    const description =
      patch.description !== undefined ? patch.description.trim() : existing.description
    const category =
      patch.category !== undefined ? patch.category.trim() || '通用' : existing.category
    const enabled = patch.enabled !== undefined ? Boolean(patch.enabled) : existing.enabled
    const now = new Date().toISOString()

    this.db.connection
      .prepare(
        `UPDATE corpus_entries
         SET term = ?, aliases_json = ?, description = ?, category = ?, enabled = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(term, JSON.stringify(aliases), description, category, enabled ? 1 : 0, now, id)

    return {
      ...existing,
      term,
      aliases,
      description,
      category,
      enabled,
      updatedAt: now
    }
  }

  delete(id: string): void {
    this.db.connection.prepare('DELETE FROM corpus_entries WHERE id = ?').run(id)
  }

  bulkImport(request: CorpusBulkImportRequest): CorpusImportResult {
    const defaultCategory = request.defaultCategory?.trim() || '通用'
    const parsedItems: Array<Partial<CorpusEntryInput>> = []
    const errors: string[] = []
    let skipped = 0

    const content = request.content ?? ''
    if (!content.trim()) {
      return { added: 0, updated: 0, skipped: 0, errors: [] }
    }

    if (request.format === 'json') {
      try {
        const raw: unknown = JSON.parse(content)
        const list = Array.isArray(raw)
          ? raw
          : raw && typeof raw === 'object' && Array.isArray((raw as { entries?: unknown }).entries)
            ? (raw as { entries: unknown[] }).entries
            : null
        if (!list) {
          return {
            added: 0,
            updated: 0,
            skipped: 1,
            errors: ['JSON import expects an array of entries or { "entries": [...] }.']
          }
        }
        list.forEach((item, index) => {
          if (!item || typeof item !== 'object') {
            skipped++
            errors.push(`Row ${index + 1}: invalid JSON entry`)
            return
          }
          const rec = item as Record<string, unknown>
          const term = typeof rec.term === 'string' ? rec.term.trim() : ''
          if (!term) {
            skipped++
            errors.push(`Row ${index + 1}: missing "term"`)
            return
          }
          parsedItems.push({
            term,
            aliases: normalizeAliases(rec.aliases as string[] | string | undefined, term),
            description: typeof rec.description === 'string' ? rec.description.trim() : '',
            category:
              typeof rec.category === 'string' && rec.category.trim()
                ? rec.category.trim()
                : defaultCategory,
            enabled: parseBooleanFlexible(rec.enabled, true)
          })
        })
      } catch (error) {
        return {
          added: 0,
          updated: 0,
          skipped: 1,
          errors: [
            `Invalid JSON: ${error instanceof Error ? error.message : String(error)}`
          ]
        }
      }
    } else if (request.format === 'csv') {
      const rows = parseCsvRows(content)
      if (rows.length === 0) {
        return { added: 0, updated: 0, skipped: 0, errors: [] }
      }
      const firstRowLower = rows[0].map((c) => c.trim().toLowerCase())
      const hasHeader =
        firstRowLower[0] === 'term' ||
        firstRowLower[0] === '标准词' ||
        firstRowLower.includes('aliases') ||
        firstRowLower.includes('别名')

      const startIndex = hasHeader ? 1 : 0
      const colIdx = {
        term: hasHeader
          ? Math.max(
              0,
              firstRowLower.findIndex((c) => c === 'term' || c === '标准词')
            )
          : 0,
        aliases: hasHeader
          ? firstRowLower.findIndex((c) => c === 'aliases' || c === '别名')
          : 1,
        description: hasHeader
          ? firstRowLower.findIndex((c) => c === 'description' || c === '说明' || c === '业务说明')
          : 2,
        category: hasHeader
          ? firstRowLower.findIndex((c) => c === 'category' || c === '分类')
          : 3,
        enabled: hasHeader
          ? firstRowLower.findIndex((c) => c === 'enabled' || c === '启用')
          : 4
      }

      for (let i = startIndex; i < rows.length; i++) {
        const cols = rows[i]
        const term = (cols[colIdx.term] ?? '').trim()
        if (!term) {
          skipped++
          errors.push(`CSV row ${i + 1}: empty term`)
          continue
        }
        const aliasesRaw = colIdx.aliases >= 0 ? (cols[colIdx.aliases] ?? '') : ''
        const description = colIdx.description >= 0 ? (cols[colIdx.description] ?? '').trim() : ''
        const category =
          colIdx.category >= 0 && cols[colIdx.category]?.trim()
            ? cols[colIdx.category].trim()
            : defaultCategory
        const enabled =
          colIdx.enabled >= 0 && cols[colIdx.enabled]?.trim()
            ? parseBooleanFlexible(cols[colIdx.enabled], true)
            : true

        parsedItems.push({
          term,
          aliases: normalizeAliases(aliasesRaw, term),
          description,
          category,
          enabled
        })
      }
    } else {
      // Plain text format:
      // `标准词 | 别名1, 别名2 | 业务解释 | 分类` or tab-separated or single term per line
      const lines = content.split(/\r?\n/)
      lines.forEach((rawLine, idx) => {
        const line = rawLine.trim()
        if (!line || line.startsWith('#') || line.startsWith('//')) {
          return
        }

        const delimiter = line.includes('|') ? '|' : line.includes('\t') ? '\t' : null
        const parts = delimiter ? line.split(delimiter).map((p) => p.trim()) : [line]
        const term = parts[0] ?? ''
        if (!term) {
          skipped++
          errors.push(`Line ${idx + 1}: empty term`)
          return
        }

        parsedItems.push({
          term,
          aliases: normalizeAliases(parts[1] ?? '', term),
          description: parts[2] ?? '',
          category: parts[3] || defaultCategory,
          enabled: true
        })
      })
    }

    let added = 0
    let updated = 0

    this.db.transaction(() => {
      for (const item of parsedItems) {
        const term = item.term?.trim()
        if (!term) {
          skipped++
          continue
        }
        const existing = this.findByTerm(term)
        if (existing) {
          const mergedAliases = normalizeAliases(
            [...existing.aliases, ...(item.aliases ?? [])],
            existing.term
          )
          const description = item.description || existing.description
          const category =
            item.category && item.category !== '通用' ? item.category : existing.category
          const enabled = item.enabled !== undefined ? item.enabled : existing.enabled
          this.update(existing.id, {
            term: existing.term,
            aliases: mergedAliases,
            description,
            category,
            enabled
          })
          updated++
        } else {
          this.create({
            term,
            aliases: item.aliases ?? [],
            description: item.description ?? '',
            category: item.category || defaultCategory,
            enabled: item.enabled !== false
          })
          added++
        }
      }
    })

    return { added, updated, skipped, errors }
  }

  exportContent(format: 'json' | 'csv'): string {
    const entries = this.list()
    if (format === 'json') {
      const payload = entries.map((e) => ({
        term: e.term,
        aliases: e.aliases,
        description: e.description,
        category: e.category,
        enabled: e.enabled
      }))
      return `${JSON.stringify(payload, null, 2)}\n`
    }

    const lines = ['term,aliases,description,category,enabled']
    for (const entry of entries) {
      lines.push(
        [
          escapeCsvCell(entry.term),
          escapeCsvCell(entry.aliases.join(', ')),
          escapeCsvCell(entry.description),
          escapeCsvCell(entry.category),
          entry.enabled ? 'true' : 'false'
        ].join(',')
      )
    }
    return `${lines.join('\n')}\n`
  }

  exportToFile(format: 'json' | 'csv', outputPath: string): ExportResult {
    try {
      const content = this.exportContent(format)
      atomicWriteFileSync(outputPath, content)
      return { ok: true, filePath: outputPath }
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      }
    }
  }

  previewInjection(options?: { maxAsrPromptChars?: number }): CorpusInjectionPreviewResult {
    return buildCorpusInjection(
      this.getEnabledEntries(),
      options?.maxAsrPromptChars ?? DEFAULT_ASR_PROMPT_MAX_CHARS
    )
  }

  getAliasRules(): CorpusAliasRule[] {
    const enabled = this.getEnabledEntries()
    const rules: CorpusAliasRule[] = []
    for (const entry of enabled) {
      const canonical = entry.term.trim()
      if (!canonical) continue
      for (const alias of entry.aliases) {
        const cleanAlias = alias.trim()
        if (cleanAlias && cleanAlias.toLowerCase() !== canonical.toLowerCase()) {
          rules.push({
            alias: cleanAlias,
            term: canonical,
            corpusEntryId: entry.id
          })
        }
      }
    }
    // Longest alias first so multi-character / multi-word aliases win over shorter substrings
    rules.sort((a, b) => b.alias.length - a.alias.length)
    return rules
  }
}
