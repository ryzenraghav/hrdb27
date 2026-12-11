import { useMemo, useState } from 'react'
import { ArrowRightLeft, Download, Plus, Trash2, X } from 'lucide-react'
import { deleteContacts, exportContacts, reassignContacts } from '../../api/contacts'
import { listAssignableUsers, listTeams } from '../../api/teams'
import { useAuth } from '../../context/AuthContext'
import { useAsync } from '../../hooks/useAsync'
import { exportContactsCsv } from '../../lib/csv'
import { todayISO } from '../../lib/format'
import type { ContactRow } from '../../lib/types'
import { Button } from '../ui/Button'
import { ConfirmDialog } from '../ui/ConfirmDialog'
import { Field, Select } from '../ui/Field'
import { Modal } from '../ui/Modal'
import { useToast } from '../ui/Toast'
import { ContactFormModal } from './ContactFormModal'
import { ContactTable } from './ContactTable'
import { StatusDialog } from './StatusDialog'

/**
 * Contacts table with member/team filters and bulk actions (reassign, delete, export).
 * scope="team": ED sees own team. scope="all": Admin sees everything and can move across teams.
 */
export function ManageContacts({ scope }: { scope: 'team' | 'all' }) {
  const { profile } = useAuth()
  const toast = useToast()
  const users = useAsync(() => listAssignableUsers(), [])
  const teams = useAsync(() => (scope === 'all' ? listTeams() : Promise.resolve([])), [scope])

  const [teamId, setTeamId] = useState('')
  const [ownerId, setOwnerId] = useState('')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [reloadKey, setReloadKey] = useState(0)
  const [adding, setAdding] = useState(false)
  const [statusFor, setStatusFor] = useState<ContactRow | null>(null)
  const [reassigning, setReassigning] = useState(false)
  const [destId, setDestId] = useState('')
  const [deleting, setDeleting] = useState(false)
  const [busy, setBusy] = useState(false)

  const refresh = () => setReloadKey((k) => k + 1)
  const memberOptions = useMemo(() => (users.data ?? []).filter((u) => !teamId || u.team_id === teamId), [users.data, teamId])

  async function doReassign() {
    setBusy(true)
    try {
      const n = await reassignContacts([...selected], destId)
      toast.success(`${n} contact${n === 1 ? '' : 's'} moved to ${users.data?.find((u) => u.id === destId)?.name}`)
      setSelected(new Set())
      setReassigning(false)
      refresh()
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  async function doDelete() {
    setBusy(true)
    try {
      const n = await deleteContacts([...selected])
      toast.success(`${n} contact${n === 1 ? '' : 's'} deleted`)
      setSelected(new Set())
      setDeleting(false)
      refresh()
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  async function doExport() {
    try {
      const rows = await exportContacts(teamId || undefined)
      const teamName = teams.data?.find((t) => t.id === teamId)?.name
      exportContactsCsv(rows, `hrdb-${(teamName ?? (scope === 'all' ? 'all' : 'team')).toLowerCase().replace(/\s+/g, '-')}-${todayISO()}.csv`)
      toast.success(`Exported ${rows.length} contacts`)
    } catch (e) {
      toast.error((e as Error).message)
    }
  }

  const toolbar = (
    <>
      {scope === 'all' && (
        <Select aria-label="Filter by team" value={teamId} onChange={(e) => (setTeamId(e.target.value), setOwnerId(''))} className="w-auto min-w-36">
          <option value="">All teams</option>
          {teams.data?.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name}
              {t.ed_name ? ` (ED: ${t.ed_name})` : ''}
            </option>
          ))}
        </Select>
      )}
      <Select aria-label="Filter by member" value={ownerId} onChange={(e) => setOwnerId(e.target.value)} className="w-auto min-w-36">
        <option value="">All members</option>
        {memberOptions.map((u) => (
          <option key={u.id} value={u.id}>
            {u.name}
            {u.role === 'ed' ? ' (ED)' : ''}
          </option>
        ))}
      </Select>
    </>
  )

  return (
    <>
      <div className="mb-4 flex flex-wrap justify-end gap-2">
        <Button variant="secondary" icon={<Download className="size-4" />} onClick={doExport}>
          Export CSV
        </Button>
        <Button icon={<Plus className="size-4" />} onClick={() => setAdding(true)}>
          Add contact
        </Button>
      </div>

      {/* Bulk action bar appears when rows are selected */}
      {selected.size > 0 && (
        <div className="sticky top-16 z-20 mb-4 flex flex-wrap items-center gap-2 rounded-xl bg-slate-900 px-4 py-3 text-sm text-white shadow-lg lg:top-4">
          <span className="font-medium">{selected.size} selected</span>
          <div className="ml-auto flex gap-2">
            <Button size="sm" variant="secondary" icon={<ArrowRightLeft className="size-4" />} onClick={() => (setDestId(''), setReassigning(true))}>
              Reassign
            </Button>
            <Button size="sm" variant="danger" icon={<Trash2 className="size-4" />} onClick={() => setDeleting(true)}>
              Delete
            </Button>
            <button onClick={() => setSelected(new Set())} className="rounded-lg p-1.5 text-slate-300 hover:bg-white/10 hover:text-white" aria-label="Clear selection">
              <X className="size-4" />
            </button>
          </div>
        </div>
      )}

      <ContactTable
        ownerId={ownerId || undefined}
        teamId={teamId || undefined}
        showOwner
        showTeam={scope === 'all'}
        toolbar={toolbar}
        selected={selected}
        onSelectedChange={setSelected}
        onStatusClick={setStatusFor}
        reloadKey={reloadKey}
      />

      <ContactFormModal open={adding} onClose={() => setAdding(false)} onSaved={refresh} owners={users.data ?? []} defaultOwnerId={ownerId || profile?.id} />
      <StatusDialog contact={statusFor} onClose={() => setStatusFor(null)} onSaved={refresh} />

      <Modal
        open={reassigning}
        onClose={() => setReassigning(false)}
        title={`Reassign ${selected.size} contact${selected.size === 1 ? '' : 's'}`}
        description={scope === 'team' ? 'Move them to another member of your team.' : 'Move them to any member, in any team.'}
        footer={
          <>
            <Button variant="secondary" onClick={() => setReassigning(false)}>
              Cancel
            </Button>
            <Button onClick={doReassign} loading={busy} disabled={!destId}>
              Reassign
            </Button>
          </>
        }
      >
        <Field label="New owner" htmlFor="dest" hint="Their history is kept, and the move is recorded.">
          <Select id="dest" value={destId} onChange={(e) => setDestId(e.target.value)}>
            <option value="">Choose a member…</option>
            {(users.data ?? []).map((u) => (
              <option key={u.id} value={u.id}>
                {u.name}
                {scope === 'all' ? ` · ${teams.data?.find((t) => t.id === u.team_id)?.name ?? ''}` : ''}
              </option>
            ))}
          </Select>
        </Field>
      </Modal>

      <ConfirmDialog
        open={deleting}
        danger
        title={`Delete ${selected.size} contact${selected.size === 1 ? '' : 's'}?`}
        message="They will be removed from HRDB. This can't be undone."
        confirmLabel="Delete"
        loading={busy}
        onConfirm={doDelete}
        onCancel={() => setDeleting(false)}
      />
    </>
  )
}
