import { ManageContacts } from '../../components/contacts/ManageContacts'
import { PageHeader } from '../../components/ui/Card'
import { useMyTeam } from '../../hooks/useMyTeam'

export default function TeamContacts() {
  const team = useMyTeam()
  return (
    <>
      <PageHeader title="Team contacts" subtitle={`Every contact owned by ${team.data?.name ?? 'your team'}. Open a contact to reassign it.`} />
      <ManageContacts scope="team" />
    </>
  )
}
