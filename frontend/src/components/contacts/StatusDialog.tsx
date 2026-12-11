import { useEffect, useState } from 'react'
import { updateStatus } from '../../api/contacts'
import { STATUSES, type Status } from '../../lib/constants'
import { todayISO } from '../../lib/format'
import type { ContactRow } from '../../lib/types'
import { Button } from '../ui/Button'
import { Field, Input, Select, Textarea } from '../ui/Field'
import { Modal } from '../ui/Modal'
import { useToast } from '../ui/Toast'
import { StatusBadge } from './StatusBadge'

interface Props {
  contact: ContactRow | null // null = closed
  onClose: () => void
  onSaved: (c: ContactRow) => void
}

/** Change a contact's status, with an optional note (and a follow-up date for "Call postponed"). */
export function StatusDialog({ contact, onClose, onSaved }: Props) {
  const [status, setStatus] = useState<Status>('Not contacted')
  const [note, setNote] = useState('')
  const [followUp, setFollowUp] = useState('')
  const [saving, setSaving] = useState(false)
  const toast = useToast()

  useEffect(() => {
    if (contact) {
      setStatus(contact.status)
      setNote('')
      setFollowUp(contact.follow_up_date ?? '')
    }
  }, [contact])

  async function save() {
    if (!contact) return
    setSaving(true)
    try {
      const updated = await updateStatus(contact.id, status, note, status === 'Call postponed' ? followUp || null : null)
      toast.success(`Status changed to "${status}"`)
      onSaved(updated)
      onClose()
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      open={!!contact}
      onClose={onClose}
      title="Update status"
      description={contact ? `${contact.hr_name} · ${contact.company}` : undefined}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={save} loading={saving} disabled={status === contact?.status && !note.trim()}>
            Save
          </Button>
        </>
      }
    >
      {contact && (
        <div className="space-y-4">
          <p className="flex items-center gap-2 text-sm text-slate-500">
            Current: <StatusBadge status={contact.status} />
          </p>
          <Field label="New status" htmlFor="status">
            <Select id="status" value={status} onChange={(e) => setStatus(e.target.value as Status)}>
              {STATUSES.map((s) => (
                <option key={s}>{s}</option>
              ))}
            </Select>
          </Field>
          {status === 'Call postponed' && (
            <Field label="Follow up on" htmlFor="follow_up" hint="You'll see this on your dashboard on that day.">
              <Input id="follow_up" type="date" min={todayISO()} value={followUp} onChange={(e) => setFollowUp(e.target.value)} />
            </Field>
          )}
          <Field label="Note (optional)" htmlFor="note">
            <Textarea id="note" placeholder="e.g. Asked to call back after 4pm" value={note} onChange={(e) => setNote(e.target.value)} />
          </Field>
        </div>
      )}
    </Modal>
  )
}
