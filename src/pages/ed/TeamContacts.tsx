import { ManageContacts } from '../../components/contacts/ManageContacts'
import { PageHeader } from '../../components/ui/Card'
import { useProfile } from '../../context/AuthContext'

export default function TeamContacts() {
  const profile = useProfile()
  return (
    <>
      <PageHeader title="Team contacts" subtitle={`Every contact owned by ${profile.team_name ?? 'your team'}. Select rows to reassign or delete.`} />
      <ManageContacts scope="team" />
    </>
  )
}
