import { useState } from 'react'
import { ChevronLeft, ChevronRight, RotateCcw } from 'lucide-react'
import { listDeletedContacts, restoreContact } from '../../api/contacts'
import { isApiError } from '../../api/http'
import { listAllUsers } from '../../api/users'
import { StatusBadge } from '../../components/contacts/StatusBadge'
import { Button } from '../../components/ui/Button'
import { Card, PageHeader } from '../../components/ui/Card'
import { Field, Select } from '../../components/ui/Field'
import { Modal } from '../../components/ui/Modal'
import { EmptyState, ErrorState, Spinner } from '../../components/ui/States'
import { useToast } from '../../components/ui/Toast'
import { useCurrentUser } from '../../context/AuthContext'
import { useAsync } from '../../hooks/useAsync'
import { displayName, formatDateTime } from '../../lib/format'
import { assignableOwners } from '../../lib/permissions'
import { formatIndianPhone } from '../../lib/phone'
import type { DeletedContact, User } from '../../lib/types'

/**
 * Admin (Q-29): contacts deleted by an ED or admin, newest first, with who deleted them and why.
 * Restore brings one back with its history (Q-5); it is refused while its phone or email belongs
 * to another contact. Nothing is ever removed permanently from here.
 */
export default function DeletedContacts() {
  const toast = useToast()
  const [page, setPage] = useState(1)
  const list = useAsync((signal) => listDeletedContacts({ page }, signal), [page])
  const [target, setTarget] = useState<DeletedContact | null>(null)

  function closeRestore(restored: DeletedContact | null) {
    setTarget(null)
    if (restored) {
      toast.success(`Restored ${restored.hrName}`)
      list.reload()
    }
  }

  const items = list.data?.items ?? []
  const totalPages = Math.max(1, list.data?.page.totalPages ?? 1)

  return (
    <>
      <PageHeader title="Deleted contacts" subtitle="Deleted contacts are hidden, not erased. Restore one to bring it back with its history." />
      <Card>
        {list.error ? (
          <ErrorState message={list.error} onRetry={list.reload} />
        ) : list.loading && !list.data ? (
          <Spinner />
        ) : items.length === 0 ? (
          <EmptyState title="No deleted contacts" />
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-slate-50 text-left text-xs font-medium tracking-wide text-slate-500 uppercase">
                  <tr>
                    <th className="px-4 py-3">HR name</th>
                    <th className="px-4 py-3">Phone</th>
                    <th className="px-4 py-3">Owner</th>
                    <th className="px-4 py-3">Status</th>
                    <th className="px-4 py-3">Deleted</th>
                    <th className="px-4 py-3">Reason</th>
                    <th className="px-4 py-3" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {items.map((c) => (
                    <tr key={c.id}>
                      <td className="px-4 py-3">
                        <p className="font-medium text-slate-900">{c.hrName}</p>
                        <p className="text-xs text-slate-500">{c.company}</p>
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap text-slate-600">{formatIndianPhone(c.phone)}</td>
                      <td className="px-4 py-3 text-slate-600">{c.owner?.label ?? 'Former user'}</td>
                      <td className="px-4 py-3">
                        <StatusBadge status={c.status} />
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap text-slate-600">
                        {formatDateTime(c.deletedAt)}
                        <p className="text-xs text-slate-500">by {c.deletedBy?.label ?? 'Former user'}</p>
                      </td>
                      <td className="max-w-64 px-4 py-3 break-words text-slate-600">{c.deleteReason}</td>
                      <td className="px-4 py-3 text-right">
                        <Button size="sm" variant="secondary" icon={<RotateCcw className="size-4" />} onClick={() => setTarget(c)}>
                          Restore
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="flex items-center justify-between border-t border-slate-100 px-4 py-3 text-sm text-slate-500">
              <span>{list.data?.page.total ?? 0} deleted</span>
              <div className="flex items-center gap-2">
                <button onClick={() => setPage((p) => p - 1)} disabled={page <= 1} className="rounded-lg p-1.5 hover:bg-slate-100 disabled:opacity-40" aria-label="Previous page">
                  <ChevronLeft className="size-4" />
                </button>
                <span>
                  Page {page} of {totalPages}
                </span>
                <button onClick={() => setPage((p) => p + 1)} disabled={page >= totalPages} className="rounded-lg p-1.5 hover:bg-slate-100 disabled:opacity-40" aria-label="Next page">
                  <ChevronRight className="size-4" />
                </button>
              </div>
            </div>
          </>
        )}
      </Card>
      <RestoreDialog key={target?.id ?? 'closed'} target={target} onClose={closeRestore} />
    </>
  )
}

/**
 * Restore one deleted contact. BV-05: when its old owner is no longer an active member or ED, the
 * backend answers 409 restore_owner_inactive; the dialog then asks for a new owner (any active
 * member or ED) and restores to them in the same step (POST /api/contacts/:id/restore { ownerId }).
 */
function RestoreDialog({ target, onClose }: { target: DeletedContact | null; onClose: (restored: DeletedContact | null) => void }) {
  const me = useCurrentUser()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [owners, setOwners] = useState<User[] | null>(null)
  const [ownerId, setOwnerId] = useState('')
  const needsOwner = owners !== null

  async function askForOwner(message: string) {
    setError(message)
    try {
      setOwners(assignableOwners(me, await listAllUsers({})))
    } catch (e) {
      setError(`${message} The list of people could not be loaded: ${(e as Error).message}`)
    }
  }

  async function restore() {
    if (!target || (needsOwner && !ownerId)) return
    setBusy(true)
    try {
      await restoreContact(target.id, needsOwner ? ownerId : undefined)
      onClose(target)
    } catch (e) {
      if (!needsOwner && isApiError(e) && e.code === 'restore_owner_inactive') await askForOwner((e as Error).message)
      else setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      open={target !== null}
      onClose={() => onClose(null)}
      title={target ? `Restore ${target.hrName}?` : ''}
      footer={
        <>
          <Button variant="secondary" onClick={() => onClose(null)}>
            Cancel
          </Button>
          <Button icon={<RotateCcw className="size-4" />} onClick={restore} loading={busy} disabled={needsOwner && !ownerId}>
            {needsOwner ? 'Restore to new owner' : 'Restore'}
          </Button>
        </>
      }
    >
      <div className="space-y-4 text-sm text-slate-600">
        <p>It returns to its owner's list with its status and history. If its phone number or email was added again since, restoring is refused.</p>
        {error && (
          <p className="rounded-lg bg-red-50 px-3 py-2 text-red-700" role="alert">
            {error}
          </p>
        )}
        {needsOwner && (
          <Field label="New owner" htmlFor="restore-owner" required hint="An active member or ED. The change of owner is recorded in the contact's history.">
            <Select id="restore-owner" value={ownerId} onChange={(e) => setOwnerId(e.target.value)}>
              <option value="">Choose…</option>
              {owners.map((u) => (
                <option key={u.id} value={u.id}>
                  {displayName(u)}
                  {u.role === 'ed' ? ' (ED)' : ''}
                </option>
              ))}
            </Select>
          </Field>
        )}
      </div>
    </Modal>
  )
}
