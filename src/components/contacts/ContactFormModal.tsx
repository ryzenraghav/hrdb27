import { useEffect, useState, type FormEvent } from 'react'
import { createContact, updateContact } from '../../api/contacts'
import { ApiError } from '../../api/mockDb'
import { INTERNSHIP_OPTIONS, INTERVIEW_MODES, TRANSPORT_OPTIONS } from '../../lib/constants'
import type { ContactInput, ContactRow, FieldErrors, User } from '../../lib/types'
import { Button } from '../ui/Button'
import { Field, Input, Select, Textarea } from '../ui/Field'
import { Modal } from '../ui/Modal'
import { useToast } from '../ui/Toast'

const EMPTY: ContactInput = {
  hr_name: '',
  phone: '',
  email: '',
  company: '',
  interview_mode: null,
  hr_count: 1,
  transport: null,
  internship: null,
  address: '',
}

interface Props {
  open: boolean
  onClose: () => void
  onSaved: (c: ContactRow) => void
  contact?: ContactRow | null // given = edit mode, empty = add mode
  owners?: User[] // ED/Admin: choose who owns a NEW contact
  defaultOwnerId?: string
}

/** Add / edit contact form in a popup. */
export function ContactFormModal({ open, onClose, onSaved, contact, owners, defaultOwnerId }: Props) {
  const [values, setValues] = useState<ContactInput>(EMPTY)
  const [ownerId, setOwnerId] = useState(defaultOwnerId ?? '')
  const [errors, setErrors] = useState<FieldErrors>({})
  const [saving, setSaving] = useState(false)
  const toast = useToast()
  const editing = !!contact

  // Fill the form whenever it opens.
  useEffect(() => {
    if (!open) return
    setErrors({})
    setOwnerId(defaultOwnerId ?? '')
    setValues(
      contact
        ? {
            hr_name: contact.hr_name,
            phone: contact.phone,
            email: contact.email ?? '',
            company: contact.company,
            interview_mode: contact.interview_mode,
            hr_count: contact.hr_count,
            transport: contact.transport,
            internship: contact.internship,
            address: contact.address ?? '',
          }
        : EMPTY,
    )
  }, [open, contact, defaultOwnerId])

  // One helper to update any field: set('company', 'Zoho')
  function set<K extends keyof ContactInput>(key: K, value: ContactInput[K]) {
    setValues((v) => ({ ...v, [key]: value }))
    setErrors((e) => ({ ...e, [key]: undefined })) // clear that field's error while typing
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault() // stop the browser from reloading the page
    setSaving(true)
    try {
      const saved = editing ? await updateContact(contact.id, values) : await createContact(values, ownerId || undefined)
      toast.success(editing ? 'Contact updated' : 'Contact added')
      onSaved(saved)
      onClose()
    } catch (err) {
      if (err instanceof ApiError && err.fieldErrors) setErrors(err.fieldErrors as FieldErrors)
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
        <Field label="HR name" htmlFor="hr_name" required error={errors.hr_name}>
          <Input id="hr_name" value={values.hr_name} onChange={(e) => set('hr_name', e.target.value)} invalid={!!errors.hr_name} autoFocus />
        </Field>
        <Field label="Company" htmlFor="company" required error={errors.company}>
          <Input id="company" value={values.company} onChange={(e) => set('company', e.target.value)} invalid={!!errors.company} />
        </Field>
        <Field label="Phone" htmlFor="phone" required error={errors.phone} hint="10 digits. Spaces, dashes and +91 are fine.">
          <Input id="phone" type="tel" inputMode="tel" value={values.phone} onChange={(e) => set('phone', e.target.value)} invalid={!!errors.phone} />
        </Field>
        <Field label="Email" htmlFor="email" error={errors.email}>
          <Input id="email" type="email" value={values.email ?? ''} onChange={(e) => set('email', e.target.value)} invalid={!!errors.email} />
        </Field>
        <Field label="Interview mode" htmlFor="interview_mode">
          <Select id="interview_mode" value={values.interview_mode ?? ''} onChange={(e) => set('interview_mode', (e.target.value || null) as ContactInput['interview_mode'])}>
            <option value="">Not decided</option>
            {INTERVIEW_MODES.map((o) => (
              <option key={o}>{o}</option>
            ))}
          </Select>
        </Field>
        <Field label="HR count" htmlFor="hr_count" error={errors.hr_count}>
          <Input id="hr_count" type="number" min={1} value={values.hr_count} onChange={(e) => set('hr_count', parseInt(e.target.value, 10) || 0)} invalid={!!errors.hr_count} />
        </Field>
        <Field label="Transport" htmlFor="transport">
          <Select id="transport" value={values.transport ?? ''} onChange={(e) => set('transport', (e.target.value || null) as ContactInput['transport'])}>
            <option value="">Not decided</option>
            {TRANSPORT_OPTIONS.map((o) => (
              <option key={o}>{o}</option>
            ))}
          </Select>
        </Field>
        <Field label="Internship" htmlFor="internship">
          <Select id="internship" value={values.internship ?? ''} onChange={(e) => set('internship', (e.target.value || null) as ContactInput['internship'])}>
            <option value="">Not decided</option>
            {INTERNSHIP_OPTIONS.map((o) => (
              <option key={o}>{o}</option>
            ))}
          </Select>
        </Field>
        {!editing && owners && owners.length > 0 && (
          <Field label="Assign to" htmlFor="owner">
            <Select id="owner" value={ownerId} onChange={(e) => setOwnerId(e.target.value)}>
              {owners.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.name}
                </option>
              ))}
            </Select>
          </Field>
        )}
        <div className="sm:col-span-2">
          <Field label="Address" htmlFor="address">
            <Textarea id="address" value={values.address ?? ''} onChange={(e) => set('address', e.target.value)} />
          </Field>
        </div>
      </form>
    </Modal>
  )
}
