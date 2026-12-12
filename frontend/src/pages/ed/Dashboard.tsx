import { Link } from 'react-router-dom'
import { getDashboard } from '../../api/dashboard'
import { FollowUpSummary } from '../../components/FollowUpSummary'
import { GroupedCountsTable, StatusStackedChart, type GroupedCounts } from '../../components/StatusStackedChart'
import { SummaryCards } from '../../components/SummaryCards'
import { Button } from '../../components/ui/Button'
import { Card, CardHeader, PageHeader } from '../../components/ui/Card'
import { ErrorState, Spinner } from '../../components/ui/States'
import { useAsync } from '../../hooks/useAsync'
import { useMyTeam } from '../../hooks/useMyTeam'
import type { DashboardTeamMember } from '../../lib/types'

/** One chart/table row per user of the team, as the dashboard returns them. */
function toRows(members: DashboardTeamMember[]): GroupedCounts[] {
  return members.map((m) => ({
    id: m.id,
    name: `${m.name ?? 'Unnamed user'}${m.role === 'ed' ? ' (ED)' : ''}${m.isActive ? '' : ' (inactive)'}`,
    total: m.total,
    counts: m.byStatus,
  }))
}

/**
 * The ED's team at a glance (GET /api/dashboard, scope "team": every count covers only the team's
 * contacts). The backend has no activity feed, so there is no "recent activity" list.
 */
export default function EdDashboard() {
  const team = useMyTeam()
  const dash = useAsync((signal) => getDashboard({}, signal), [])
  const members = dash.data?.team ? toRows(dash.data.team.members) : null

  return (
    <>
      <PageHeader
        title={team.data?.name ?? 'Team dashboard'}
        subtitle="How your team's HR outreach is going."
        actions={
          <Link to="/ed/contacts">
            <Button variant="secondary">Manage team contacts</Button>
          </Link>
        }
      />

      {dash.error ? (
        <Card>
          <ErrorState message={dash.error} onRetry={dash.reload} />
        </Card>
      ) : (
        <>
          <SummaryCards counts={dash.data?.contacts.byStatus} total={dash.data?.contacts.total} loading={dash.loading} />

          <div className="mt-6 grid gap-6 xl:grid-cols-3">
            <Card className="xl:col-span-2">
              <CardHeader title="Contacts by member" subtitle="Each bar is one person in your team, split by status." />
              <div className="p-4">{members ? <StatusStackedChart data={members} /> : <Spinner />}</div>
            </Card>

            <FollowUpSummary counts={dash.data?.contacts.followUps} />
          </div>

          <Card className="mt-6">
            <CardHeader title="Members" subtitle={members ? `${members.length} people in your team` : undefined} />
            {members ? <GroupedCountsTable data={members} nameLabel="Member" /> : <Spinner />}
          </Card>
        </>
      )}
    </>
  )
}
