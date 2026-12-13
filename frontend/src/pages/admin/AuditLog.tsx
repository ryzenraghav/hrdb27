import { Fragment, useState } from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { listAuditEvents } from '../../api/audit'
import { Card, PageHeader } from '../../components/ui/Card'
import { Input, Select } from '../../components/ui/Field'
import { EmptyState, ErrorState, Spinner } from '../../components/ui/States'
import { useAsync } from '../../hooks/useAsync'
import { formatDateTime } from '../../lib/format'
import type { AuditEvent } from '../../lib/types'

const ENTITY_TYPES: AuditEvent['entityType'][] = ['contact', 'transfer', 'export', 'upload', 'user', 'team', 'hr_pitch_section']

/** Compact one-line summary of an event's JSON, for the table; the full JSON is under "Details". */
function summary(e: AuditEvent): string {
  const d = e.details ?? {}
  const n = (k: string) => (typeof d[k] === 'number' ? (d[k] as number) : null)
  switch (e.action) {
    case 'contact.deleted':
      return typeof d.reason === 'string' ? `Reason: ${d.reason}` : ''
    case 'contact.restored':
      return typeof d.deleted_reason === 'string' ? `Had been deleted: ${d.deleted_reason}` : ''
    case 'contacts.transferred':
    case 'contacts.handed_over':
      return `${n('count') ?? '?'} contact(s)${typeof d.reason === 'string' ? ` · ${d.reason}` : ''}`
    case 'contacts.exported':
      return `${n('row_count') ?? '?'} row(s), scope ${String(d.scope ?? '?')}`
    case 'contacts.imported':
      return `${n('rows_added') ?? '?'} of ${n('rows_total') ?? '?'} row(s) added`
    default:
      return Array.isArray(d.changed) ? `Changed: ${(d.changed as unknown[]).join(', ')}` : ''
  }
}

/**
 * Admin: the audit log (GET /api/audit-log), newest first. Read only: the database refuses any
 * change to it. Rows hold ids and what changed, never passwords, sign-in identities or tokens.
 */
export default function AuditLog() {
  const [entityType, setEntityType] = useState('')
  const [action, setAction] = useState('')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [page, setPage] = useState(1)
  const [open, setOpen] = useState<string | null>(null)
  const validAction = /^[a-z_]{1,40}\.[a-z_]{1,40}$/.test(action.trim())

  const list = useAsync(
    (signal) =>
      listAuditEvents(
        {
          entityType: (entityType || undefined) as AuditEvent['entityType'] | undefined,
          action: validAction ? action.trim() : undefined,
          from: from || undefined,
          to: to || undefined,
          page,
        },
        signal,
      ),
    [entityType, validAction ? action.trim() : '', from, to, page],
  )
  const items = list.data?.items ?? []
  const totalPages = Math.max(1, list.data?.page.totalPages ?? 1)

  return (
    <>
      <PageHeader title="Audit log" subtitle="Who changed what, and when. Entries cannot be edited or removed." />
      <Card>
        <div className="flex flex-wrap gap-2 border-b border-slate-100 p-4">
          <Select aria-label="Filter by record type" value={entityType} onChange={(e) => (setEntityType(e.target.value), setPage(1))} className="w-auto min-w-40">
            <option value="">All record types</option>
            {ENTITY_TYPES.map((t) => (
              <option key={t} value={t}>
                {t.replaceAll('_', ' ')}
              </option>
            ))}
          </Select>
          <Input aria-label="Action" placeholder="Action, e.g. contact.deleted" value={action} onChange={(e) => (setAction(e.target.value), setPage(1))} maxLength={81} className="w-56" />
          <Input aria-label="From (IST)" type="date" value={from} onChange={(e) => (setFrom(e.target.value), setPage(1))} className="w-40" />
          <Input aria-label="To (IST)" type="date" value={to} onChange={(e) => (setTo(e.target.value), setPage(1))} className="w-40" />
        </div>
        {list.error ? (
          <ErrorState message={list.error} onRetry={list.reload} />
        ) : list.loading && !list.data ? (
          <Spinner />
        ) : items.length === 0 ? (
          <EmptyState title="No entries" message="Nothing matches these filters." />
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-slate-50 text-left text-xs font-medium tracking-wide text-slate-500 uppercase">
                  <tr>
                    <th className="px-4 py-3">When</th>
                    <th className="px-4 py-3">Who</th>
                    <th className="px-4 py-3">Action</th>
                    <th className="px-4 py-3">Summary</th>
                    <th className="px-4 py-3" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {items.map((e) => (
                    <Fragment key={e.id}>
                      <tr>
                        <td className="px-4 py-3 whitespace-nowrap text-slate-600">{formatDateTime(e.occurredAt)}</td>
                        <td className="px-4 py-3 text-slate-700">{e.actor.label}</td>
                        <td className="px-4 py-3 font-mono text-xs text-slate-800">{e.action}</td>
                        <td className="max-w-96 px-4 py-3 break-words text-slate-600">{summary(e)}</td>
                        <td className="px-4 py-3 text-right">
                          <button className="text-xs font-medium text-brand-700 hover:underline" onClick={() => setOpen(open === e.id ? null : e.id)}>
                            {open === e.id ? 'Hide' : 'Details'}
                          </button>
                        </td>
                      </tr>
                      {open === e.id && (
                        <tr>
                          <td colSpan={5} className="bg-slate-50 px-4 py-3">
                            <pre className="overflow-x-auto text-xs whitespace-pre-wrap text-slate-700">
                              {JSON.stringify({ entityType: e.entityType, entityId: e.entityId, before: e.before, after: e.after, details: e.details }, null, 2)}
                            </pre>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="flex items-center justify-between border-t border-slate-100 px-4 py-3 text-sm text-slate-500">
              <span>{list.data?.page.total ?? 0} entries</span>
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
    </>
  )
}
