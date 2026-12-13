import { useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { ArrowLeft, ArrowRightLeft, Mail, Pencil, Phone, RefreshCw, Trash2 } from 'lucide-react'
import { getContact, getContactHistory, reassignContact } from '../api/contacts'
import { BlacklistBanner, StatusBadge } from '../components/contacts/StatusBadge'
import { ContactFormModal } from '../components/contacts/ContactFormModal'
import { DeleteContactDialog } from '../components/contacts/DeleteContactDialog'
import { StatusDialog } from '../components/contacts/StatusDialog'
import { StatusHistoryTimeline } from '../components/contacts/StatusHistoryTimeline'
import { Button } from '../components/ui/Button'
import { Card, CardHeader } from '../components/ui/Card'
import { Field, Select } from '../components/ui/Field'
import { Modal } from '../components/ui/Modal'
import { ErrorState, Spinner } from '../components/ui/States'
import { useToast } from '../components/ui/Toast'
import { useCurrentUser } from '../context/AuthContext'
import { useAssignableOwners } from '../hooks/useAssignableOwners'
import { useAsync } from '../hooks/useAsync'
import { displayName, formatDate } from '../lib/format'
import { can } from '../lib/permissions'
import { formatIndianPhone, telHref } from '../lib/phone'

/** One contact: details, actions and full status history. URL: /contacts/:id */
export default function ContactDetail() {
  const { id } = useParams() // reads the :id part of the URL
  const me = useCurrentUser()
  const navigate = useNavigate()
  const toast = useToast()
  const { data: c, loading, error, reload } = useAsync((signal) => getContact(id!, signal), [id])
  const history = useAsync((signal) => getContactHistory(id!, signal), [id])
  const canReassign = can(me.role, 'contact.reassign')
  const owners = useAssignableOwners()
  const [editing, setEditing] = useState(false)
  const [changingStatus, setChangingStatus] = useState(false)
  const [reassigning, setReassigning] = useState(false)
  const [destId, setDestId] = useState('')
  const [moving, setMoving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const canDelete = can(me.role, 'contact.delete')

  if (loading && !c) return <Spinner />
  if (error || !c)
    return (
      <Card>
        <ErrorState message={error ?? 'Contact not found'} />
        <div className="pb-8 text-center">
          <Link to="/contacts" className="text-sm font-medium text-brand-700 hover:underline">
            Back to contacts
          </Link>
        </div>
      </Card>
    )

  const reloadAll = () => (reload(), history.reload())
  const destinations = (owners.data ?? []).filter((u) => u.id !== c.ownerId)

  async function handleReassign() {
    setMoving(true)
    try {
      const updated = await reassignContact(c!.id, destId)
      toast.success(`Moved to ${updated.owner?.name ?? 'the new owner'}`)
      setReassigning(false)
      reloadAll()
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setMoving(false)
    }
  }

  const details: [string, string][] = [
    ['Company', c.company],
    ['Phone', formatIndianPhone(c.phone)],
    ['Email', c.email ?? '—'],
    ['Interview mode', c.interviewMode ?? '—'],
    ['HR count', String(c.hrCount)],
    ['Transport', c.transport ?? '—'],
    ['Internship offered', c.internship ? 'Yes' : 'No'],
    ['Address', c.address ?? '—'],
    ['Notes', c.notes ?? '—'],
    ['Owner', c.owner?.name ?? '—'],
    ['Added by', c.creator.label],
    ['Added', formatDate(c.createdAt)],
    ...(c.followUpDate ? ([['Follow up on', formatDate(c.followUpDate)]] as [string, string][]) : []),
  ]

  return (
    <>
      <button onClick={() => navigate(-1)} className="mb-4 inline-flex items-center gap-1.5 text-sm text-slate-500 hover:text-slate-900">
        <ArrowLeft className="size-4" /> Back
      </button>

      <div className="mb-6 flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-2xl font-semibold tracking-tight">{c.hrName}</h1>
            <StatusBadge status={c.status} />
          </div>
          <p className="mt-1 text-slate-500">{c.company}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <a href={telHref(c.phone)}>
            <Button variant="secondary" icon={<Phone className="size-4" />}>
              Call
            </Button>
          </a>
          {c.email && (
            <a href={`mailto:${c.email}`}>
              <Button variant="secondary" icon={<Mail className="size-4" />}>
                Email
              </Button>
            </a>
          )}
          <Button variant="secondary" icon={<Pencil className="size-4" />} onClick={() => setEditing(true)}>
            Edit
          </Button>
          {canReassign && (
            <Button variant="secondary" icon={<ArrowRightLeft className="size-4" />} onClick={() => (setDestId(''), setReassigning(true))}>
              Reassign
            </Button>
          )}
          {canDelete && c.status !== 'Blacklisted' && (
            <Button variant="secondary" icon={<Trash2 className="size-4" />} onClick={() => setDeleting(true)}>
              Delete
            </Button>
          )}
          <Button icon={<RefreshCw className="size-4" />} onClick={() => setChangingStatus(true)}>
            Update status
          </Button>
        </div>
      </div>

      {c.status === 'Blacklisted' && (
        <div className="mb-6">
          <BlacklistBanner />
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-5">
        <Card className="lg:col-span-2">
          <CardHeader title="Details" />
          <dl className="divide-y divide-slate-100">
            {details.map(([label, value]) => (
              <div key={label} className="grid grid-cols-3 gap-4 px-5 py-3 text-sm">
                <dt className="text-slate-500">{label}</dt>
                <dd className="col-span-2 break-words text-slate-900">{value}</dd>
              </div>
            ))}
          </dl>
        </Card>

        <Card className="lg:col-span-3">
          <CardHeader title="History" subtitle="Every status change and reassignment, newest first. History is never deleted." />
          <div className="px-5 py-5">
            {history.error ? (
              <ErrorState message={history.error} onRetry={history.reload} />
            ) : history.loading && !history.data ? (
              <Spinner />
            ) : (
              <StatusHistoryTimeline events={history.data?.items ?? []} />
            )}
          </div>
        </Card>
      </div>

      <ContactFormModal open={editing} onClose={() => setEditing(false)} contact={c} onSaved={reloadAll} />
      <StatusDialog contact={changingStatus ? c : null} onClose={() => setChangingStatus(false)} onSaved={reloadAll} />
      {canDelete && (
        <DeleteContactDialog
          contact={deleting ? c : null}
          onClose={() => setDeleting(false)}
          onStale={reloadAll}
          onDeleted={() => {
            toast.success('Contact deleted')
            setDeleting(false)
            navigate(-1)
          }}
        />
      )}
      {canReassign && (
        <Modal
          open={reassigning}
          onClose={() => setReassigning(false)}
          title="Reassign contact"
          description={me.role === 'ed' ? 'Move it to another active member of your team.' : 'Move it to any active member or ED.'}
          footer={
            <>
              <Button variant="secondary" onClick={() => setReassigning(false)}>
                Cancel
              </Button>
              <Button onClick={handleReassign} loading={moving} disabled={!destId}>
                Reassign
              </Button>
            </>
          }
        >
          <Field label="New owner" htmlFor="dest" hint="The history is kept, and the move is recorded.">
            <Select id="dest" value={destId} onChange={(e) => setDestId(e.target.value)}>
              <option value="">{owners.loading ? 'Loading…' : 'Choose…'}</option>
              {destinations.map((u) => (
                <option key={u.id} value={u.id}>
                  {displayName(u)}
                  {u.role === 'ed' ? ' (ED)' : ''}
                </option>
              ))}
            </Select>
          </Field>
        </Modal>
      )}
    </>
  )
}
