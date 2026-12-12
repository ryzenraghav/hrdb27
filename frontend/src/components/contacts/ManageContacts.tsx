import { useMemo, useState } from 'react'
import { Plus } from 'lucide-react'
import { listTeams } from '../../api/teams'
import { listAllUsers } from '../../api/users'
import { useCurrentUser } from '../../context/AuthContext'
import { useAsync } from '../../hooks/useAsync'
import { displayName } from '../../lib/format'
import { assignableOwners } from '../../lib/permissions'
import type { Contact } from '../../lib/types'
import { Button } from '../ui/Button'
import { Select } from '../ui/Field'
import { ContactFormModal } from './ContactFormModal'
import { ContactTable } from './ContactTable'
import { StatusDialog } from './StatusDialog'

/**
 * Contacts table with member/team filters, for EDs (scope="team") and admins (scope="all").
 * What each sees is decided by the backend (RLS): an ED their team's contacts, an admin all.
 * The backend has no bulk reassign, delete or export: reassign one contact from its page.
 */
export function ManageContacts({ scope }: { scope: 'team' | 'all' }) {
  const me = useCurrentUser()
  // Everyone the user can see (an ED: their team; an admin: everyone), inactive users included,
  // because they may still own contacts.
  const people = useAsync((signal) => listAllUsers({}, signal), [])
  const teams = useAsync((signal) => (scope === 'all' ? listTeams(signal).then((r) => r.items) : Promise.resolve([])), [scope])

  const [teamId, setTeamId] = useState('')
  const [ownerId, setOwnerId] = useState('')
  const [reloadKey, setReloadKey] = useState(0)
  const [adding, setAdding] = useState(false)
  const [statusFor, setStatusFor] = useState<Contact | null>(null)

  const refresh = () => setReloadKey((k) => k + 1)
  const memberOptions = useMemo(
    () => (people.data ?? []).filter((u) => u.role !== 'admin' && (!teamId || u.teamId === teamId)),
    [people.data, teamId],
  )
  const owners = useMemo(() => assignableOwners(me, people.data ?? []), [me, people.data])

  const toolbar = (
    <>
      {scope === 'all' && (
        <Select aria-label="Filter by team" value={teamId} onChange={(e) => (setTeamId(e.target.value), setOwnerId(''))} className="w-auto min-w-36">
          <option value="">All teams</option>
          {teams.data?.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name} (ED: {t.ed.label})
            </option>
          ))}
        </Select>
      )}
      <Select aria-label="Filter by member" value={ownerId} onChange={(e) => setOwnerId(e.target.value)} className="w-auto min-w-36">
        <option value="">All members</option>
        {memberOptions.map((u) => (
          <option key={u.id} value={u.id}>
            {displayName(u)}
            {u.role === 'ed' ? ' (ED)' : ''}
            {u.isActive ? '' : ' (inactive)'}
          </option>
        ))}
      </Select>
    </>
  )

  return (
    <>
      <div className="mb-4 flex flex-wrap justify-end gap-2">
        <Button icon={<Plus className="size-4" />} onClick={() => setAdding(true)}>
          Add contact
        </Button>
      </div>

      <ContactTable
        ownerId={ownerId || undefined}
        teamId={teamId || undefined}
        showOwner
        toolbar={toolbar}
        onStatusClick={setStatusFor}
        reloadKey={reloadKey}
      />

      <ContactFormModal open={adding} onClose={() => setAdding(false)} onSaved={refresh} owners={owners} defaultOwnerId={ownerId || undefined} />
      <StatusDialog contact={statusFor} onClose={() => setStatusFor(null)} onSaved={refresh} />
    </>
  )
}
