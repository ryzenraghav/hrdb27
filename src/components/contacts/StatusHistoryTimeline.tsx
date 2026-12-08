import { ArrowRightLeft } from 'lucide-react'
import { formatDateTime } from '../../lib/format'
import type { HistoryEvent } from '../../lib/types'
import { EmptyState } from '../ui/States'
import { StatusBadge } from './StatusBadge'

/** Newest-first list of every status change and reassignment. */
export function StatusHistoryTimeline({ events }: { events: HistoryEvent[] }) {
  if (events.length === 0) return <EmptyState title="No changes yet" message="Status changes will appear here." />

  return (
    <ol className="relative space-y-6 border-l border-slate-200 pl-6">
      {events.map((e) => {
        const isTransfer = e.old_status === null && e.note?.startsWith('Reassigned')
        return (
          <li key={e.id} className="relative">
            <span
              className={`absolute top-1 -left-[31px] grid size-4 place-items-center rounded-full ring-4 ring-white ${isTransfer ? 'bg-amber-400' : 'bg-brand-500'}`}
            />
            <div className="flex flex-wrap items-center gap-2 text-sm">
              {isTransfer ? (
                <span className="inline-flex items-center gap-1.5 font-medium text-slate-900">
                  <ArrowRightLeft className="size-4 text-amber-500" /> {e.note}
                </span>
              ) : (
                <>
                  {e.old_status && (
                    <>
                      <StatusBadge status={e.old_status} />
                      <span className="text-slate-400">→</span>
                    </>
                  )}
                  <StatusBadge status={e.new_status} />
                </>
              )}
            </div>
            {!isTransfer && e.note && <p className="mt-2 rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-700">{e.note}</p>}
            <p className="mt-1.5 text-xs text-slate-500">
              {e.changed_by_name} · {formatDateTime(e.changed_at)}
            </p>
          </li>
        )
      })}
    </ol>
  )
}
