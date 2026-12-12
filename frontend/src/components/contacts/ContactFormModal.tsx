import { useEffect, useState, type FormEvent } from 'react'
import { createContact, updateContact } from '../../api/contacts'
import { isApiError } from '../../api/http'
import { useCurrentUser } from '../../context/AuthContext'
import { INTERVIEW_MODES, TRANSPORTS, type InterviewMode, type Transport } from '../../lib/constants'
import { displayName } from '../../lib/format'
import { editableContactFields } from '../../lib/permissions'
import type { Contact, ContactCreateInput, ContactField, ContactPatch, User } from '../../lib/types'
import { Button } from '../ui/Button'
import { Field, Input, Select, Textarea } from '../ui/Field'
import { Modal } from '../ui/Modal'
import { useToast } from '../ui/Toast'

/** What the form edits, as typed (empty strings for empty text boxes). */
interface FormValues {
  hrName: string
  company: string
  phone: string
  email: string
  interviewMode: InterviewMode | ''
  hrCount: number
  transport: Transport | ''
  internship: boolean
  address: string
}

const EMPTY: FormValues = {
  hrName: '',
  company: '',
  phone: '',
  email: '',
  interviewMode: '',
  hrCount: 1,
  transport: '',
  internship: false,
  address: '',
}

function fromContact(c: Contact): FormValues {
  return {
    hrName: c.hrName,
    company: c.company,
    phone: c.phone,
    email: c.email ?? '',
    interviewMode: c.interviewMode ?? '',
    hrCount: c.hrCount,
    transport: c.transport ?? '',
    internship: c.internship,
    address: c.address ?? '',
  }
}

/** The values in the backend's shape: trimmed, with empty optional text sent as null. */
function toBody(v: FormValues) {
  return {
    hrName: v.hrName.trim(),
    company: v.company.trim(),
    phone: v.phone.trim(),
    email: v.email.trim() || null,
    interviewMode: v.interviewMode || null,
    hrCount: v.hrCount,
    transport: v.transport || null,
    internship: v.internship,
    address: v.address.trim() || null,
  } satisfies ContactCreateInput
}

/** Only the fields this role may change that actually changed (the backend rejects other fields). */
function changedFields(before: Contact, values: FormValues, editable: readonly ContactField[]): ContactPatch {
  const after = toBody(values)
  const patch: Record<string, unknown> = {}
  for (const key of Object.keys(after) as (keyof typeof after)[]) {
    if (editable.includes(key) && after[key] !== before[key]) patch[key] = after[key]
  }
  return patch as ContactPatch
}

interface Props {
  open: boolean
  onClose: () => void
  onSaved: (c: Contact) => void
  contact?: Contact | null // given = edit mode, empty = add mode
  /** ED/Admin: who may own a NEW contact (the backend requires an owner from them). */
  owners?: User[]
  defaultOwnerId?: string
}

