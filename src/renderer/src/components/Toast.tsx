import { createContext, useCallback, useContext, useState, type ReactNode } from 'react'
import { AlertCircle, AlertTriangle, CheckCircle2, Info, X } from 'lucide-react'

export type ToastKind = 'success' | 'error' | 'info' | 'warning'

export interface ToastItem {
  id: string
  kind: ToastKind
  message: string
  detail?: string
}

interface ToastContextValue {
  pushToast: (kind: ToastKind, message: string, detail?: string, durationMs?: number) => void
  success: (message: string, detail?: string) => void
  error: (message: string, detail?: string) => void
  info: (message: string, detail?: string) => void
  warning: (message: string, detail?: string) => void
}

const ToastContext = createContext<ToastContextValue | null>(null)

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([])

  const dismiss = useCallback((id: string) => {
    setToasts((prev) => prev.filter((item) => item.id !== id))
  }, [])

  const pushToast = useCallback(
    (kind: ToastKind, message: string, detail?: string, durationMs = 3600) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
      setToasts((prev) => [...prev.slice(-3), { id, kind, message, detail }])
      window.setTimeout(() => {
        dismiss(id)
      }, kind === 'error' ? Math.max(durationMs, 5200) : durationMs)
    },
    [dismiss]
  )

  const success = useCallback(
    (message: string, detail?: string) => pushToast('success', message, detail),
    [pushToast]
  )
  const error = useCallback(
    (message: string, detail?: string) => pushToast('error', message, detail),
    [pushToast]
  )
  const info = useCallback(
    (message: string, detail?: string) => pushToast('info', message, detail),
    [pushToast]
  )
  const warning = useCallback(
    (message: string, detail?: string) => pushToast('warning', message, detail),
    [pushToast]
  )

  return (
    <ToastContext.Provider value={{ pushToast, success, error, info, warning }}>
      {children}
      <div
        aria-live="polite"
        className="pointer-events-none fixed right-5 bottom-5 z-50 flex max-w-sm flex-col gap-2"
      >
        {toasts.map((item) => (
          <div
            key={item.id}
            role="status"
            className={`animate-mr-toast-in pointer-events-auto flex items-start gap-2.5 rounded-xl border px-3.5 py-2.5 shadow-lg shadow-slate-900/5 backdrop-blur-md transition-all dark:shadow-black/30 ${
              item.kind === 'success'
                ? 'border-emerald-200/80 bg-white/95 text-slate-900 dark:border-emerald-500/30 dark:bg-[#161922]/95 dark:text-slate-100'
                : item.kind === 'error'
                  ? 'border-rose-200/80 bg-white/95 text-slate-900 dark:border-rose-500/30 dark:bg-[#161922]/95 dark:text-slate-100'
                  : item.kind === 'warning'
                    ? 'border-amber-200/80 bg-white/95 text-slate-900 dark:border-amber-500/30 dark:bg-[#161922]/95 dark:text-slate-100'
                    : 'border-[#E5E7EB] bg-white/95 text-slate-900 dark:border-[#252A36] dark:bg-[#161922]/95 dark:text-slate-100'
            }`}
          >
            {item.kind === 'success' && (
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-500" />
            )}
            {item.kind === 'error' && (
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-500" />
            )}
            {item.kind === 'warning' && (
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" />
            )}
            {item.kind === 'info' && (
              <Info className="mt-0.5 h-4 w-4 shrink-0 text-indigo-500" />
            )}
            <div className="min-w-0 flex-1">
              <div className="text-[13px] leading-snug font-medium">{item.message}</div>
              {item.detail && (
                <div className="mt-0.5 line-clamp-2 text-xs text-slate-500 dark:text-slate-400">
                  {item.detail}
                </div>
              )}
            </div>
            <button
              type="button"
              onClick={() => dismiss(item.id)}
              className="rounded-md p-0.5 text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-600 dark:hover:bg-slate-800 dark:hover:text-slate-200"
              aria-label="Dismiss notification"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  )
}

export function useToast(): ToastContextValue {
  const ctx = useContext(ToastContext)
  if (!ctx) {
    throw new Error('useToast must be used within ToastProvider')
  }
  return ctx
}
