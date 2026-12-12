import { ArrowRightLeft } from 'lucide-react'
import { formatDateTime } from '../../lib/format'
import type { StatusHistoryEntry } from '../../lib/types'
import { EmptyState } from '../ui/States'
import { StatusBadge } from './StatusBadge'

/**
 * Newest-first list of every status change and reassignment (GET /api/contacts/:id/history,
 * which the backend returns oldest first). The note is written by the database ("Status changed",
 * "Reassigned from <id> to <id>"), so it is not shown as is: raw user ids mean nothing to people.
 */
export function StatusHistoryTimeline({ events }: { events: StatusHistoryEntry[] }) {
  if (events.length === 0) return <EmptyState title="No changes yet" message="Status changes and reassignments will appear here." />

  const newestFirst = [...events].reverse()

  return (
    <ol className="relative space-y-6 border-l border-slate-200 pl-6">
      {newestFirst.map((e) => {
        const reassigned = e.note?.includes('Reassigned') ?? false
        const statusChanged = e.oldStatus !== null && e.oldStatus !== e.newStatus
        return (
          <li key={e.id} className="relative">
            <span
              className={`absolute top-1 -left-[31px] grid size-4 place-items-center rounded-full ring-4 ring-white ${reassigned && !statusChanged ? 'bg-amber-400' : 'bg-brand-500'}`}
            />
            <div className="flex flex-wrap items-center gap-2 text-sm">
              {(statusChanged || !reassigned) && (
                <>
                  {e.oldStatus && e.oldStatus !== e.newStatus && (
                    <>
                      <StatusBadge status={e.oldStatus} />
                      <span className="text-slate-400">→</span>
                    </>
                  )}
                  <StatusBadge status={e.newStatus} />
                </>
              )}
              {reassigned && (
                <span className="inline-flex items-center gap-1.5 font-medium text-slate-900">
                  <ArrowRightLeft className="size-4 text-amber-500" /> Reassigned to a new owner
                </span>
              )}
            </div>
            <p className="mt-1.5 text-xs text-slate-500">
              {e.changedBy.label} · {formatDateTime(e.changedAt)}
            </p>
          </li>
        )
      })}
    </ol>
  )
}
