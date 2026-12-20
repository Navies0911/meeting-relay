import { randomUUID } from 'node:crypto'
import { BUILT_IN_SUMMARY_TEMPLATES } from '@shared/presets'
import type { SummaryTemplate, SummaryTemplateInput } from '@shared/types'
import { type MeetingDatabase, normalizeRow, normalizeRows, type TemplateDbRow } from './database'

const BUILT_IN_ORDER = new Map<string, number>(
  BUILT_IN_SUMMARY_TEMPLATES.map((tpl, idx) => [tpl.id, idx])
)

function rowToTemplate(row: TemplateDbRow): SummaryTemplate {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    systemPrompt: row.system_prompt,
    userPromptTemplate: row.user_prompt_template,
    isBuiltIn: row.is_built_in === 1,
    updatedAt: row.updated_at
  }
}

export class TemplateService {
  private readonly db: MeetingDatabase

  constructor(db: MeetingDatabase) {
    this.db = db
    this.seedBuiltInsIfMissing()
  }

  seedBuiltInsIfMissing(): void {
    const insertStmt = this.db.connection.prepare(
      `INSERT OR IGNORE INTO summary_templates (
         id, name, description, system_prompt, user_prompt_template, is_built_in, updated_at
       ) VALUES (?, ?, ?, ?, ?, 1, ?)`
    )

    this.db.transaction(() => {
      for (const tpl of BUILT_IN_SUMMARY_TEMPLATES) {
        insertStmt.run(
          tpl.id,
          tpl.name,
          tpl.description,
          tpl.systemPrompt,
          tpl.userPromptTemplate,
          tpl.updatedAt
        )
      }
    })
  }

  list(): SummaryTemplate[] {
    const rows = normalizeRows<TemplateDbRow>(
      this.db.connection.prepare('SELECT * FROM summary_templates').all()
    )
    const templates = rows.map(rowToTemplate)
    templates.sort((a, b) => {
      if (a.isBuiltIn !== b.isBuiltIn) {
        return a.isBuiltIn ? -1 : 1
      }
      if (a.isBuiltIn && b.isBuiltIn) {
        const orderA = BUILT_IN_ORDER.get(a.id) ?? 999
        const orderB = BUILT_IN_ORDER.get(b.id) ?? 999
        return orderA - orderB
      }
      return b.updatedAt.localeCompare(a.updatedAt)
    })
    return templates
  }

  get(id: string): SummaryTemplate | null {
    const raw = this.db.connection
      .prepare('SELECT * FROM summary_templates WHERE id = ?')
      .get(id)
    if (!raw) return null
    return rowToTemplate(normalizeRow<TemplateDbRow>(raw))
  }

  save(input: SummaryTemplateInput): SummaryTemplate {
    const name = input.name.trim()
    const systemPrompt = input.systemPrompt.trim()
    const userPromptTemplate = input.userPromptTemplate.trim()
    const description = (input.description ?? '').trim()

    if (!name) {
      throw new Error('Template name cannot be empty')
    }
    if (!systemPrompt) {
      throw new Error('Template systemPrompt cannot be empty')
    }
    if (!userPromptTemplate) {
      throw new Error('Template userPromptTemplate cannot be empty')
    }

    const now = new Date().toISOString()
    const requestedId = input.id?.trim()
    const existing = requestedId ? this.get(requestedId) : null

    if (existing) {
      this.db.connection
        .prepare(
          `UPDATE summary_templates
           SET name = ?, description = ?, system_prompt = ?, user_prompt_template = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(name, description, systemPrompt, userPromptTemplate, now, existing.id)

      return {
        ...existing,
        name,
        description,
        systemPrompt,
        userPromptTemplate,
        updatedAt: now
      }
    }

    const id = requestedId || `custom-${randomUUID().slice(0, 8)}`
    this.db.connection
      .prepare(
        `INSERT INTO summary_templates (
           id, name, description, system_prompt, user_prompt_template, is_built_in, updated_at
         ) VALUES (?, ?, ?, ?, ?, 0, ?)`
      )
      .run(id, name, description, systemPrompt, userPromptTemplate, now)

    return {
      id,
      name,
      description,
      systemPrompt,
      userPromptTemplate,
      isBuiltIn: false,
      updatedAt: now
    }
  }

  delete(id: string): void {
    const existing = this.get(id)
    if (!existing) {
      return
    }
    if (existing.isBuiltIn) {
      throw new Error(`Cannot delete built-in summary template "${existing.id}". Use resetBuiltIns() to restore defaults.`)
    }
    this.db.connection.prepare('DELETE FROM summary_templates WHERE id = ?').run(id)
  }

  resetBuiltIns(): SummaryTemplate[] {
    const upsertStmt = this.db.connection.prepare(
      `INSERT INTO summary_templates (
         id, name, description, system_prompt, user_prompt_template, is_built_in, updated_at
       ) VALUES (?, ?, ?, ?, ?, 1, ?)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         description = excluded.description,
         system_prompt = excluded.system_prompt,
         user_prompt_template = excluded.user_prompt_template,
         is_built_in = 1,
         updated_at = excluded.updated_at`
    )

    this.db.transaction(() => {
      for (const tpl of BUILT_IN_SUMMARY_TEMPLATES) {
        upsertStmt.run(
          tpl.id,
          tpl.name,
          tpl.description,
          tpl.systemPrompt,
          tpl.userPromptTemplate,
          tpl.updatedAt
        )
      }
    })

    return this.list()
  }
}
