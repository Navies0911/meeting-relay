import { useEffect, useState } from 'react'
import { Loader2, X } from 'lucide-react'
import { t } from '../../../shared/i18n'
import type {
  LocaleCode,
  SummaryTemplate,
  SummaryTemplateInput
} from '../../../shared/types'
import { ui } from '../lib/uiText'

interface TemplateEditorModalProps {
  open: boolean
  template: SummaryTemplate | null
  locale: LocaleCode
  saving: boolean
  onSave: (input: SummaryTemplateInput) => Promise<void>
  onClose: () => void
}

export function TemplateEditorModal({
  open,
  template,
  locale,
  saving,
  onSave,
  onClose
}: TemplateEditorModalProps) {
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [systemPrompt, setSystemPrompt] = useState('')
  const [userPromptTemplate, setUserPromptTemplate] = useState('')

  useEffect(() => {
    if (!open) return
    setName(template?.name ?? '')
    setDescription(template?.description ?? '')
    setSystemPrompt(
      template?.systemPrompt ??
        (locale === 'zh-CN'
          ? '你是一位专业商务会议纪要助手。请基于转写与术语表提炼清晰、客观、无编造的 Markdown 纪要，重要结论旁附带时间戳引用如 [05:12]。'
          : 'You are an expert business meeting analyst. Synthesize a crisp, factual Markdown summary grounded strictly in the transcript and glossary, citing timestamps like [05:12].')
    )
    setUserPromptTemplate(
      template?.userPromptTemplate ??
        `会议标题：{{title}}\n来源：{{appName}}\n时间：{{startedAt}}（时长 {{duration}}）\n{{#if notes}}\n用户备注：\n{{notes}}\n{{/if}}\n\n请输出结构化纪要：\n## 核心摘要\n## 关键要点\n## 行动项（Action Items）\n\n---\n转写记录：\n{{transcript}}`
    )
  }, [open, template, locale])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving) onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, saving, onClose])

  if (!open) return null

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!name.trim() || !systemPrompt.trim() || !userPromptTemplate.trim()) return
    await onSave({
      id: template?.id,
      name: name.trim(),
      description: description.trim(),
      systemPrompt: systemPrompt.trim(),
      userPromptTemplate: userPromptTemplate.trim()
    })
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/35 p-4 backdrop-blur-[2px] dark:bg-black/60"
      onClick={() => {
        if (!saving) onClose()
      }}
    >
      <form
        onSubmit={(e) => void handleSubmit(e)}
        onClick={(e) => e.stopPropagation()}
        className="animate-mr-fade-in flex max-h-[88vh] w-full max-w-2xl flex-col rounded-2xl border border-[#E5E7EB] bg-white shadow-xl dark:border-[#252A36] dark:bg-[#161922]"
      >
        <div className="flex items-center justify-between border-b border-[#ECEEF2] px-6 py-4 dark:border-[#252A36]">
          <h3 className="text-[15px] font-semibold text-[#111827] dark:text-[#F3F4F6]">
            {template ? `${t(locale, 'action.edit')} · ${template.name}` : ui(locale, 'settings.newTemplate')}
          </h3>
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            className="rounded-lg p-1 text-[#9CA3AF] hover:bg-slate-100 hover:text-[#374151] dark:hover:bg-slate-800"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-6 py-5">
          <div>
            <label className="mb-1 block text-xs font-medium text-[#374151] dark:text-slate-300">
              {ui(locale, 'settings.templateName')} *
            </label>
            <input
              type="text"
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="w-full rounded-xl border border-[#E5E7EB] bg-[#F8F9FB] px-3 py-2 text-xs text-[#111827] focus:border-indigo-400 focus:bg-white focus:ring-2 focus:ring-indigo-500/15 focus:outline-none dark:border-[#252A36] dark:bg-[#0F1117] dark:text-[#F3F4F6]"
            />
          </div>

          <div>
            <label className="mb-1 block text-xs font-medium text-[#374151] dark:text-slate-300">
              {ui(locale, 'settings.templateDesc')}
            </label>
            <input
              type="text"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              className="w-full rounded-xl border border-[#E5E7EB] bg-[#F8F9FB] px-3 py-2 text-xs text-[#111827] focus:border-indigo-400 focus:bg-white focus:ring-2 focus:ring-indigo-500/15 focus:outline-none dark:border-[#252A36] dark:bg-[#0F1117] dark:text-[#F3F4F6]"
            />
          </div>

          <div>
            <label className="mb-1 block text-xs font-medium text-[#374151] dark:text-slate-300">
              {ui(locale, 'settings.templateSystemPrompt')} *
            </label>
            <textarea
              required
              rows={5}
              value={systemPrompt}
              onChange={(e) => setSystemPrompt(e.target.value)}
              className="w-full rounded-xl border border-[#E5E7EB] bg-[#F8F9FB] p-3 font-mono text-xs leading-relaxed text-[#111827] focus:border-indigo-400 focus:bg-white focus:ring-2 focus:ring-indigo-500/15 focus:outline-none dark:border-[#252A36] dark:bg-[#0F1117] dark:text-[#F3F4F6]"
            />
          </div>

          <div>
            <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
              <label className="text-xs font-medium text-[#374151] dark:text-slate-300">
                {ui(locale, 'settings.templateUserPrompt')} *
              </label>
              <span className="font-mono text-[10.5px] text-[#6B7280] dark:text-[#9CA3AF]">
                {ui(locale, 'settings.templateVarsHint')}
              </span>
            </div>
            <textarea
              required
              rows={8}
              value={userPromptTemplate}
              onChange={(e) => setUserPromptTemplate(e.target.value)}
              className="w-full rounded-xl border border-[#E5E7EB] bg-[#F8F9FB] p-3 font-mono text-xs leading-relaxed text-[#111827] focus:border-indigo-400 focus:bg-white focus:ring-2 focus:ring-indigo-500/15 focus:outline-none dark:border-[#252A36] dark:bg-[#0F1117] dark:text-[#F3F4F6]"
            />
          </div>
        </div>

        <div className="flex justify-end gap-2 border-t border-[#ECEEF2] px-6 py-4 dark:border-[#252A36]">
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            className="rounded-xl border border-[#E5E7EB] bg-white px-4 py-2 text-xs font-medium text-[#374151] hover:bg-[#F8F9FB] dark:border-[#252A36] dark:bg-[#1C202B] dark:text-slate-200"
          >
            {t(locale, 'action.cancel')}
          </button>
          <button
            type="submit"
            disabled={saving || !name.trim() || !systemPrompt.trim() || !userPromptTemplate.trim()}
            className="inline-flex items-center gap-1.5 rounded-xl bg-[#4F46E5] px-4 py-2 text-xs font-semibold text-white hover:bg-[#4338CA] disabled:opacity-50 dark:bg-[#6366F1] dark:hover:bg-[#818CF8]"
          >
            {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            <span>{t(locale, 'action.save')}</span>
          </button>
        </div>
      </form>
    </div>
  )
}
