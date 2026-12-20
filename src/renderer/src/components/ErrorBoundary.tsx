import { Component, type ErrorInfo, type ReactNode } from 'react'
import { AlertTriangle, RefreshCw } from 'lucide-react'

interface Props {
  children: ReactNode
}

interface State {
  hasError: boolean
  message: string
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false, message: '' }

  static getDerivedStateFromError(error: Error): State {
    return {
      hasError: true,
      message: error?.message || 'Unexpected rendering error'
    }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[MeetingRelay UI ErrorBoundary]', error, info)
  }

  render(): ReactNode {
    if (this.state.hasError) {
      return (
        <div className="flex h-screen w-screen items-center justify-center bg-[#F8F9FB] p-6 text-[#111827] dark:bg-[#0F1117] dark:text-[#F3F4F6]">
          <div className="w-full max-w-md rounded-2xl border border-[#E5E7EB] bg-white p-7 text-center shadow-sm dark:border-[#252A36] dark:bg-[#161922]">
            <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-xl bg-rose-50 text-rose-600 dark:bg-rose-500/15 dark:text-rose-400">
              <AlertTriangle className="h-6 w-6" />
            </div>
            <h2 className="text-base font-semibold">界面出现意外异常</h2>
            <p className="mt-1.5 text-xs text-slate-500 dark:text-slate-400">
              Your local recordings and database are safe. Click below to reload the view.
            </p>
            <div className="mt-4 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-left font-mono text-xs text-slate-600 dark:border-[#252A36] dark:bg-[#0F1117] dark:text-slate-400">
              {this.state.message}
            </div>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="mt-5 inline-flex items-center gap-2 rounded-lg bg-[#4F46E5] px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-[#4338CA]"
            >
              <RefreshCw className="h-4 w-4" />
              重新加载 / Reload
            </button>
          </div>
        </div>
      )
    }

    return this.props.children
  }
}
