import { ManageContacts } from '../../components/contacts/ManageContacts'
import { PageHeader } from '../../components/ui/Card'

export default function AllContacts() {
  return (
    <>
      <PageHeader title="All contacts" subtitle="Every contact in HRDB. Filter by team or member; open a contact to reassign it." />
      <ManageContacts scope="all" />
    </>
  )
}
