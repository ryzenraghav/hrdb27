import { useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { ArrowLeft, Mail, Pencil, Phone, RefreshCw, Trash2 } from 'lucide-react'
import { deleteContacts, getContact } from '../api/contacts'
import { BlacklistBanner, StatusBadge } from '../components/contacts/StatusBadge'
import { ContactFormModal } from '../components/contacts/ContactFormModal'
import { StatusDialog } from '../components/contacts/StatusDialog'
import { StatusHistoryTimeline } from '../components/contacts/StatusHistoryTimeline'
import { Button } from '../components/ui/Button'
import { Card, CardHeader } from '../components/ui/Card'
import { ConfirmDialog } from '../components/ui/ConfirmDialog'
import { ErrorState, Spinner } from '../components/ui/States'
import { useToast } from '../components/ui/Toast'
import { useProfile } from '../context/AuthContext'
import { useAsync } from '../hooks/useAsync'
import { formatDate } from '../lib/format'

/** One contact: details, actions and full status history. URL: /contacts/:id */
export default function ContactDetail() {
  const { id } = useParams() // reads the :id part of the URL
  const profile = useProfile()
  const navigate = useNavigate()
  const toast = useToast()
  const { data, loading, error, reload } = useAsync(() => getContact(id!), [id])
  const [editing, setEditing] = useState(false)
  const [changingStatus, setChangingStatus] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [deleting, setDeleting] = useState(false)

  if (loading && !data) return <Spinner />
  if (error)
    return (
      <Card>
        <ErrorState message={error} />
        <div className="pb-8 text-center">
          <Link to="/contacts" className="text-sm font-medium text-brand-700 hover:underline">
            Back to contacts
          </Link>
        </div>
      </Card>
    )

  const { contact: c, history } = data!
  const canDelete = profile.role !== 'member'

  async function handleDelete() {
    setDeleting(true)
    try {
      await deleteContacts([c.id])
      toast.success('Contact deleted')
      navigate(-1)
    } catch (e) {
      toast.error((e as Error).message)
      setDeleting(false)
    }
  }

  const details: [string, string][] = [
    ['Company', c.company],
    ['Phone', c.phone],
    ['Email', c.email ?? '—'],
    ['Interview mode', c.interview_mode ?? '—'],
    ['HR count', String(c.hr_count)],
    ['Transport', c.transport ?? '—'],
    ['Internship', c.internship ?? '—'],
    ['Address', c.address ?? '—'],
    ['Owner', c.owner_name],
    ['Team', c.team_name ?? '—'],
    ['Added', formatDate(c.created_at)],
    ...(c.follow_up_date ? ([['Follow up on', formatDate(c.follow_up_date)]] as [string, string][]) : []),
  ]

  return (
    <>
      <button onClick={() => navigate(-1)} className="mb-4 inline-flex items-center gap-1.5 text-sm text-slate-500 hover:text-slate-900">
        <ArrowLeft className="size-4" /> Back
      </button>

      <div className="mb-6 flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-2xl font-semibold tracking-tight">{c.hr_name}</h1>
            <StatusBadge status={c.status} />
          </div>
          <p className="mt-1 text-slate-500">{c.company}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <a href={`tel:${c.phone}`}>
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
          {canDelete && (
            <div className="border-t border-slate-100 px-5 py-4">
              <Button variant="ghost" size="sm" className="text-red-600 hover:bg-red-50 hover:text-red-700" icon={<Trash2 className="size-4" />} onClick={() => setConfirmDelete(true)}>
                Delete contact
              </Button>
            </div>
          )}
        </Card>

        <Card className="lg:col-span-3">
          <CardHeader title="History" subtitle="Every status change, newest first. History is never deleted." />
          <div className="px-5 py-5">
            <StatusHistoryTimeline events={history} />
          </div>
        </Card>
      </div>

      <ContactFormModal open={editing} onClose={() => setEditing(false)} contact={c} onSaved={reload} />
      <StatusDialog contact={changingStatus ? c : null} onClose={() => setChangingStatus(false)} onSaved={reload} />
      <ConfirmDialog
        open={confirmDelete}
        danger
        title="Delete this contact?"
        message={`${c.hr_name} (${c.company}) will be removed from HRDB. This can't be undone.`}
        confirmLabel="Delete"
        loading={deleting}
        onConfirm={handleDelete}
        onCancel={() => setConfirmDelete(false)}
      />
    </>
  )
}
