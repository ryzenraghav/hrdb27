import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { CheckCircle2, X, XCircle } from 'lucide-react'
import { toastDuration } from '../../lib/toastDuration'

// "Context" lets any component show a toast without passing props through every level.
type Toast = { id: number; kind: 'success' | 'error'; message: string }
const ToastContext = createContext<(kind: Toast['kind'], message: string) => void>(() => {})

type PopoverElement = HTMLDivElement & { showPopover?: () => void; hidePopover?: () => void }

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([])
  const host = useRef<PopoverElement>(null)

  const dismiss = useCallback((id: number) => setToasts((t) => t.filter((x) => x.id !== id)), [])

  const show = useCallback(
    (kind: Toast['kind'], message: string) => {
      const id = Date.now() + Math.random()
      setToasts((t) => [...t, { id, kind, message }])
      setTimeout(() => dismiss(id), toastDuration(kind, message))
    },
    [dismiss],
  )

  // BV-04: dialogs use showModal(), which puts them in the browser's top layer, above any z-index.
  // The toast list is a manual popover so it can join the top layer too; it is re-shown whenever
  // the list changes, so the newest toast is always above the dialog that is open at that moment.
  // Browsers without the Popover API ignore the attribute and keep the fixed-position list.
  useLayoutEffect(() => {
    const el = host.current
    if (!el || typeof el.showPopover !== 'function' || typeof el.hidePopover !== 'function') return
    if (el.matches(':popover-open')) el.hidePopover()
    if (toasts.length > 0) el.showPopover()
  }, [toasts])

  return (
    <ToastContext.Provider value={show}>
      {children}
      <div
        ref={host}
        popover="manual"
        className="pointer-events-none fixed inset-x-0 top-auto bottom-20 m-0 flex h-auto w-full flex-col items-center gap-2 overflow-visible border-0 bg-transparent p-0 px-4 lg:bottom-6"
        aria-live="polite"
      >
        {toasts.map((t) => (
          <div
            key={t.id}
            role={t.kind === 'error' ? 'alert' : 'status'}
            className="pointer-events-auto flex max-w-xl items-start gap-2 rounded-xl bg-slate-900 px-4 py-3 text-sm text-white shadow-lg"
          >
            {t.kind === 'success' ? (
              <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-emerald-400" />
            ) : (
              <XCircle className="mt-0.5 size-4 shrink-0 text-red-400" />
            )}
            <span className="min-w-0 flex-1">{t.message}</span>
            <button onClick={() => dismiss(t.id)} className="-mr-1 shrink-0 rounded p-0.5 text-slate-400 hover:text-white" aria-label="Dismiss">
              <X className="size-4" />
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  )
}

export function useToast() {
  const show = useContext(ToastContext)
  return { success: (m: string) => show('success', m), error: (m: string) => show('error', m) }
}
