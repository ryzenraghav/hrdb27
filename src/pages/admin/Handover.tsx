import { useState } from 'react'
import { ArrowRight } from 'lucide-react'
import { getStatusCounts, handoverAll } from '../../api/contacts'
import { listUsers } from '../../api/teams'
import { Button } from '../../components/ui/Button'
import { Card, PageHeader } from '../../components/ui/Card'
import { ConfirmDialog } from '../../components/ui/ConfirmDialog'
import { Field, Select } from '../../components/ui/Field'
import { useToast } from '../../components/ui/Toast'
import { useAsync } from '../../hooks/useAsync'

/** Move ALL contacts from someone leaving to someone else (any team). */
export default function Handover() {
  const toast = useToast()
  const users = useAsync(() => listUsers(), [])
  const [fromId, setFromId] = useState('')
  const [toId, setToId] = useState('')
  const [confirm, setConfirm] = useState(false)
  const [busy, setBusy] = useState(false)
  const preview = useAsync(() => (fromId ? getStatusCounts({ owner_id: fromId }) : Promise.resolve(null)), [fromId])

  const people = (users.data ?? []).filter((u) => u.role !== 'admin')
  const from = people.find((u) => u.id === fromId)
  const to = people.find((u) => u.id === toId)
  const count = preview.data?.total ?? 0

  async function run() {
    setBusy(true)
    try {
      const n = await handoverAll(fromId, toId)
      toast.success(`${n} contacts moved to ${to?.name}`)
      setConfirm(false)
      setFromId('')
      setToId('')
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const label = (u: (typeof people)[number]) => `${u.name}${u.team_name ? ` · ${u.team_name}` : ''}${u.is_active ? '' : ' (inactive)'}`

  return (
    <>
      <PageHeader title="Handover" subtitle="When someone leaves, move all their contacts to another member, in any team. History is kept." />

      <Card className="max-w-3xl p-6">
        <div className="grid items-end gap-4 sm:grid-cols-[1fr_auto_1fr]">
          <Field label="From (leaving)" htmlFor="from">
            <Select id="from" value={fromId} onChange={(e) => setFromId(e.target.value)}>
              <option value="">Choose…</option>
              {people.map((u) => (
                <option key={u.id} value={u.id}>
                  {label(u)}
                </option>
              ))}
            </Select>
          </Field>
          <ArrowRight className="mx-auto mb-2.5 hidden size-5 text-slate-400 sm:block" />
          <Field label="To" htmlFor="to">
            <Select id="to" value={toId} onChange={(e) => setToId(e.target.value)}>
              <option value="">Choose…</option>
              {people
                .filter((u) => u.id !== fromId && u.is_active)
                .map((u) => (
                  <option key={u.id} value={u.id}>
                    {label(u)}
                  </option>
                ))}
            </Select>
          </Field>
        </div>

        {from && (
          <div className="mt-6 rounded-xl bg-slate-50 p-4 text-sm text-slate-700">
            {preview.loading ? (
              'Counting…'
            ) : (
              <>
                <span className="font-semibold text-slate-900">{count}</span> contact{count === 1 ? '' : 's'} owned by {from.name} will move
                {to ? (
                  <>
                    {' '}
                    to <span className="font-semibold text-slate-900">{to.name}</span>
                    {to.team_id !== from.team_id && <span className="text-amber-700"> (a different team)</span>}.
                  </>
                ) : (
                  '.'
                )}
              </>
            )}
          </div>
        )}

        <div className="mt-6 flex justify-end">
          <Button onClick={() => setConfirm(true)} disabled={!fromId || !toId || count === 0}>
            Review handover
          </Button>
        </div>
      </Card>

      <ConfirmDialog
        open={confirm}
        title="Confirm handover"
        message={`Move all ${count} contacts from ${from?.name} to ${to?.name}? Each move is recorded in the contact's history.`}
        confirmLabel="Move contacts"
        loading={busy}
        onConfirm={run}
        onCancel={() => setConfirm(false)}
      />
    </>
  )
}
