import { useState } from 'react'
import { Download } from 'lucide-react'
import { exportContacts, getStatusCounts } from '../../api/contacts'
import { listTeams, teamCounts } from '../../api/teams'
import { GroupedCountsTable, StatusStackedChart } from '../../components/StatusStackedChart'
import { SummaryCards } from '../../components/SummaryCards'
import { Button } from '../../components/ui/Button'
import { Card, CardHeader, PageHeader } from '../../components/ui/Card'
import { Select } from '../../components/ui/Field'
import { ErrorState, Spinner } from '../../components/ui/States'
import { useToast } from '../../components/ui/Toast'
import { useAsync } from '../../hooks/useAsync'
import { exportContactsCsv } from '../../lib/csv'
import { todayISO } from '../../lib/format'

export default function AdminDashboard() {
  const toast = useToast()
  const totals = useAsync(() => getStatusCounts(), [])
  const byTeam = useAsync(() => teamCounts(), [])
  const teams = useAsync(() => listTeams(), [])
  const [exportTeam, setExportTeam] = useState('')
  const [exporting, setExporting] = useState(false)

  async function doExport() {
    setExporting(true)
    try {
      const rows = await exportContacts(exportTeam || undefined)
      const name = teams.data?.find((t) => t.id === exportTeam)?.name ?? 'all'
      exportContactsCsv(rows, `hrdb-${name.toLowerCase().replace(/\s+/g, '-')}-${todayISO()}.csv`)
      toast.success(`Exported ${rows.length} contacts`)
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setExporting(false)
    }
  }

  return (
    <>
      <PageHeader
        title="Overview"
        subtitle="HR outreach across every team."
        actions={
          <>
            <Select aria-label="Export scope" value={exportTeam} onChange={(e) => setExportTeam(e.target.value)} className="w-auto">
              <option value="">All teams</option>
              {teams.data?.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </Select>
            <Button variant="secondary" icon={<Download className="size-4" />} onClick={doExport} loading={exporting}>
              Export CSV
            </Button>
          </>
        }
      />

      <SummaryCards counts={totals.data?.counts} total={totals.data?.total} loading={totals.loading} />

      <Card className="mt-6">
        <CardHeader title="Teams compared" subtitle="Each bar is one team, split by status." />
        <div className="p-4">
          {byTeam.error ? <ErrorState message={byTeam.error} onRetry={byTeam.reload} /> : byTeam.loading ? <Spinner /> : <StatusStackedChart data={byTeam.data!} />}
        </div>
        {byTeam.data && (
          <div className="border-t border-slate-100">
            <GroupedCountsTable data={byTeam.data} nameLabel="Team" />
          </div>
        )}
      </Card>
    </>
  )
}
