import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  BookOpen,
  Check,
  ChevronDown,
  Copy,
  Download,
  Eye,
  Loader2,
  PenLine,
  Plus,
  Search,
  Sparkles,
  Trash2,
  Upload,
  Wand2,
  X
} from 'lucide-react'
import { t } from '../../../shared/i18n'
import type {
  CorpusBulkImportRequest,
  CorpusEntry,
  CorpusEntryInput,
  CorpusImportResult,
  CorpusInjectionPreview,
  LocaleCode
} from '../../../shared/types'
import { getErrorMessage } from '../lib/format'
import { ui } from '../lib/uiText'
import { ConfirmDialog } from '../components/ConfirmDialog'
import { useToast } from '../components/Toast'

interface CorpusPageProps {
  locale: LocaleCode
}

const DEFAULT_CATEGORIES_ZH = ['客户名称', '产品术语', '内部简称', '行业词汇']
const DEFAULT_CATEGORIES_EN = ['Clients', 'Products', 'Acronyms', 'Industry']

export function CorpusPage({ locale }: CorpusPageProps) {
  const toast = useToast()

  const [entries, setEntries] = useState<CorpusEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [search, setSearch] = useState('')
  const [activeCategory, setActiveCategory] = useState<string>('__all__')

  // Add/Edit Modal
  const [modalOpen, setModalOpen] = useState(false)
  const [editingEntry, setEditingEntry] = useState<CorpusEntry | null>(null)
  const [formTerm, setFormTerm] = useState('')
  const [formAliases, setFormAliases] = useState('')
  const [formCategory, setFormCategory] = useState('')
  const [formDescription, setFormDescription] = useState('')
  const [formEnabled, setFormEnabled] = useState(true)
  const [savingEntry, setSavingEntry] = useState(false)

  // Bulk Import Modal
  const [bulkOpen, setBulkOpen] = useState(false)
  const [bulkFormat, setBulkFormat] = useState<CorpusBulkImportRequest['format']>('text')
  const [bulkContent, setBulkContent] = useState('')
  const [bulkCategory, setBulkCategory] = useState('')
  const [bulkBusy, setBulkBusy] = useState(false)
  const [bulkResult, setBulkResult] = useState<CorpusImportResult | null>(null)

  // Injection Preview Drawer
  const [previewOpen, setPreviewOpen] = useState(false)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewData, setPreviewData] = useState<CorpusInjectionPreview | null>(null)
  const [copiedBlock, setCopiedBlock] = useState<'asr' | 'ai' | null>(null)

  // Export Menu & Delete Confirm
  const [exportMenuOpen, setExportMenuOpen] = useState(false)
  const exportMenuRef = useRef<HTMLDivElement | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<CorpusEntry | null>(null)
  const [deleting, setDeleting] = useState(false)

  const defaultCategories = locale === 'zh-CN' ? DEFAULT_CATEGORIES_ZH : DEFAULT_CATEGORIES_EN

  const loadEntries = useCallback(async () => {
    if (!window.meetingRelay?.corpus) {
      setLoading(false)
      return
    }
    try {
      const list = await window.meetingRelay.corpus.list()
      setEntries(list)
    } catch (err) {
      toast.error(getErrorMessage(err))
    } finally {
      setLoading(false)
    }
  }, [toast])

  useEffect(() => {
    void loadEntries()
  }, [loadEntries])

  useEffect(() => {
    const onMouseDown = (e: MouseEvent) => {
      if (exportMenuRef.current && !exportMenuRef.current.contains(e.target as Node)) {
        setExportMenuOpen(false)
      }
    }
    window.addEventListener('mousedown', onMouseDown)
    return () => window.removeEventListener('mousedown', onMouseDown)
  }, [])

  // Escape closes modals/drawers
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (modalOpen && !savingEntry) setModalOpen(false)
      else if (bulkOpen && !bulkBusy) setBulkOpen(false)
      else if (previewOpen) setPreviewOpen(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [modalOpen, savingEntry, bulkOpen, bulkBusy, previewOpen])

  const allCategories = useMemo(() => {
    const set = new Set<string>(defaultCategories)
    for (const entry of entries) {
      if (entry.category && entry.category.trim()) {
        set.add(entry.category.trim())
      }
    }
    return Array.from(set)
  }, [entries, defaultCategories])

  const filteredEntries = useMemo(() => {
    const q = search.trim().toLowerCase()
    return entries.filter((entry) => {
      if (activeCategory !== '__all__' && entry.category !== activeCategory) {
        return false
      }
      if (!q) return true
      return (
        entry.term.toLowerCase().includes(q) ||
        entry.description.toLowerCase().includes(q) ||
        entry.category.toLowerCase().includes(q) ||
        entry.aliases.some((a) => a.toLowerCase().includes(q))
      )
    })
  }, [entries, search, activeCategory])

  const enabledCount = useMemo(
    () => entries.filter((e) => e.enabled).length,
    [entries]
  )

  const openAddModal = () => {
    setEditingEntry(null)
    setFormTerm('')
    setFormAliases('')
    setFormCategory(activeCategory !== '__all__' ? activeCategory : defaultCategories[0])
    setFormDescription('')
    setFormEnabled(true)
    setModalOpen(true)
  }

  const openEditModal = (entry: CorpusEntry) => {
    setEditingEntry(entry)
    setFormTerm(entry.term)
    setFormAliases(entry.aliases.join(', '))
    setFormCategory(entry.category || defaultCategories[0])
    setFormDescription(entry.description || '')
    setFormEnabled(entry.enabled)
    setModalOpen(true)
  }

  const handleSaveEntry = async (e: React.FormEvent) => {
    e.preventDefault()
    const term = formTerm.trim()
    if (!term) return

    const aliases = formAliases
      .split(/[,，、;\n]+/)
      .map((s) => s.trim())
      .filter(Boolean)

    const payload: CorpusEntryInput = {
      term,
      aliases,
      description: formDescription.trim(),
      category: formCategory.trim() || defaultCategories[0],
      enabled: formEnabled
    }

    setSavingEntry(true)
    try {
      if (editingEntry) {
        const updated = await window.meetingRelay.corpus.update(editingEntry.id, payload)
        setEntries((prev) => prev.map((it) => (it.id === updated.id ? updated : it)))
      } else {
        const created = await window.meetingRelay.corpus.create(payload)
        setEntries((prev) => [created, ...prev])
      }
      setModalOpen(false)
      toast.success(t(locale, 'action.saved'))
    } catch (err) {
      toast.error(getErrorMessage(err))
    } finally {
      setSavingEntry(false)
    }
  }

  const handleToggleEnabled = async (entry: CorpusEntry) => {
    const nextEnabled = !entry.enabled
    // Optimistic update
    setEntries((prev) =>
      prev.map((it) => (it.id === entry.id ? { ...it, enabled: nextEnabled } : it))
    )
    try {
      const updated = await window.meetingRelay.corpus.update(entry.id, { enabled: nextEnabled })
      setEntries((prev) => prev.map((it) => (it.id === updated.id ? updated : it)))
    } catch (err) {
      // Rollback
      setEntries((prev) =>
        prev.map((it) => (it.id === entry.id ? { ...it, enabled: entry.enabled } : it))
      )
      toast.error(getErrorMessage(err))
    }
  }

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return
    setDeleting(true)
    try {
      await window.meetingRelay.corpus.delete(deleteTarget.id)
      setEntries((prev) => prev.filter((it) => it.id !== deleteTarget.id))
      toast.success(locale === 'zh-CN' ? '词条已删除' : 'Entry deleted')
    } catch (err) {
      toast.error(getErrorMessage(err))
    } finally {
      setDeleting(false)
      setDeleteTarget(null)
    }
  }

  const handleOpenBulk = () => {
    setBulkFormat('text')
    setBulkContent('')
    setBulkCategory(defaultCategories[0])
    setBulkResult(null)
    setBulkOpen(true)
  }

  const handleBulkSubmit = async () => {
    if (!bulkContent.trim() || bulkBusy) return
    setBulkBusy(true)
    try {
      const res = await window.meetingRelay.corpus.bulkImport({
        format: bulkFormat,
        content: bulkContent,
        defaultCategory: bulkCategory.trim() || defaultCategories[0]
      })
      setBulkResult(res)
      toast.success(
        ui(locale, 'corpus.bulkResult', {
          added: res.added,
          updated: res.updated,
          skipped: res.skipped
        })
      )
      await loadEntries()
      if (res.errors.length === 0) {
        setBulkOpen(false)
      }
    } catch (err) {
      toast.error(getErrorMessage(err))
    } finally {
      setBulkBusy(false)
    }
  }

  const handleExport = async (format: 'json' | 'csv') => {
    setExportMenuOpen(false)
    try {
      const res = await window.meetingRelay.corpus.export(format)
      if (res.canceled) return
      if (res.ok && res.filePath) {
        toast.success(
          locale === 'zh-CN'
            ? `已导出至 ${res.filePath}`
            : `Exported to ${res.filePath}`
        )
      } else if (res.error) {
        toast.error(res.error)
      }
    } catch (err) {
      toast.error(getErrorMessage(err))
    }
  }

  const handleOpenPreview = async () => {
    setPreviewOpen(true)
    setPreviewLoading(true)
    try {
      const data = await window.meetingRelay.corpus.previewInjection()
      setPreviewData(data)
    } catch (err) {
      toast.error(getErrorMessage(err))
    } finally {
      setPreviewLoading(false)
    }
  }

  const copyPreviewText = async (block: 'asr' | 'ai', text: string) => {
    if (!text) return
    try {
      await navigator.clipboard.writeText(text)
      setCopiedBlock(block)
      toast.success(t(locale, 'action.copied'))
      window.setTimeout(() => setCopiedBlock(null), 1600)
    } catch {
      toast.error(locale === 'zh-CN' ? '复制失败' : 'Failed to copy')
    }
  }

  const bulkPlaceholder =
    bulkFormat === 'text'
      ? locale === 'zh-CN'
        ? 'OceanBase | 欧神贝斯, Ocean Base | 蚂蚁集团自研分布式数据库\n飞书多维表格 | 飞书多维表 | 项目进度与客户数据协同表\nSaaS | 萨斯 | 企业级订阅软件服务'
        : 'OceanBase | Ocean Base | Distributed relational database\nKubernetes | K8s, Cubernetis | Container orchestration platform'
      : bulkFormat === 'csv'
        ? 'term,aliases,description,category\nOceanBase,"欧神贝斯;Ocean Base",分布式关系数据库,产品术语'
        : '[\n  {\n    "term": "OceanBase",\n    "aliases": ["欧神贝斯", "Ocean Base"],\n    "description": "分布式关系数据库",\n    "category": "产品术语"\n  }\n]'

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-[#F8F9FB] dark:bg-[#0F1117]">
      {/* Page Header */}
      <header className="shrink-0 border-b border-[#ECEEF2] bg-white px-6 py-5 dark:border-[#252A36] dark:bg-[#141720]">
        <div className="mx-auto flex max-w-6xl flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="flex items-center gap-2.5">
              <h1 className="text-[19px] font-semibold tracking-tight text-[#111827] dark:text-[#F3F4F6]">
                {t(locale, 'corpus.title')}
              </h1>
              <span className="rounded-full border border-[#ECEEF2] bg-[#F8F9FB] px-2.5 py-0.5 font-mono text-[11px] font-medium text-[#6B7280] tabular-nums dark:border-[#252A36] dark:bg-[#1C202B] dark:text-[#9CA3AF]">
                {ui(locale, 'corpus.entryCount', {
                  total: entries.length,
                  enabled: enabledCount
                })}
              </span>
            </div>
            <p className="mt-1 text-[13px] text-[#6B7280] dark:text-[#9CA3AF]">
              {t(locale, 'corpus.subtitle')}
            </p>
            <div className="mt-2.5 flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1 rounded-md border border-indigo-200/70 bg-indigo-50/70 px-2 py-0.5 text-[11px] font-medium text-[#4338CA] dark:border-indigo-500/25 dark:bg-indigo-500/12 dark:text-indigo-300">
                <Sparkles className="h-3 w-3" />
                {ui(locale, 'corpus.pillarAsr')}
              </span>
              <span className="inline-flex items-center gap-1 rounded-md border border-emerald-200/70 bg-emerald-50/70 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:border-emerald-500/25 dark:bg-emerald-500/12 dark:text-emerald-300">
                <Wand2 className="h-3 w-3" />
                {ui(locale, 'corpus.pillarFix')}
              </span>
              <span className="inline-flex items-center gap-1 rounded-md border border-sky-200/70 bg-sky-50/70 px-2 py-0.5 text-[11px] font-medium text-sky-700 dark:border-sky-500/25 dark:bg-sky-500/12 dark:text-sky-300">
                <BookOpen className="h-3 w-3" />
                {ui(locale, 'corpus.pillarAi')}
              </span>
            </div>
          </div>

          {/* Primary Actions */}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="btn-preview-injection"
              onClick={() => void handleOpenPreview()}
              className="inline-flex items-center gap-1.5 rounded-xl border border-[#E5E7EB] bg-white px-3 py-2 text-xs font-medium text-[#374151] transition-colors hover:bg-[#F8F9FB] dark:border-[#252A36] dark:bg-[#1C202B] dark:text-slate-200 dark:hover:bg-[#242938]"
            >
              <Eye className="h-3.5 w-3.5 text-indigo-500" />
              <span>{ui(locale, 'corpus.previewBtn')}</span>
            </button>

            <div ref={exportMenuRef} className="relative">
              <button
                type="button"
                onClick={() => setExportMenuOpen((v) => !v)}
                className="inline-flex items-center gap-1.5 rounded-xl border border-[#E5E7EB] bg-white px-3 py-2 text-xs font-medium text-[#374151] transition-colors hover:bg-[#F8F9FB] dark:border-[#252A36] dark:bg-[#1C202B] dark:text-slate-200 dark:hover:bg-[#242938]"
              >
                <Download className="h-3.5 w-3.5" />
                <span>{ui(locale, 'corpus.exportBtn')}</span>
                <ChevronDown className="h-3 w-3 opacity-60" />
              </button>
              {exportMenuOpen && (
                <div className="animate-mr-fade-in absolute right-0 z-30 mt-1.5 w-36 rounded-xl border border-[#E5E7EB] bg-white p-1 shadow-lg dark:border-[#252A36] dark:bg-[#161922]">
                  <button
                    type="button"
                    onClick={() => void handleExport('json')}
                    className="flex w-full items-center rounded-lg px-2.5 py-1.5 text-xs font-medium text-[#374151] hover:bg-[#F8F9FB] dark:text-slate-200 dark:hover:bg-[#1C202B]"
                  >
                    {t(locale, 'corpus.exportJson')}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleExport('csv')}
                    className="flex w-full items-center rounded-lg px-2.5 py-1.5 text-xs font-medium text-[#374151] hover:bg-[#F8F9FB] dark:text-slate-200 dark:hover:bg-[#1C202B]"
                  >
                    {t(locale, 'corpus.exportCsv')}
                  </button>
                </div>
              )}
            </div>

            <button
              type="button"
              data-testid="btn-bulk-import"
              onClick={handleOpenBulk}
              className="inline-flex items-center gap-1.5 rounded-xl border border-[#E5E7EB] bg-white px-3 py-2 text-xs font-medium text-[#374151] transition-colors hover:bg-[#F8F9FB] dark:border-[#252A36] dark:bg-[#1C202B] dark:text-slate-200 dark:hover:bg-[#242938]"
            >
              <Upload className="h-3.5 w-3.5" />
              <span>{t(locale, 'corpus.bulkImport')}</span>
            </button>

            <button
              type="button"
              data-testid="btn-add-corpus"
              onClick={openAddModal}
              className="inline-flex items-center gap-1.5 rounded-xl bg-[#4F46E5] px-3.5 py-2 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-[#4338CA] dark:bg-[#6366F1] dark:hover:bg-[#818CF8]"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{t(locale, 'corpus.addTerm')}</span>
            </button>
          </div>
        </div>
      </header>

      {/* Filters & Content */}
      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
        <div className="mx-auto flex max-w-6xl flex-col gap-4">
          {/* Search + Category Filter Chips */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => setActiveCategory('__all__')}
                className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
                  activeCategory === '__all__'
                    ? 'bg-[#111827] text-white dark:bg-[#F3F4F6] dark:text-[#111827]'
                    : 'border border-[#E5E7EB] bg-white text-[#4B5563] hover:bg-[#F3F4F6] dark:border-[#252A36] dark:bg-[#161922] dark:text-[#9CA3AF] dark:hover:bg-[#1C202B]'
                }`}
              >
                {ui(locale, 'corpus.allCategories')}
              </button>
              {allCategories.map((cat) => {
                const isSelected = activeCategory === cat
                return (
                  <button
                    key={cat}
                    type="button"
                    onClick={() => setActiveCategory(cat)}
                    className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
                      isSelected
                        ? 'bg-[#4F46E5] text-white dark:bg-[#6366F1]'
                        : 'border border-[#E5E7EB] bg-white text-[#4B5563] hover:bg-[#F3F4F6] dark:border-[#252A36] dark:bg-[#161922] dark:text-[#9CA3AF] dark:hover:bg-[#1C202B]'
                    }`}
                  >
                    {cat}
                  </button>
                )
              })}
            </div>

            <div className="relative w-full sm:w-64">
              <Search className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-[#9CA3AF]" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={ui(locale, 'corpus.searchPlaceholder')}
                className="w-full rounded-xl border border-[#E5E7EB] bg-white py-1.5 pr-8 pl-8.5 text-xs text-[#111827] placeholder-[#9CA3AF] focus:border-indigo-400 focus:ring-2 focus:ring-indigo-500/15 focus:outline-none dark:border-[#252A36] dark:bg-[#161922] dark:text-[#F3F4F6]"
              />
              {search && (
                <button
                  type="button"
                  onClick={() => setSearch('')}
                  className="absolute top-1/2 right-2.5 -translate-y-1/2 text-[#9CA3AF] hover:text-[#374151] dark:hover:text-slate-200"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </div>

          {/* Entries Table / Empty State */}
          {loading ? (
            <div className="flex items-center justify-center py-16">
              <Loader2 className="h-5 w-5 animate-spin text-indigo-500" />
            </div>
          ) : entries.length === 0 ? (
            <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-[#D1D5DB] bg-white/80 px-6 py-16 text-center dark:border-[#2A3040] dark:bg-[#161922]/70">
              <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-indigo-50 text-[#4F46E5] dark:bg-indigo-500/15 dark:text-indigo-400">
                <BookOpen className="h-5 w-5" />
              </div>
              <h3 className="text-[15px] font-semibold text-[#111827] dark:text-[#F3F4F6]">
                {t(locale, 'corpus.empty')}
              </h3>
              <p className="mt-1.5 max-w-md text-xs leading-relaxed text-[#6B7280] dark:text-[#9CA3AF]">
                {t(locale, 'corpus.emptyHint')}
              </p>
              <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
                <button
                  type="button"
                  onClick={openAddModal}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[#4F46E5] px-4 py-2 text-xs font-semibold text-white hover:bg-[#4338CA] dark:bg-[#6366F1] dark:hover:bg-[#818CF8]"
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>{t(locale, 'corpus.addTerm')}</span>
                </button>
                <button
                  type="button"
                  onClick={handleOpenBulk}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-[#E5E7EB] bg-white px-4 py-2 text-xs font-medium text-[#374151] hover:bg-[#F8F9FB] dark:border-[#252A36] dark:bg-[#1C202B] dark:text-slate-200"
                >
                  <Upload className="h-3.5 w-3.5" />
                  <span>{t(locale, 'corpus.bulkImport')}</span>
                </button>
              </div>
            </div>
          ) : filteredEntries.length === 0 ? (
            <div className="rounded-2xl border border-[#ECEEF2] bg-white py-12 text-center text-xs text-[#6B7280] dark:border-[#252A36] dark:bg-[#161922] dark:text-[#9CA3AF]">
              {t(locale, 'workspace.noSearchResults')}
            </div>
          ) : (
            <div className="overflow-hidden rounded-2xl border border-[#ECEEF2] bg-white shadow-xs dark:border-[#252A36] dark:bg-[#161922]">
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-[#ECEEF2] bg-[#F8F9FB]/80 text-[11px] font-semibold text-[#6B7280] uppercase dark:border-[#252A36] dark:bg-[#13161E] dark:text-[#9CA3AF]">
                      <th className="w-16 px-4 py-3">{ui(locale, 'corpus.colStatus')}</th>
                      <th className="min-w-[120px] px-4 py-3">{ui(locale, 'corpus.colTerm')}</th>
                      <th className="min-w-[150px] px-4 py-3">{ui(locale, 'corpus.colAliases')}</th>
                      <th className="min-w-[96px] px-4 py-3">{ui(locale, 'corpus.colCategory')}</th>
                      <th className="min-w-[160px] px-4 py-3">{ui(locale, 'corpus.colDesc')}</th>
                      <th className="w-20 px-4 py-3 text-right">{ui(locale, 'corpus.colActions')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#F1F3F5] dark:divide-[#1F2430]">
                    {filteredEntries.map((entry) => (
                      <tr
                        key={entry.id}
                        className={`transition-colors hover:bg-[#F8F9FB]/70 dark:hover:bg-[#1B1F2A]/70 ${
                          entry.enabled ? '' : 'opacity-60'
                        }`}
                      >
                        <td className="px-4 py-3">
                          <button
                            type="button"
                            role="switch"
                            aria-checked={entry.enabled}
                            onClick={() => void handleToggleEnabled(entry)}
                            className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
                              entry.enabled
                                ? 'bg-[#4F46E5] dark:bg-[#6366F1]'
                                : 'bg-slate-200 dark:bg-slate-700'
                            }`}
                          >
                            <span
                              className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow-xs transition-transform ${
                                entry.enabled ? 'translate-x-4.5' : 'translate-x-1'
                              }`}
                            />
                          </button>
                        </td>

                        <td className="px-4 py-3 font-semibold text-[#111827] dark:text-[#F3F4F6]">
                          {entry.term}
                        </td>

                        <td className="px-4 py-3">
                          {entry.aliases.length > 0 ? (
                            <div className="flex flex-wrap gap-1">
                              {entry.aliases.map((alias, idx) => (
                                <span
                                  key={`${alias}-${idx}`}
                                  className="rounded-md border border-[#ECEEF2] bg-[#F8F9FB] px-1.5 py-0.5 text-[11px] text-[#4B5563] dark:border-[#252A36] dark:bg-[#1C202B] dark:text-slate-300"
                                >
                                  {alias}
                                </span>
                              ))}
                            </div>
                          ) : (
                            <span className="text-[#9CA3AF]">—</span>
                          )}
                        </td>

                        <td className="px-4 py-3">
                          <span className="inline-flex rounded-md bg-indigo-50/80 px-2 py-0.5 text-[11px] font-medium text-[#4338CA] dark:bg-indigo-500/12 dark:text-indigo-300">
                            {entry.category || defaultCategories[0]}
                          </span>
                        </td>

                        <td className="max-w-xs px-4 py-3 text-[#6B7280] dark:text-[#9CA3AF]">
                          <p className="line-clamp-2">{entry.description || '—'}</p>
                        </td>

                        <td className="px-4 py-3 text-right">
                          <div className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => openEditModal(entry)}
                              title={t(locale, 'action.edit')}
                              className="rounded-lg p-1.5 text-[#6B7280] transition-colors hover:bg-[#F3F4F6] hover:text-[#111827] dark:text-[#9CA3AF] dark:hover:bg-[#242938] dark:hover:text-slate-100"
                            >
                              <PenLine className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => setDeleteTarget(entry)}
                              title={t(locale, 'action.delete')}
                              className="rounded-lg p-1.5 text-[#6B7280] transition-colors hover:bg-rose-50 hover:text-rose-600 dark:text-[#9CA3AF] dark:hover:bg-rose-500/10 dark:hover:text-rose-400"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Add / Edit Entry Modal */}
      {modalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/35 p-4 backdrop-blur-[2px] dark:bg-black/60"
          onClick={() => {
            if (!savingEntry) setModalOpen(false)
          }}
        >
          <form
            onSubmit={(e) => void handleSaveEntry(e)}
            onClick={(e) => e.stopPropagation()}
            className="animate-mr-fade-in w-full max-w-lg rounded-2xl border border-[#E5E7EB] bg-white p-6 shadow-xl dark:border-[#252A36] dark:bg-[#161922]"
          >
            <div className="mb-4 flex items-center justify-between">
              <h2 className="text-[15.5px] font-semibold text-[#111827] dark:text-[#F3F4F6]">
                {editingEntry ? ui(locale, 'corpus.editEntry') : ui(locale, 'corpus.newEntry')}
              </h2>
              <button
                type="button"
                onClick={() => setModalOpen(false)}
                className="rounded-lg p-1 text-[#9CA3AF] hover:bg-slate-100 hover:text-[#374151] dark:hover:bg-slate-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex flex-col gap-3.5">
              <div>
                <label className="mb-1 block text-xs font-medium text-[#374151] dark:text-slate-300">
                  {t(locale, 'corpus.term')} *
                </label>
                <input
                  type="text"
                  required
                  autoFocus
                  value={formTerm}
                  onChange={(e) => setFormTerm(e.target.value)}
                  placeholder={ui(locale, 'corpus.termPlaceholder')}
                  className="w-full rounded-xl border border-[#E5E7EB] bg-[#F8F9FB] px-3 py-2 text-xs text-[#111827] focus:border-indigo-400 focus:bg-white focus:ring-2 focus:ring-indigo-500/15 focus:outline-none dark:border-[#252A36] dark:bg-[#0F1117] dark:text-[#F3F4F6]"
                />
              </div>

              <div>
                <label className="mb-1 block text-xs font-medium text-[#374151] dark:text-slate-300">
                  {t(locale, 'corpus.aliases')}
                </label>
                <input
                  type="text"
                  value={formAliases}
                  onChange={(e) => setFormAliases(e.target.value)}
                  placeholder={ui(locale, 'corpus.aliasesPlaceholder')}
                  className="w-full rounded-xl border border-[#E5E7EB] bg-[#F8F9FB] px-3 py-2 text-xs text-[#111827] focus:border-indigo-400 focus:bg-white focus:ring-2 focus:ring-indigo-500/15 focus:outline-none dark:border-[#252A36] dark:bg-[#0F1117] dark:text-[#F3F4F6]"
                />
              </div>

              <div>
                <label className="mb-1 block text-xs font-medium text-[#374151] dark:text-slate-300">
                  {t(locale, 'corpus.category')}
                </label>
                <input
                  type="text"
                  list="corpus-category-suggestions"
                  value={formCategory}
                  onChange={(e) => setFormCategory(e.target.value)}
                  placeholder={ui(locale, 'corpus.categoryPlaceholder')}
                  className="w-full rounded-xl border border-[#E5E7EB] bg-[#F8F9FB] px-3 py-2 text-xs text-[#111827] focus:border-indigo-400 focus:bg-white focus:ring-2 focus:ring-indigo-500/15 focus:outline-none dark:border-[#252A36] dark:bg-[#0F1117] dark:text-[#F3F4F6]"
                />
                <datalist id="corpus-category-suggestions">
                  {allCategories.map((c) => (
                    <option key={c} value={c} />
                  ))}
                </datalist>
              </div>

              <div>
                <label className="mb-1 block text-xs font-medium text-[#374151] dark:text-slate-300">
                  {t(locale, 'corpus.description')}
                </label>
                <textarea
                  rows={3}
                  value={formDescription}
                  onChange={(e) => setFormDescription(e.target.value)}
                  placeholder={ui(locale, 'corpus.descPlaceholder')}
                  className="w-full resize-none rounded-xl border border-[#E5E7EB] bg-[#F8F9FB] px-3 py-2 text-xs text-[#111827] focus:border-indigo-400 focus:bg-white focus:ring-2 focus:ring-indigo-500/15 focus:outline-none dark:border-[#252A36] dark:bg-[#0F1117] dark:text-[#F3F4F6]"
                />
              </div>

              <label className="flex items-center gap-2.5 text-xs font-medium text-[#374151] dark:text-slate-300">
                <input
                  type="checkbox"
                  checked={formEnabled}
                  onChange={(e) => setFormEnabled(e.target.checked)}
                  className="h-4 w-4 rounded accent-[#4F46E5]"
                />
                <span>{t(locale, 'corpus.enabled')}</span>
              </label>
            </div>

            <div className="mt-6 flex justify-end gap-2">
              <button
                type="button"
                disabled={savingEntry}
                onClick={() => setModalOpen(false)}
                className="rounded-xl border border-[#E5E7EB] bg-white px-4 py-2 text-xs font-medium text-[#374151] hover:bg-[#F8F9FB] dark:border-[#252A36] dark:bg-[#1C202B] dark:text-slate-200"
              >
                {t(locale, 'action.cancel')}
              </button>
              <button
                type="submit"
                disabled={savingEntry || !formTerm.trim()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[#4F46E5] px-4 py-2 text-xs font-semibold text-white hover:bg-[#4338CA] disabled:opacity-50 dark:bg-[#6366F1] dark:hover:bg-[#818CF8]"
              >
                {savingEntry && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                <span>{t(locale, 'action.save')}</span>
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Bulk Import Modal */}
      {bulkOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/35 p-4 backdrop-blur-[2px] dark:bg-black/60"
          onClick={() => {
            if (!bulkBusy) setBulkOpen(false)
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="animate-mr-fade-in w-full max-w-xl rounded-2xl border border-[#E5E7EB] bg-white p-6 shadow-xl dark:border-[#252A36] dark:bg-[#161922]"
          >
            <div className="mb-4 flex items-center justify-between">
              <h2 className="text-[15.5px] font-semibold text-[#111827] dark:text-[#F3F4F6]">
                {ui(locale, 'corpus.bulkTitle')}
              </h2>
              <button
                type="button"
                onClick={() => setBulkOpen(false)}
                className="rounded-lg p-1 text-[#9CA3AF] hover:bg-slate-100 hover:text-[#374151] dark:hover:bg-slate-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {/* Format selector tabs */}
            <div className="mb-3 flex items-center justify-between gap-3">
              <div className="inline-flex rounded-lg border border-[#ECEEF2] bg-[#F8F9FB] p-0.5 text-xs dark:border-[#252A36] dark:bg-[#0F1117]">
                {(
                  [
                    { id: 'text', label: ui(locale, 'corpus.bulkFormatText') },
                    { id: 'csv', label: ui(locale, 'corpus.bulkFormatCsv') },
                    { id: 'json', label: ui(locale, 'corpus.bulkFormatJson') }
                  ] as const
                ).map((fmt) => (
                  <button
                    key={fmt.id}
                    type="button"
                    onClick={() => setBulkFormat(fmt.id)}
                    className={`rounded-md px-3 py-1 font-medium transition-colors ${
                      bulkFormat === fmt.id
                        ? 'bg-white text-[#4338CA] shadow-2xs dark:bg-[#1C202B] dark:text-indigo-300'
                        : 'text-[#6B7280] hover:text-[#111827] dark:text-[#9CA3AF]'
                    }`}
                  >
                    {fmt.label}
                  </button>
                ))}
              </div>

              <div className="flex items-center gap-2">
                <span className="text-xs text-[#6B7280] dark:text-[#9CA3AF]">
                  {ui(locale, 'corpus.bulkDefaultCategory')}
                </span>
                <input
                  type="text"
                  value={bulkCategory}
                  onChange={(e) => setBulkCategory(e.target.value)}
                  className="w-28 rounded-lg border border-[#E5E7EB] bg-[#F8F9FB] px-2 py-1 text-xs text-[#111827] dark:border-[#252A36] dark:bg-[#0F1117] dark:text-[#F3F4F6]"
                />
              </div>
            </div>

            <p className="mb-2 text-xs text-[#6B7280] dark:text-[#9CA3AF]">
              {bulkFormat === 'text'
                ? ui(locale, 'corpus.bulkTextHelp')
                : bulkFormat === 'csv'
                  ? ui(locale, 'corpus.bulkCsvHelp')
                  : ui(locale, 'corpus.bulkJsonHelp')}
            </p>

            <textarea
              rows={9}
              value={bulkContent}
              onChange={(e) => setBulkContent(e.target.value)}
              placeholder={bulkPlaceholder}
              className="w-full rounded-xl border border-[#E5E7EB] bg-[#F8F9FB] p-3 font-mono text-xs leading-relaxed text-[#111827] placeholder-[#9CA3AF] focus:border-indigo-400 focus:bg-white focus:ring-2 focus:ring-indigo-500/15 focus:outline-none dark:border-[#252A36] dark:bg-[#0F1117] dark:text-[#F3F4F6]"
            />

            {bulkResult && bulkResult.errors.length > 0 && (
              <div className="mt-3 max-h-24 overflow-y-auto rounded-xl border border-amber-200 bg-amber-50 p-2.5 text-xs text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200">
                {bulkResult.errors.map((err, i) => (
                  <div key={i}>• {err}</div>
                ))}
              </div>
            )}

            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                disabled={bulkBusy}
                onClick={() => setBulkOpen(false)}
                className="rounded-xl border border-[#E5E7EB] bg-white px-4 py-2 text-xs font-medium text-[#374151] hover:bg-[#F8F9FB] dark:border-[#252A36] dark:bg-[#1C202B] dark:text-slate-200"
              >
                {t(locale, 'action.cancel')}
              </button>
              <button
                type="button"
                disabled={bulkBusy || !bulkContent.trim()}
                onClick={() => void handleBulkSubmit()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[#4F46E5] px-4 py-2 text-xs font-semibold text-white hover:bg-[#4338CA] disabled:opacity-50 dark:bg-[#6366F1] dark:hover:bg-[#818CF8]"
              >
                {bulkBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                <span>{ui(locale, 'corpus.bulkSubmit')}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Injection Preview Slide-over Drawer */}
      {previewOpen && (
        <div
          className="fixed inset-0 z-50 flex justify-end bg-slate-950/30 backdrop-blur-[2px] dark:bg-black/55"
          onClick={() => setPreviewOpen(false)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="animate-mr-fade-in flex h-full w-full max-w-lg flex-col border-l border-[#E5E7EB] bg-white shadow-2xl dark:border-[#252A36] dark:bg-[#161922]"
          >
            <div className="flex items-center justify-between border-b border-[#ECEEF2] px-5 py-4 dark:border-[#252A36]">
              <div>
                <h2 className="text-[15px] font-semibold text-[#111827] dark:text-[#F3F4F6]">
                  {t(locale, 'corpus.previewTitle')}
                </h2>
                {previewData && (
                  <p className="mt-0.5 text-xs text-[#6B7280] dark:text-[#9CA3AF]">
                    {ui(locale, 'corpus.previewEnabledSummary', {
                      count: previewData.enabledCount
                    })}
                  </p>
                )}
              </div>
              <button
                type="button"
                onClick={() => setPreviewOpen(false)}
                className="rounded-lg p-1.5 text-[#9CA3AF] hover:bg-slate-100 hover:text-[#374151] dark:hover:bg-slate-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto p-5">
              {previewLoading ? (
                <div className="flex items-center justify-center py-12">
                  <Loader2 className="h-5 w-5 animate-spin text-indigo-500" />
                </div>
              ) : !previewData || previewData.enabledCount === 0 ? (
                <div className="rounded-xl border border-dashed border-[#D1D5DB] p-8 text-center text-xs text-[#6B7280] dark:border-[#2A3040] dark:text-[#9CA3AF]">
                  {ui(locale, 'corpus.previewEmpty')}
                </div>
              ) : (
                <div className="flex flex-col gap-5">
                  {/* ASR Prompt Block */}
                  <div>
                    <div className="mb-2 flex items-center justify-between">
                      <span className="text-xs font-semibold text-[#111827] dark:text-[#F3F4F6]">
                        {ui(locale, 'corpus.previewAsrHeading')}
                      </span>
                      <button
                        type="button"
                        onClick={() => void copyPreviewText('asr', previewData.asrPrompt)}
                        className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium text-[#6B7280] hover:bg-[#F3F4F6] hover:text-[#111827] dark:hover:bg-[#1C202B] dark:hover:text-slate-200"
                      >
                        {copiedBlock === 'asr' ? (
                          <Check className="h-3 w-3 text-emerald-500" />
                        ) : (
                          <Copy className="h-3 w-3" />
                        )}
                        <span>{t(locale, 'action.copy')}</span>
                      </button>
                    </div>
                    <pre className="max-h-48 overflow-y-auto rounded-xl border border-[#ECEEF2] bg-[#F8F9FB] p-3.5 font-mono text-xs leading-relaxed whitespace-pre-wrap text-[#374151] dark:border-[#252A36] dark:bg-[#0F1117] dark:text-slate-300">
                      {previewData.asrPrompt || '—'}
                    </pre>
                  </div>

                  {/* AI Glossary Block */}
                  <div>
                    <div className="mb-2 flex items-center justify-between">
                      <span className="text-xs font-semibold text-[#111827] dark:text-[#F3F4F6]">
                        {ui(locale, 'corpus.previewAiHeading')}
                      </span>
                      <button
                        type="button"
                        onClick={() => void copyPreviewText('ai', previewData.aiGlossary)}
                        className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium text-[#6B7280] hover:bg-[#F3F4F6] hover:text-[#111827] dark:hover:bg-[#1C202B] dark:hover:text-slate-200"
                      >
                        {copiedBlock === 'ai' ? (
                          <Check className="h-3 w-3 text-emerald-500" />
                        ) : (
                          <Copy className="h-3 w-3" />
                        )}
                        <span>{t(locale, 'action.copy')}</span>
                      </button>
                    </div>
                    <pre className="max-h-96 overflow-y-auto rounded-xl border border-[#ECEEF2] bg-[#F8F9FB] p-3.5 font-mono text-xs leading-relaxed whitespace-pre-wrap text-[#374151] dark:border-[#252A36] dark:bg-[#0F1117] dark:text-slate-300">
                      {previewData.aiGlossary || '—'}
                    </pre>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Delete Entry Confirmation */}
      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title={ui(locale, 'corpus.deleteConfirmTitle')}
        description={ui(locale, 'corpus.deleteConfirmBody', {
          term: deleteTarget?.term ?? ''
        })}
        confirmLabel={t(locale, 'action.delete')}
        cancelLabel={t(locale, 'action.cancel')}
        danger
        busy={deleting}
        onConfirm={() => void handleConfirmDelete()}
        onCancel={() => setDeleteTarget(null)}
      />
    </div>
  )
}
