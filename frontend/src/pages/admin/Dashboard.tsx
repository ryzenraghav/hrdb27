import { getDashboard } from '../../api/dashboard'
import { FollowUpSummary } from '../../components/FollowUpSummary'
import { SummaryCards } from '../../components/SummaryCards'
import { Card, CardHeader, PageHeader } from '../../components/ui/Card'
import { EmptyState, ErrorState, Spinner } from '../../components/ui/States'
import { useAsync } from '../../hooks/useAsync'
import { formatDate } from '../../lib/format'

/**
 * Every team at a glance (GET /api/dashboard, scope "all"). The backend gives each team its totals
 * but no per-status breakdown, so teams are compared in a table rather than a status chart.
 * There is no export endpoint, so there is no CSV export here.
 */
export default function AdminDashboard() {
  const dash = useAsync((signal) => getDashboard({}, signal), [])
  const d = dash.data
  const teams = d?.teams ?? []

  return (
    <>
      <PageHeader title="Overview" subtitle="HR outreach across every team." />

      {dash.error ? (
        <Card>
          <ErrorState message={dash.error} onRetry={dash.reload} />
        </Card>
      ) : (
        <>
          <SummaryCards counts={d?.contacts.byStatus} total={d?.contacts.total} loading={dash.loading} />

          <div className="mt-6 grid gap-6 xl:grid-cols-3">
            <Card className="xl:col-span-2">
              <CardHeader
                title="Teams compared"
                subtitle={d ? `Added = new contacts from ${formatDate(d.period.from)} to ${formatDate(d.period.to)}.` : undefined}
              />
              {!d ? (
                <Spinner />
              ) : teams.length === 0 ? (
                <EmptyState title="No teams yet" />
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead className="bg-slate-50 text-left text-xs font-medium tracking-wide text-slate-500 uppercase">
                      <tr>
                        <th className="px-4 py-3">Team</th>
                        <th className="px-4 py-3 text-right">Active members</th>
                        <th className="px-4 py-3 text-right">Contacts</th>
                        <th className="px-4 py-3 text-right">Overdue</th>
                        <th className="px-4 py-3 text-right">Added</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {teams.map((t) => (
                        <tr key={t.id} className="hover:bg-slate-50">
                          <td className="px-4 py-3 font-medium whitespace-nowrap text-slate-900">{t.name}</td>
                          <td className="px-4 py-3 text-right text-slate-600 tabular-nums">{t.activeMembers}</td>
                          <td className="px-4 py-3 text-right font-semibold tabular-nums">{t.total}</td>
                          <td className={`px-4 py-3 text-right tabular-nums ${t.overdue ? 'text-red-600' : 'text-slate-600'}`}>{t.overdue}</td>
                          <td className="px-4 py-3 text-right text-slate-600 tabular-nums">{t.addedInPeriod}</td>
                        </tr>
                      ))}
                      {d.noTeam && d.noTeam.total > 0 && (
                        <tr className="hover:bg-slate-50">
                          <td className="px-4 py-3 whitespace-nowrap text-slate-500 italic">Owned by people without a team</td>
                          <td className="px-4 py-3 text-right text-slate-400">—</td>
                          <td className="px-4 py-3 text-right font-semibold tabular-nums">{d.noTeam.total}</td>
                          <td className="px-4 py-3 text-right text-slate-400">—</td>
                          <td className="px-4 py-3 text-right text-slate-400">—</td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>

            <FollowUpSummary counts={d?.contacts.followUps} />
          </div>
        </>
      )}
    </>
  )
}
