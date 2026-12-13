import { useMemo, useState } from 'react'
import { ArrowRightLeft, Download, Plus } from 'lucide-react'
import { exportContacts } from '../../api/contacts'
import { listTeams } from '../../api/teams'
import { listAllUsers } from '../../api/users'
import { useCurrentUser } from '../../context/AuthContext'
import { useAsync } from '../../hooks/useAsync'
import { displayName } from '../../lib/format'
import { downloadCsv } from '../../lib/csv'
import { assignableOwners, can } from '../../lib/permissions'
import type { Contact } from '../../lib/types'
import { Button } from '../ui/Button'
import { Select } from '../ui/Field'
import { useToast } from '../ui/Toast'
import { ContactFormModal } from './ContactFormModal'
import { ContactTable } from './ContactTable'
import { StatusDialog } from './StatusDialog'
import { TransferDialog } from './TransferDialog'

/**
 * Contacts table with member/team filters, for EDs (scope="team") and admins (scope="all").
 * What each sees is decided by the backend (RLS): an ED their team's contacts, an admin all.
 * Stage 4: select contacts (across pages) and transfer them to one owner; export to CSV (an ED:
 * their team; an admin: all contacts, or the team chosen in the filter). Delete from a contact's page.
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
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set())
  const [transferring, setTransferring] = useState(false)
  const [exporting, setExporting] = useState(false)
  const toast = useToast()
  const canTransfer = can(me.role, 'contact.transfer')
  const canExport = can(me.role, 'contact.export')

  const toggle = (ids: string[], on: boolean) =>
    setSelected((s) => {
      const next = new Set(s)
      for (const cid of ids) if (on) next.add(cid)
      else next.delete(cid)
      return next
    })

  async function handleExport() {
    setExporting(true)
    try {
      const file = await exportContacts(scope === 'all' && !teamId ? { scope: 'all' } : { scope: 'team', teamId: teamId || undefined })
      downloadCsv(file)
      toast.success(`Exported ${file.rowCount} contact${file.rowCount === 1 ? '' : 's'}`)
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setExporting(false)
    }
  }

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
      <div className="mb-4 flex flex-wrap items-center justify-end gap-2">
        {canTransfer && selected.size > 0 && (
          <>
            <span className="text-sm text-slate-500">{selected.size} selected</span>
            <Button variant="ghost" size="sm" onClick={() => setSelected(new Set())}>
              Clear
            </Button>
            <Button variant="secondary" icon={<ArrowRightLeft className="size-4" />} onClick={() => setTransferring(true)}>
              Transfer selected
            </Button>
          </>
        )}
        {canExport && (
          <Button variant="secondary" icon={<Download className="size-4" />} onClick={handleExport} loading={exporting}>
            {scope === 'all' && !teamId ? 'Export all (CSV)' : 'Export team (CSV)'}
          </Button>
        )}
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
        selected={canTransfer ? selected : undefined}
        onToggleSelect={canTransfer ? toggle : undefined}
      />

      <ContactFormModal open={adding} onClose={() => setAdding(false)} onSaved={refresh} owners={owners} defaultOwnerId={ownerId || undefined} />
      <StatusDialog contact={statusFor} onClose={() => setStatusFor(null)} onSaved={refresh} />
      <TransferDialog
        source={transferring ? { kind: 'selected', contactIds: [...selected] } : null}
        owners={owners}
        onClose={() => setTransferring(false)}
        onDone={(r) => {
          toast.success(`Moved ${r.count} contact${r.count === 1 ? '' : 's'}`)
          setTransferring(false)
          setSelected(new Set())
          refresh()
        }}
      />
    </>
  )
}
