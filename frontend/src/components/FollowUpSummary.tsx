import type { FollowUpCounts } from '../lib/types'
import { Card, CardHeader } from './ui/Card'
import { Skeleton } from './ui/States'

const ROWS: { key: keyof FollowUpCounts; label: string; tone: string }[] = [
  { key: 'overdue', label: 'Overdue', tone: 'text-red-600' },
  { key: 'dueToday', label: 'Due today', tone: 'text-amber-600' },
  { key: 'next7Days', label: 'Next 7 days', tone: 'text-slate-900' },
  { key: 'unscheduled', label: 'No date set', tone: 'text-slate-500' },
]

/** Follow-up dates across the contacts the user can see (from GET /api/dashboard). */
export function FollowUpSummary({ counts, className = '' }: { counts?: FollowUpCounts; className?: string }) {
  return (
    <Card className={className}>
      <CardHeader title="Follow-ups" subtitle="By follow-up date, any status." />
      <dl className="divide-y divide-slate-100">
        {ROWS.map((r) => (
          <div key={r.key} className="flex items-center justify-between px-5 py-3 text-sm">
            <dt className="text-slate-500">{r.label}</dt>
            <dd className={`font-semibold tabular-nums ${r.tone}`}>{counts ? counts[r.key] : <Skeleton className="h-4 w-8" />}</dd>
          </div>
        ))}
      </dl>
    </Card>
  )
}