/** Add / edit contact form in a popup (POST /api/contacts, PATCH /api/contacts/:id). */
export function ContactFormModal({ open, onClose, onSaved, contact, owners, defaultOwnerId }: Props) {
  const me = useCurrentUser()
  const [values, setValues] = useState<FormValues>(EMPTY)
  // The owner the user picked in this session of the form; null = use the page's suggestion.
  const [ownerPick, setOwnerPick] = useState<string | null>(null)
  const [errors, setErrors] = useState<Record<string, string | undefined>>({})
  const [saving, setSaving] = useState(false)
  const toast = useToast()
  const editing = !!contact
  const editable = editableContactFields(me.role)
  const needsOwner = me.role !== 'member'
  // Fields this role cannot change on an existing contact are shown but locked.
  const locked = (key: ContactField) => editing && !editable.includes(key)

  // Fill the form whenever it opens.
  useEffect(() => {
    if (!open) return
    setErrors({})
    setValues(contact ? fromContact(contact) : EMPTY)
    setOwnerPick(null)
  }, [open, contact])

  // Until the user picks, preselect the page's suggested owner when it is one they may pick (the list may load late).
  const suggestedOwner = defaultOwnerId && owners?.some((u) => u.id === defaultOwnerId) ? defaultOwnerId : ''
  const ownerId = ownerPick ?? suggestedOwner

  // One helper to update any field: set('company', 'Zoho')
  function set<K extends keyof FormValues>(key: K, value: FormValues[K]) {
    setValues((v) => ({ ...v, [key]: value }))
    setErrors((e) => ({ ...e, [key]: undefined })) // clear that field's error while typing
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault() // stop the browser from reloading the page
    if (!editing && needsOwner && !ownerId) {
      setErrors({ ownerId: 'Choose who owns this contact.' })
      return
    }
    let saved: Contact
    setSaving(true)
    try {
      if (editing) {
        const patch = changedFields(contact, values, editable)
        if (Object.keys(patch).length === 0) {
          onClose()
          return
        }
        saved = await updateContact(contact.id, patch)
      } else {
        saved = await createContact({ ...toBody(values), ...(needsOwner ? { ownerId } : {}) })
      }
      toast.success(editing ? 'Contact updated' : 'Contact added')
      onSaved(saved)
      onClose()
    } catch (err) {
      if (isApiError(err) && err.fieldErrors) setErrors(err.fieldErrors)
      else toast.error((err as Error).message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      title={editing ? 'Edit contact' : 'Add contact'}
      description={editing ? undefined : 'New contacts start as "Not contacted".'}
      footer={
        <>
          <Button variant="secondary" type="button" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" form="contact-form" loading={saving}>
            {editing ? 'Save changes' : 'Add contact'}
          </Button>
        </>
      }
    >
      <form id="contact-form" onSubmit={handleSubmit} className="grid gap-4 sm:grid-cols-2" noValidate>
        <Field label="HR name" htmlFor="hrName" required error={errors.hrName} hint={locked('hrName') ? 'Only your ED or an admin can change this.' : undefined}>
          <Input id="hrName" value={values.hrName} onChange={(e) => set('hrName', e.target.value)} invalid={!!errors.hrName} disabled={locked('hrName')} maxLength={150} autoFocus={!editing} />
        </Field>
        <Field label="Company" htmlFor="company" required error={errors.company} hint={locked('company') ? 'Only your ED or an admin can change this.' : undefined}>
          <Input id="company" value={values.company} onChange={(e) => set('company', e.target.value)} invalid={!!errors.company} disabled={locked('company')} maxLength={200} />
        </Field>
        <Field label="Phone" htmlFor="phone" required error={errors.phone} hint={locked('phone') ? 'Only your ED or an admin can change this.' : 'Digits, spaces, +, -, ( ) and dots.'}>
          <Input id="phone" type="tel" inputMode="tel" value={values.phone} onChange={(e) => set('phone', e.target.value)} invalid={!!errors.phone} disabled={locked('phone')} maxLength={30} />
        </Field>
        <Field label="Email" htmlFor="email" error={errors.email} hint={locked('email') ? 'Only your ED or an admin can change this.' : undefined}>
          <Input id="email" type="email" value={values.email} onChange={(e) => set('email', e.target.value)} invalid={!!errors.email} disabled={locked('email')} />
        </Field>
        <Field label="Interview mode" htmlFor="interviewMode" error={errors.interviewMode}>
          <Select id="interviewMode" value={values.interviewMode} onChange={(e) => set('interviewMode', e.target.value as FormValues['interviewMode'])}>
            <option value="">Not decided</option>
            {INTERVIEW_MODES.map((o) => (
              <option key={o}>{o}</option>
            ))}
          </Select>
        </Field>
        <Field label="HR count" htmlFor="hrCount" error={errors.hrCount}>
          <Input id="hrCount" type="number" min={1} max={10000} value={values.hrCount} onChange={(e) => set('hrCount', parseInt(e.target.value, 10) || 0)} invalid={!!errors.hrCount} />
        </Field>
        <Field label="Transport" htmlFor="transport" error={errors.transport}>
          <Select id="transport" value={values.transport} onChange={(e) => set('transport', e.target.value as FormValues['transport'])}>
            <option value="">Not decided</option>
            {TRANSPORTS.map((o) => (
              <option key={o}>{o}</option>
            ))}
          </Select>
        </Field>
        <Field label="Internship offered" htmlFor="internship">
          <Select id="internship" value={values.internship ? 'yes' : 'no'} onChange={(e) => set('internship', e.target.value === 'yes')}>
            <option value="no">No</option>
            <option value="yes">Yes</option>
          </Select>
        </Field>
        {!editing && needsOwner && (
          <Field label="Assign to" htmlFor="ownerId" required error={errors.ownerId} hint={me.role === 'ed' ? 'An active member of your team.' : 'An active member or ED.'}>
            <Select id="ownerId" value={ownerId} onChange={(e) => (setOwnerPick(e.target.value), setErrors((x) => ({ ...x, ownerId: undefined })))} invalid={!!errors.ownerId}>
              <option value="">Choose…</option>
              {(owners ?? []).map((u) => (
                <option key={u.id} value={u.id}>
                  {displayName(u)}
                  {u.role === 'ed' ? ' (ED)' : ''}
                </option>
              ))}
            </Select>
          </Field>
        )}
        <div className="sm:col-span-2">
          <Field label="Address" htmlFor="address" error={errors.address}>
            <Textarea id="address" value={values.address} onChange={(e) => set('address', e.target.value)} />
          </Field>
        </div>
      </form>
    </Modal>
  )
}
