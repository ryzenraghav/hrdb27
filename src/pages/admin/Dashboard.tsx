import { Card } from '../../components/ui/Card'
import { PageHeader } from '../../components/ui/Card'
import { EmptyState } from '../../components/ui/States'

export default function AdminDashboard() {
  return (
    <>
      <PageHeader title="Overview" />
      <Card>
        <EmptyState title="Coming next" message="This page will be built in the next step." />
      </Card>
    </>
  )
}
