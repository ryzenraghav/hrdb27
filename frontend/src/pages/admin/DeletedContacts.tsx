import { useState } from 'react'
import { ChevronLeft, ChevronRight, RotateCcw } from 'lucide-react'
import { listDeletedContacts, restoreContact } from '../../api/contacts'
import { StatusBadge } from '../../components/contacts/StatusBadge'
import { Button } from '../../components/ui/Button'
import { Card, PageHeader } from '../../components/ui/Card'
import { ConfirmDialog } from '../../components/ui/ConfirmDialog'
import { EmptyState, ErrorState, Spinner } from '../../components/ui/States'
import { useToast } from '../../components/ui/Toast'
import { useAsync } from '../../hooks/useAsync'
import { formatDateTime } from '../../lib/format'
import { formatIndianPhone } from '../../lib/phone'
import type { DeletedContact } from '../../lib/types'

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
  const [busy, setBusy] = useState(false)

  async function restore() {
    if (!target) return
    setBusy(true)
    try {
      await restoreContact(target.id)
      toast.success(`Restored ${target.hrName}`)
      setTarget(null)
      list.reload()
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setBusy(false)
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
      <ConfirmDialog
        open={target !== null}
        title={target ? `Restore ${target.hrName}?` : ''}
        message="It returns to its owner's list with its status and history. If its phone number or email was added again since, restoring is refused."
        confirmLabel="Restore"
        loading={busy}
        onConfirm={restore}
        onCancel={() => setTarget(null)}
      />
    </>
  )
}
