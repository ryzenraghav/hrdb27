import { STATUS_GROUPS } from '../lib/constants'
import type { StatusCounts } from '../lib/types'
import { Card } from './ui/Card'
import { Skeleton } from './ui/States'

/** Total + one card per status group (Not started, In progress, Accepted, ...). */
export function SummaryCards({ counts, total, loading }: { counts?: StatusCounts; total?: number; loading?: boolean }) {
  if (loading || !counts)
    return (
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-7">
        {Array.from({ length: 7 }, (_, i) => (
          <Skeleton key={i} className="h-24 rounded-xl" />
        ))}
      </div>
    )

  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-7">
      <Card className="col-span-2 border-brand-600 bg-brand-600 p-4 text-white sm:col-span-1">
        <p className="text-sm text-brand-100">Total contacts</p>
        <p className="mt-2 text-3xl font-semibold">{total}</p>
      </Card>
      {STATUS_GROUPS.map((g) => {
        const n = g.statuses.reduce((sum, s) => sum + counts[s], 0)
        return (
          <Card key={g.key} className="p-4">
            <div className="flex items-center gap-2">
              <span className="size-2.5 rounded-full" style={{ background: g.color }} />
              <p className="text-sm text-slate-500">{g.label}</p>
            </div>
            <p className="mt-2 text-2xl font-semibold text-slate-900">{n}</p>
            {total ? <p className="text-xs text-slate-400">{Math.round((n / total) * 100)}%</p> : null}
          </Card>
        )
      })}
    </div>
  )
}
