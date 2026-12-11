import { Link } from 'react-router-dom'
import { getStatusCounts, recentActivity } from '../../api/contacts'
import { teamMemberCounts } from '../../api/teams'
import { StatusBadge } from '../../components/contacts/StatusBadge'
import { GroupedCountsTable, StatusStackedChart } from '../../components/StatusStackedChart'
import { SummaryCards } from '../../components/SummaryCards'
import { Button } from '../../components/ui/Button'
import { Card, CardHeader, PageHeader } from '../../components/ui/Card'
import { EmptyState, ErrorState, Spinner } from '../../components/ui/States'
import { useProfile } from '../../context/AuthContext'
import { useAsync } from '../../hooks/useAsync'
import { timeAgo } from '../../lib/format'

export default function EdDashboard() {
  const profile = useProfile()
  const totals = useAsync(() => getStatusCounts(), [])
  const members = useAsync(() => teamMemberCounts(), [])
  const activity = useAsync(() => recentActivity(8), [])

  return (
    <>
      <PageHeader
        title={profile.team_name ?? 'Team dashboard'}
        subtitle="How your team's HR outreach is going."
        actions={
          <Link to="/ed/contacts">
            <Button variant="secondary">Manage team contacts</Button>
          </Link>
        }
      />

      <SummaryCards counts={totals.data?.counts} total={totals.data?.total} loading={totals.loading} />

      <div className="mt-6 grid gap-6 xl:grid-cols-3">
        <Card className="xl:col-span-2">
          <CardHeader title="Contacts by member" subtitle="Each bar is one member, split by status." />
          <div className="p-4">
            {members.error ? <ErrorState message={members.error} onRetry={members.reload} /> : members.loading ? <Spinner /> : <StatusStackedChart data={members.data!} />}
          </div>
        </Card>

        <Card>
          <CardHeader title="Team activity" subtitle="Latest status changes" />
          {activity.loading ? (
            <Spinner />
          ) : activity.data!.length === 0 ? (
            <EmptyState title="No activity yet" />
          ) : (
            <ul className="divide-y divide-slate-100">
              {activity.data!.map((a) => (
                <li key={a.id} className="px-5 py-3">
                  <div className="flex items-center justify-between gap-2">
                    <Link to={`/contacts/${a.contact_id}`} className="truncate text-sm font-medium text-slate-900 hover:text-brand-700">
                      {a.hr_name}
                    </Link>
                    <StatusBadge status={a.new_status} />
                  </div>
                  <p className="mt-0.5 text-xs text-slate-500">
                    {a.changed_by_name} · {timeAgo(a.changed_at)}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>

      <Card className="mt-6">
        <CardHeader title="Members" subtitle={members.data ? `${members.data.length} people in your team` : undefined} />
        {members.loading ? <Spinner /> : members.data ? <GroupedCountsTable data={members.data} nameLabel="Member" /> : null}
      </Card>
    </>
  )
}
