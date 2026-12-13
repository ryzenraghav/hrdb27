import { useState } from 'react'
import { Trash2 } from 'lucide-react'
import { deleteContact } from '../../api/contacts'
import { isApiError } from '../../api/http'
import type { Contact } from '../../lib/types'
import { Button } from '../ui/Button'
import { Field, Textarea } from '../ui/Field'
import { Modal } from '../ui/Modal'

/**
 * Stage 4: delete one contact (ED: own team; admin: any). The backend keeps the contact and its
 * history (soft deletion), hides it from everyone and frees its phone and email (Q-5); only an
 * admin can restore it. A reason is required (Q-50), and the version the page read (D-3): if the
 * contact changed meanwhile, nothing is deleted and the page reloads it.
 */
interface Props {
  contact: Contact | null
  onClose: () => void
  onDeleted: () => void
  /** The contact changed since it was read (409 version_conflict): reload it. */
  onStale?: () => void
}

/** Keyed by contact, so the reason and error start empty for each contact. */
export function DeleteContactDialog(props: Props) {
  return <DeleteContactForm key={props.contact?.id ?? ''} {...props} />
}

function DeleteContactForm({ contact, onClose, onDeleted, onStale }: Props) {
  const [reason, setReason] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const trimmed = reason.trim()
  const valid = trimmed.length >= 3 && trimmed.length <= 500

  async function confirm() {
    if (!contact || !valid) return
    setBusy(true)
    setError(null)
    try {
      await deleteContact(contact.id, contact.version, trimmed)
      onDeleted()
    } catch (e) {
      if (isApiError(e) && e.code === 'version_conflict') onStale?.()
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      open={contact !== null}
      onClose={onClose}
      title="Delete contact"
      description={contact ? `${contact.hrName}, ${contact.company}` : undefined}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="danger" icon={<Trash2 className="size-4" />} onClick={confirm} loading={busy} disabled={!valid}>
            Delete
          </Button>
        </>
      }
    >
      <div className="space-y-4 text-sm text-slate-600">
        <p>
          The contact disappears from every list, and its phone number and email can be added again. Its history is kept, and an admin can restore
          it. The deletion and your reason are recorded in the audit log.
        </p>
        {contact?.status === 'Blacklisted' && <p className="font-medium text-red-700">A Blacklisted contact cannot be deleted.</p>}
        <Field label="Reason" htmlFor="delete-reason" required hint="3 to 500 characters, e.g. “Entered by mistake” or “Company closed”." error={error ?? undefined}>
          <Textarea id="delete-reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} />
        </Field>
      </div>
    </Modal>
  )
}
