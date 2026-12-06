import { Card } from '../../components/ui/Card'
import { PageHeader } from '../../components/ui/Card'
import { EmptyState } from '../../components/ui/States'

export default function AllContacts() {
  return (
    <>
      <PageHeader title="All contacts" />
      <Card>
        <EmptyState title="Coming next" message="This page will be built in the next step." />
      </Card>
    </>
  )
}
