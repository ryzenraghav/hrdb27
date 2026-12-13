import { useEffect, useState } from 'react'
import { getContact, isVersionConflict, newestContact, updateContact } from '../../api/contacts'
import { useCurrentUser } from '../../context/AuthContext'
import { STATUSES, type Status } from '../../lib/constants'
import { todayISO } from '../../lib/format'
import { statusChoices } from '../../lib/permissions'
import type { Contact, MemberContactPatch } from '../../lib/types'
import { Button } from '../ui/Button'
import { Field, Input, Select, Textarea } from '../ui/Field'
import { Modal } from '../ui/Modal'
import { useToast } from '../ui/Toast'
import { StatusBadge } from './StatusBadge'

interface Props {
  contact: Contact | null // null = closed
  onClose: () => void
  onSaved: (c: Contact) => void
}

/**
 * Change a contact's status, its follow-up date (for "Call postponed") and its notes, in one
 * PATCH /api/contacts/:id. Every role may change these fields. The database records the status
 * change in the history by itself.
 */
export function StatusDialog({ contact: given, onClose, onSaved }: Props) {
  // After a 409 the dialog shows (and edits) the reloaded contact, even if the page still holds the old one.
  const [reloaded, setReloaded] = useState<Contact | null>(null)
  const contact = newestContact(given, reloaded)
  const [status, setStatus] = useState<Status>('Not contacted')
  const [notes, setNotes] = useState('')
  const [followUp, setFollowUp] = useState('')
  const [saving, setSaving] = useState(false)
  const toast = useToast()
  const me = useCurrentUser()
  // Q-3: only an admin sets or clears Blacklisted; the backend refuses it for everyone else.
  const choices = contact ? statusChoices(me.role, contact.status, STATUSES) : [...STATUSES]
  const statusLocked = choices.length === 1

  useEffect(() => {
    if (contact) {
      setStatus(contact.status)
      setNotes(contact.notes ?? '')
      setFollowUp(contact.followUpDate ?? '')
    }
  }, [contact])

  /** Only what changed. Moving to a status other than "Call postponed" clears the follow-up date. */
  function patch(c: Contact): MemberContactPatch {
    const p: MemberContactPatch = {}
    if (status !== c.status) p.status = status
    if (status !== c.status || status === 'Call postponed') {
      const date = status === 'Call postponed' ? followUp || null : null
      if (date !== c.followUpDate) p.followUpDate = date
    }
    const n = notes.trim() || null
    if (n !== c.notes) p.notes = n
    return p
  }

  const changes = contact ? patch(contact) : {}
  const unchanged = Object.keys(changes).length === 0

  async function save() {
    if (!contact || unchanged) return
    setSaving(true)
    try {
      const updated = await updateContact(contact.id, contact.version, changes)
      toast.success(changes.status ? `Status changed to "${changes.status}"` : 'Contact updated')
      onSaved(updated)
      onClose()
    } catch (e) {
      if (isVersionConflict(e)) {
        // D-3: someone saved this contact after it was opened. Show the latest version here (the
        // form refills from it) and let the user decide again; nothing of theirs was saved.
        try {
          const latest = await getContact(contact.id)
          setReloaded(latest)
          onSaved(latest)
          toast.error('Someone else changed this contact. The latest version is shown now; make your change again.')
        } catch (reload) {
          toast.error((reload as Error).message)
        }
      } else {
        toast.error((e as Error).message)
      }
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      open={!!contact}
      onClose={onClose}
      title="Update status"
      description={contact ? `${contact.hrName} · ${contact.company}` : undefined}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={save} loading={saving} disabled={unchanged}>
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
          <Field label="New status" htmlFor="status" hint={statusLocked ? 'Only an admin can change a Blacklisted contact\'s status.' : undefined}>
            <Select id="status" value={status} disabled={statusLocked} onChange={(e) => setStatus(e.target.value as Status)}>
              {choices.map((s) => (
                <option key={s}>{s}</option>
              ))}
            </Select>
          </Field>
          {status === 'Call postponed' && (
            <Field label="Follow up on" htmlFor="followUpDate" hint="You'll see this on your dashboard on that day.">
              <Input id="followUpDate" type="date" min={todayISO()} value={followUp} onChange={(e) => setFollowUp(e.target.value)} />
            </Field>
          )}
          <Field label="Notes" htmlFor="notes" hint="Kept on the contact and replaces the earlier notes. The status change itself is recorded in the history.">
            <Textarea id="notes" placeholder="e.g. Asked to call back after 4pm" value={notes} onChange={(e) => setNotes(e.target.value)} />
          </Field>
        </div>
      )}
    </Modal>
  )
}
