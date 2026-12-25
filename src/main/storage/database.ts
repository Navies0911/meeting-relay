import { existsSync, mkdirSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { MeetingStatus, PipelineStage, SearchResult } from '@shared/types'

export interface MeetingDbRow {
  id: string
  title: string
  app_id: string
  app_name: string
  status: MeetingStatus
  started_at: string
  ended_at: string | null
  duration_sec: number
  dir_path: string
  has_mic_audio: number
  has_system_audio: number
  has_transcript: number
  has_summary: number
  segment_count: number
  summary_template_id: string | null
  error_message: string | null
  tags_json: string
  speaker_aliases_json: string
  transcript_text: string
  summary_text: string
  notes_text: string
  created_at: string
  updated_at: string
}

export interface CorpusDbRow {
  id: string
  term: string
  aliases_json: string
  description: string
  category: string
  enabled: number
  created_at: string
  updated_at: string
}

export interface TemplateDbRow {
  id: string
  name: string
  description: string
  system_prompt: string
  user_prompt_template: string
  is_built_in: number
  updated_at: string
}

export interface PipelineJobRecord {
  id: string
  meetingId: string
  jobType: 'transcribe' | 'summarize'
  status: 'running' | 'completed' | 'failed' | 'canceled'
  stage: PipelineStage
  progress: number
  errorMessage?: string
  startedAt: string
  finishedAt?: string
  updatedAt: string
}

interface PipelineJobDbRow {
  id: string
  meeting_id: string
  job_type: 'transcribe' | 'summarize'
  status: 'running' | 'completed' | 'failed' | 'canceled'
  stage: PipelineStage
  progress: number
  error_message: string | null
  started_at: string
  finished_at: string | null
  updated_at: string
}

interface SearchRow {
  id: string
  title: string
  app_name: string
  started_at: string
  duration_sec: number
  status: MeetingStatus
  tags_json: string
  transcript_text: string
  summary_text: string
  notes_text: string
  score: number
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meetings (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  app_id TEXT NOT NULL,
  app_name TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  duration_sec REAL NOT NULL DEFAULT 0,
  dir_path TEXT NOT NULL,
  has_mic_audio INTEGER NOT NULL DEFAULT 0,
  has_system_audio INTEGER NOT NULL DEFAULT 0,
  has_transcript INTEGER NOT NULL DEFAULT 0,
  has_summary INTEGER NOT NULL DEFAULT 0,
  segment_count INTEGER NOT NULL DEFAULT 0,
  summary_template_id TEXT,
  error_message TEXT,
  tags_json TEXT NOT NULL DEFAULT '[]',
  speaker_aliases_json TEXT NOT NULL DEFAULT '{}',
  transcript_text TEXT NOT NULL DEFAULT '',
  summary_text TEXT NOT NULL DEFAULT '',
  notes_text TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_meetings_started_at ON meetings(started_at DESC);
CREATE INDEX IF NOT EXISTS idx_meetings_status ON meetings(status);

CREATE TABLE IF NOT EXISTS corpus_entries (
  id TEXT PRIMARY KEY,
  term TEXT NOT NULL,
  aliases_json TEXT NOT NULL DEFAULT '[]',
  description TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_corpus_term ON corpus_entries(term COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_corpus_category ON corpus_entries(category);

CREATE TABLE IF NOT EXISTS summary_templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  system_prompt TEXT NOT NULL,
  user_prompt_template TEXT NOT NULL,
  is_built_in INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS pipeline_jobs (
  id TEXT PRIMARY KEY,
  meeting_id TEXT NOT NULL,
  job_type TEXT NOT NULL,
  status TEXT NOT NULL,
  stage TEXT NOT NULL DEFAULT 'preparing',
  progress REAL NOT NULL DEFAULT 0,
  error_message TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (meeting_id) REFERENCES meetings(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_pipeline_jobs_meeting ON pipeline_jobs(meeting_id, started_at DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS meetings_fts USING fts5(
  meeting_id UNINDEXED,
  title,
  app_name,
  tags_text,
  transcript_text,
  summary_text,
  notes_text,
  tokenize='trigram'
);
`

/**
 * `node:sqlite` returns null-prototype objects. Normalize to standard plain objects.
 */
export function normalizeRow<T>(row: unknown): T {
  return { ...(row as Record<string, unknown>) } as T
}

export function normalizeRows<T>(rows: unknown[]): T[] {
  return rows.map((row) => normalizeRow<T>(row))
}

/**
 * Safely quotes a token for SQLite FTS5 MATCH queries (escaping embedded double quotes).
 */
export function quoteFts5Token(token: string): string {
  return `"${token.replace(/"/g, '""')}"`
}

function escapeLikePattern(token: string): string {
  return token.replace(/[\\%_]/g, (ch) => `\\${ch}`)
}

function stripLightMarkdown(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/gm, ' ')
    .replace(/^\s*(?:#{1,6}\s+|>\s*)/gm, '')
    .replace(/^\s*[-*+]\s+(?:\[[ xX]\]\s+)?/gm, '')
    .replace(/^\s*\|\s*|\s*\|\s*$/gm, '')
    .replace(/\s*\|\s*/g, ' · ')
    .replace(/(\*\*|__|~~|`)/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function extractSnippet(text: string, tokens: string[], maxLength = 120): string {
  const collapsed = stripLightMarkdown(text)
  if (!collapsed) {
    return ''
  }

  const lower = collapsed.toLowerCase()
  let matchIdx = -1

  for (const tok of tokens) {
    const idx = lower.indexOf(tok.toLowerCase())
    if (idx !== -1 && (matchIdx === -1 || idx < matchIdx)) {
      matchIdx = idx
    }
  }

  if (matchIdx === -1) {
    if (collapsed.length <= maxLength) {
      return collapsed
    }
    return `${collapsed.slice(0, maxLength - 1).trimEnd()}…`
  }

  const contextBefore = 16
  const start = Math.max(0, matchIdx - contextBefore)
  const end = Math.min(collapsed.length, start + maxLength)

  const prefix = start > 0 ? '…' : ''
  const suffix = end < collapsed.length ? '…' : ''
  return `${prefix}${collapsed.slice(start, end).trim()}${suffix}`
}

function parseTagsJson(raw: string | null | undefined): string[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed)
      ? parsed.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
      : []
  } catch {
    return []
  }
}

function resolveMatchField(
  row: Pick<SearchRow, 'title' | 'tags_json' | 'summary_text' | 'transcript_text' | 'notes_text'>,
  tokens: string[]
): { source: SearchResult['matchSource']; snippet: string; priorityBoost: number } {
  const tags = parseTagsJson(row.tags_json)
  const tagsDisplay = tags.map((tag) => `【${tag}】`).join(' ')
  const fields: Array<{
    source: SearchResult['matchSource']
    text: string
    priorityBoost: number
  }> = [
    { source: 'title', text: row.title, priorityBoost: 100 },
    { source: 'tags', text: tagsDisplay, priorityBoost: 85 },
    { source: 'summary', text: row.summary_text, priorityBoost: 70 },
    { source: 'transcript', text: row.transcript_text, priorityBoost: 55 },
    { source: 'notes', text: row.notes_text, priorityBoost: 45 }
  ]

  for (const field of fields) {
    if (!field.text) continue
    const lower = field.text.toLowerCase()
    if (tokens.some((tok) => lower.includes(tok.toLowerCase()))) {
      return {
        source: field.source,
        snippet: field.source === 'tags' ? field.text : extractSnippet(field.text, tokens),
        priorityBoost: field.priorityBoost
      }
    }
  }

  // Fallback when matched via app_name or trigram normalization
  const fallbackText = row.summary_text || row.transcript_text || row.notes_text || row.title
  return {
    source: 'title',
    snippet: extractSnippet(fallbackText, tokens),
    priorityBoost: 30
  }
}

export class MeetingDatabase {
  readonly dbPath: string
  readonly connection: DatabaseSync
  private txDepth = 0
  private closed = false

  constructor(dbPath: string) {
    this.dbPath = dbPath
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true })
    }

    this.connection = new DatabaseSync(dbPath)
    this.initializePragmas()
    this.initializeSchema()
  }

  private initializePragmas(): void {
    this.connection.exec('PRAGMA busy_timeout = 5000;')
    this.connection.exec('PRAGMA foreign_keys = ON;')
    if (this.dbPath !== ':memory:') {
      this.connection.exec('PRAGMA journal_mode = WAL;')
      this.connection.exec('PRAGMA synchronous = NORMAL;')
    }
  }

  private initializeSchema(): void {
    this.connection.exec(SCHEMA_SQL)
    this.migrateFtsTagsColumnIfNeeded()
  }

  private migrateFtsTagsColumnIfNeeded(): void {
    const cols = normalizeRows<{ name: string }>(
      this.connection.prepare('PRAGMA table_info(meetings_fts)').all()
    )
    const hasTagsText = cols.some((c) => c.name === 'tags_text')
    if (hasTagsText) return

    this.transaction(() => {
      this.connection.exec('DROP TABLE IF EXISTS meetings_fts;')
      this.connection.exec(`
        CREATE VIRTUAL TABLE meetings_fts USING fts5(
          meeting_id UNINDEXED,
          title,
          app_name,
          tags_text,
          transcript_text,
          summary_text,
          notes_text,
          tokenize='trigram'
        );
      `)
      const existingRows = normalizeRows<
        Pick<
          MeetingDbRow,
          'id' | 'title' | 'app_name' | 'tags_json' | 'transcript_text' | 'summary_text' | 'notes_text'
        >
      >(
        this.connection
          .prepare(
            'SELECT id, title, app_name, tags_json, transcript_text, summary_text, notes_text FROM meetings'
          )
          .all()
      )
      const insertStmt = this.connection.prepare(
        `INSERT INTO meetings_fts (
           meeting_id, title, app_name, tags_text, transcript_text, summary_text, notes_text
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      for (const row of existingRows) {
        insertStmt.run(
          row.id,
          row.title,
          row.app_name,
          parseTagsJson(row.tags_json).join(' '),
          row.transcript_text,
          row.summary_text,
          row.notes_text
        )
      }
    })
  }

  /**
   * Executes a synchronous callback inside a SQLite transaction (supporting nested savepoints).
   */
  transaction<T>(fn: () => T): T {
    const isOuter = this.txDepth === 0
    const savepointName = `sp_${this.txDepth}`
    this.txDepth++

    try {
      this.connection.exec(isOuter ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${savepointName}`)
      const result = fn()
      this.connection.exec(isOuter ? 'COMMIT' : `RELEASE SAVEPOINT ${savepointName}`)
      return result
    } catch (error) {
      try {
        this.connection.exec(
          isOuter ? 'ROLLBACK' : `ROLLBACK TO SAVEPOINT ${savepointName}; RELEASE SAVEPOINT ${savepointName}`
        )
      } catch {
        // Ignore rollback failure if connection is already aborted
      }
      throw error
    } finally {
      this.txDepth--
    }
  }

  upsertMeetingFts(entry: {
    meetingId: string
    title: string
    appName: string
    tagsText?: string
    transcriptText: string
    summaryText: string
    notesText: string
  }): void {
    this.transaction(() => {
      this.connection
        .prepare('DELETE FROM meetings_fts WHERE meeting_id = ?')
        .run(entry.meetingId)
      this.connection
        .prepare(
          `INSERT INTO meetings_fts (
             meeting_id, title, app_name, tags_text, transcript_text, summary_text, notes_text
           ) VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          entry.meetingId,
          entry.title,
          entry.appName,
          entry.tagsText ?? '',
          entry.transcriptText,
          entry.summaryText,
          entry.notesText
        )
    })
  }

  deleteMeetingFts(meetingId: string): void {
    this.connection.prepare('DELETE FROM meetings_fts WHERE meeting_id = ?').run(meetingId)
  }

  /**
   * Searches meetings using SQLite FTS5 `trigram` for >= 3-char queries, and seamlessly
   * falls back to parameterized `LIKE` substring search for 1-2 char queries (e.g. "飞书", "报价").
   */
  search(query: string, limit = 30): SearchResult[] {
    const trimmed = query.trim()
    if (!trimmed) {
      return []
    }

    const safeLimit = Math.min(200, Math.max(1, Math.floor(limit)))
    const tokens = trimmed.split(/\s+/).filter(Boolean)
    if (tokens.length === 0) {
      return []
    }

    const canUseFts5 = tokens.every((tok) => Array.from(tok).length >= 3)

    if (canUseFts5) {
      const ftsQuery = tokens.map(quoteFts5Token).join(' AND ')
      try {
        const rawRows = this.connection
          .prepare(
            `SELECT
               m.id,
               m.title,
               m.app_name,
               m.started_at,
               m.duration_sec,
               m.status,
               m.tags_json,
               m.transcript_text,
               m.summary_text,
               m.notes_text,
               (-bm25(meetings_fts, 0.0, 10.0, 2.0, 8.0, 4.0, 6.0, 3.0)) AS score
             FROM meetings_fts
             JOIN meetings m ON m.id = meetings_fts.meeting_id
             WHERE meetings_fts MATCH ?
             ORDER BY score DESC, m.started_at DESC
             LIMIT ?`
          )
          .all(ftsQuery, safeLimit)

        const rows = normalizeRows<SearchRow>(rawRows)
        if (rows.length > 0) {
          return rows.map((row) => {
            const matched = resolveMatchField(row, tokens)
            return {
              meetingId: row.id,
              title: row.title,
              appName: row.app_name,
              startedAt: row.started_at,
              durationSec: row.duration_sec,
              status: row.status,
              matchSource: matched.source,
              snippet: matched.snippet,
              rank: Number((matched.priorityBoost + Math.max(0, row.score)).toFixed(4))
            }
          })
        }
      } catch {
        // Fall through to LIKE search if FTS5 rejects unusual syntax
      }
    }

    return this.searchWithLike(tokens, safeLimit)
  }

  private searchWithLike(tokens: string[], limit: number): SearchResult[] {
    const clauses: string[] = []
    const params: Array<string | number> = []

    for (const token of tokens) {
      const pattern = `%${escapeLikePattern(token)}%`
      clauses.push(
        `(title LIKE ? ESCAPE '\\' OR app_name LIKE ? ESCAPE '\\' OR tags_json LIKE ? ESCAPE '\\' OR transcript_text LIKE ? ESCAPE '\\' OR summary_text LIKE ? ESCAPE '\\' OR notes_text LIKE ? ESCAPE '\\')`
      )
      params.push(pattern, pattern, pattern, pattern, pattern, pattern)
    }

    const sql = `
      SELECT
        id,
        title,
        app_name,
        started_at,
        duration_sec,
        status,
        tags_json,
        transcript_text,
        summary_text,
        notes_text,
        0.0 AS score
      FROM meetings
      WHERE ${clauses.join(' AND ')}
      ORDER BY started_at DESC
      LIMIT ?
    `
    params.push(limit)

    const rawRows = this.connection.prepare(sql).all(...params)
    const rows = normalizeRows<SearchRow>(rawRows)

    const mapped = rows.map((row, index) => {
      const matched = resolveMatchField(row, tokens)
      // Combine field priority boost with recency decay
      const rank = Number((matched.priorityBoost + Math.max(0, 10 - index * 0.05)).toFixed(4))
      return {
        meetingId: row.id,
        title: row.title,
        appName: row.app_name,
        startedAt: row.started_at,
        durationSec: row.duration_sec,
        status: row.status,
        matchSource: matched.source,
        snippet: matched.snippet,
        rank
      }
    })

    mapped.sort((a, b) => b.rank - a.rank || b.startedAt.localeCompare(a.startedAt))
    return mapped
  }

  createPipelineJob(job: {
    id: string
    meetingId: string
    jobType: 'transcribe' | 'summarize'
    stage?: PipelineStage
  }): PipelineJobRecord {
    const now = new Date().toISOString()
    const stage = job.stage ?? 'preparing'
    this.connection
      .prepare(
        `INSERT INTO pipeline_jobs (
           id, meeting_id, job_type, status, stage, progress, error_message, started_at, finished_at, updated_at
         ) VALUES (?, ?, ?, 'running', ?, 0, NULL, ?, NULL, ?)`
      )
      .run(job.id, job.meetingId, job.jobType, stage, now, now)

    return {
      id: job.id,
      meetingId: job.meetingId,
      jobType: job.jobType,
      status: 'running',
      stage,
      progress: 0,
      startedAt: now,
      updatedAt: now
    }
  }

  updatePipelineJob(
    jobId: string,
    patch: {
      status?: 'running' | 'completed' | 'failed' | 'canceled'
      stage?: PipelineStage
      progress?: number
      errorMessage?: string | null
      finishedAt?: string | null
    }
  ): void {
    const now = new Date().toISOString()
    const existingRaw = this.connection
      .prepare('SELECT * FROM pipeline_jobs WHERE id = ?')
      .get(jobId)
    if (!existingRaw) {
      return
    }
    const existing = normalizeRow<PipelineJobDbRow>(existingRaw)
    this.connection
      .prepare(
        `UPDATE pipeline_jobs
         SET status = ?, stage = ?, progress = ?, error_message = ?, finished_at = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        patch.status ?? existing.status,
        patch.stage ?? existing.stage,
        patch.progress ?? existing.progress,
        patch.errorMessage !== undefined ? patch.errorMessage : existing.error_message,
        patch.finishedAt !== undefined ? patch.finishedAt : existing.finished_at,
        now,
        jobId
      )
  }

  listPipelineJobs(meetingId: string, limit = 20): PipelineJobRecord[] {
    const rows = normalizeRows<PipelineJobDbRow>(
      this.connection
        .prepare(
          `SELECT * FROM pipeline_jobs
           WHERE meeting_id = ?
           ORDER BY started_at DESC
           LIMIT ?`
        )
        .all(meetingId, limit)
    )
    return rows.map((row) => ({
      id: row.id,
      meetingId: row.meeting_id,
      jobType: row.job_type,
      status: row.status,
      stage: row.stage,
      progress: row.progress,
      errorMessage: row.error_message ?? undefined,
      startedAt: row.started_at,
      finishedAt: row.finished_at ?? undefined,
      updatedAt: row.updated_at
    }))
  }

  getDbFileSize(): number {
    if (this.dbPath === ':memory:') {
      return 0
    }
    let total = 0
    for (const candidate of [this.dbPath, `${this.dbPath}-wal`, `${this.dbPath}-shm`]) {
      if (existsSync(candidate)) {
        try {
          total += statSync(candidate).size
        } catch {
          // Ignore race during checkpoint
        }
      }
    }
    return total
  }

  close(): void {
    if (!this.closed) {
      this.closed = true
      this.connection.close()
    }
  }
}
