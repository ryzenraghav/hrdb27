import { Card } from '../../components/ui/Card'
import { PageHeader } from '../../components/ui/Card'
import { EmptyState } from '../../components/ui/States'

export default function PitchEditor() {
  return (
    <>
      <PageHeader title="Edit HR Pitch" />
      <Card>
        <EmptyState title="Coming next" message="This page will be built in the next step." />
      </Card>
    </>
  )
}
