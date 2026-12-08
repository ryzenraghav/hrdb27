import { useEffect, useState, type ReactNode } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { ChevronLeft, ChevronRight, Mail, Phone, Search, X } from 'lucide-react'
import { listContacts } from '../../api/contacts'
import { useAsync } from '../../hooks/useAsync'
import { useDebounced } from '../../hooks/useDebounced'
import { STATUSES, type Status } from '../../lib/constants'
import { timeAgo } from '../../lib/format'
import type { ContactRow } from '../../lib/types'
import { Card } from '../ui/Card'
import { Input, Select } from '../ui/Field'
import { EmptyState, ErrorState, Skeleton } from '../ui/States'
import { StatusBadge } from './StatusBadge'

interface Props {
  /** Fixed filters set by the page, e.g. only one member's or one team's contacts. */
  ownerId?: string
  teamId?: string
  showOwner?: boolean
  showTeam?: boolean
  /** Extra filter dropdowns the page wants next to search (e.g. "Member"). */
  toolbar?: ReactNode
  /** Turn on checkboxes for bulk actions. */
  selected?: Set<string>
  onSelectedChange?: (ids: Set<string>) => void
  /** Called when the status pill is clicked. */
  onStatusClick?: (c: ContactRow) => void
  /** Change this number to force a reload (e.g. after adding a contact). */
  reloadKey?: number
  emptyAction?: ReactNode
}

/**
 * Reusable contacts table with search, status filter and pages.
 * On phones it shows cards instead of a wide table.
 */
export function ContactTable({
  ownerId,
  teamId,
  showOwner,
  showTeam,
  toolbar,
  selected,
  onSelectedChange,
  onStatusClick,
  reloadKey = 0,
  emptyAction,
}: Props) {
  // "State" = values that can change and redraw the screen when they do.
  const [search, setSearch] = useState('')
  const [status, setStatus] = useState<Status | ''>('')
  const [page, setPage] = useState(1)
  const debouncedSearch = useDebounced(search)
  const navigate = useNavigate()

  // When a filter changes, go back to page 1.
  useEffect(() => setPage(1), [debouncedSearch, status, ownerId, teamId])

  const { data, loading, error, reload } = useAsync(
    () => listContacts({ search: debouncedSearch, status, owner_id: ownerId, team_id: teamId, page }),
    [debouncedSearch, status, ownerId, teamId, page, reloadKey],
  )

  const rows = data?.rows ?? []
  const totalPages = data ? Math.max(1, Math.ceil(data.total / data.page_size)) : 1
  const filtered = !!(search || status)
  const selectable = !!selected && !!onSelectedChange
  const allOnPageSelected = selectable && rows.length > 0 && rows.every((r) => selected!.has(r.id))

  function toggle(id: string) {
    const next = new Set(selected)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    onSelectedChange!(next)
  }

  function togglePage() {
    const next = new Set(selected)
    for (const r of rows) {
      if (allOnPageSelected) next.delete(r.id)
      else next.add(r.id)
    }
    onSelectedChange!(next)
  }

  function statusCell(c: ContactRow) {
    return onStatusClick ? (
      <button onClick={(e) => (e.stopPropagation(), onStatusClick(c))} className="rounded-full hover:opacity-80" title="Change status">
        <StatusBadge status={c.status} />
      </button>
    ) : (
      <StatusBadge status={c.status} />
    )
  }

  return (
    <Card>
      {/* Toolbar: search + filters */}
      <div className="flex flex-col gap-3 border-b border-slate-100 p-4 sm:flex-row sm:items-center">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-slate-400" />
          <Input
            aria-label="Search contacts"
            placeholder="Search HR name, company or phone"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="pl-9"
          />
        </div>
        <div className="flex flex-wrap gap-2">
          {toolbar}
          <Select aria-label="Filter by status" value={status} onChange={(e) => setStatus(e.target.value as Status | '')} className="w-auto min-w-40">
            <option value="">All statuses</option>
            {STATUSES.map((s) => (
              <option key={s}>{s}</option>
            ))}
          </Select>
          {filtered && (
            <button
              onClick={() => (setSearch(''), setStatus(''))}
              className="inline-flex items-center gap-1 rounded-lg px-2 text-sm text-slate-500 hover:bg-slate-100 hover:text-slate-800"
            >
              <X className="size-4" /> Reset
            </button>
          )}
        </div>
      </div>

      {/* Body: loading / error / empty / rows */}
      {error ? (
        <ErrorState message={error} onRetry={reload} />
      ) : loading && !data ? (
        <div className="space-y-3 p-4">
          {Array.from({ length: 6 }, (_, i) => (
            <Skeleton key={i} className="h-10" />
          ))}
        </div>
      ) : rows.length === 0 ? (
        filtered ? (
          <EmptyState title="No contacts match" message="Try a different search or clear the filters." />
        ) : (
          <EmptyState title="No contacts yet" message="Add your first HR contact or upload a sheet." action={emptyAction} />
        )
      ) : (
        <div className={loading ? 'opacity-60 transition-opacity' : ''}>
          {/* Desktop table */}
          <div className="hidden overflow-x-auto md:block">
            <table className="w-full text-sm">
              <thead className="bg-slate-50 text-left text-xs font-medium tracking-wide text-slate-500 uppercase">
                <tr>
                  {selectable && (
                    <th className="w-10 px-4 py-3">
                      <input type="checkbox" aria-label="Select all on this page" checked={allOnPageSelected} onChange={togglePage} className="size-4 rounded accent-brand-600" />
                    </th>
                  )}
                  <th className="px-4 py-3">HR name</th>
                  <th className="px-4 py-3">Company</th>
                  <th className="px-4 py-3">Phone</th>
                  <th className="px-4 py-3">Email</th>
                  {showOwner && <th className="px-4 py-3">Owner</th>}
                  {showTeam && <th className="px-4 py-3">Team</th>}
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3">Updated</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {rows.map((c) => (
                  <tr
                    key={c.id}
                    onClick={() => navigate(`/contacts/${c.id}`)}
                    className={`cursor-pointer hover:bg-slate-50 ${selected?.has(c.id) ? 'bg-brand-50/50' : ''} ${c.status === 'Blacklisted' ? 'bg-red-50/40' : ''}`}
                  >
                    {selectable && (
                      <td className="px-4 py-3" onClick={(e) => e.stopPropagation()}>
                        <input type="checkbox" aria-label={`Select ${c.hr_name}`} checked={selected!.has(c.id)} onChange={() => toggle(c.id)} className="size-4 rounded accent-brand-600" />
                      </td>
                    )}
                    <td className="px-4 py-3 font-medium text-slate-900">
                      <Link to={`/contacts/${c.id}`} onClick={(e) => e.stopPropagation()} className="hover:text-brand-700 hover:underline">
                        {c.hr_name}
                      </Link>
                    </td>
                    <td className="px-4 py-3 text-slate-600">{c.company}</td>
                    <td className="px-4 py-3 whitespace-nowrap text-slate-600">{c.phone}</td>
                    <td className="max-w-48 truncate px-4 py-3 text-slate-600">{c.email ?? '—'}</td>
                    {showOwner && <td className="px-4 py-3 whitespace-nowrap text-slate-600">{c.owner_name}</td>}
                    {showTeam && <td className="px-4 py-3 whitespace-nowrap text-slate-600">{c.team_name ?? '—'}</td>}
                    <td className="px-4 py-3">{statusCell(c)}</td>
                    <td className="px-4 py-3 whitespace-nowrap text-slate-500">{timeAgo(c.updated_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Phone cards */}
          <ul className="divide-y divide-slate-100 md:hidden">
            {rows.map((c) => (
              <li key={c.id} className={`flex gap-3 p-4 ${c.status === 'Blacklisted' ? 'bg-red-50/40' : ''}`}>
                {selectable && (
                  <input type="checkbox" aria-label={`Select ${c.hr_name}`} checked={selected!.has(c.id)} onChange={() => toggle(c.id)} className="mt-1 size-4 rounded accent-brand-600" />
                )}
                <div className="min-w-0 flex-1">
                  <div className="flex items-start justify-between gap-2">
                    <Link to={`/contacts/${c.id}`} className="min-w-0">
                      <p className="truncate font-medium text-slate-900">{c.hr_name}</p>
                      <p className="truncate text-sm text-slate-500">
                        {c.company}
                        {showOwner && ` · ${c.owner_name}`}
                      </p>
                    </Link>
                    {statusCell(c)}
                  </div>
                  <div className="mt-2 flex items-center gap-2">
                    <a href={`tel:${c.phone}`} className="inline-flex items-center gap-1.5 rounded-lg bg-slate-100 px-2.5 py-1.5 text-xs font-medium text-slate-700">
                      <Phone className="size-3.5" /> {c.phone}
                    </a>
                    {c.email && (
                      <a href={`mailto:${c.email}`} className="inline-flex items-center gap-1.5 rounded-lg bg-slate-100 px-2.5 py-1.5 text-xs font-medium text-slate-700" aria-label={`Email ${c.hr_name}`}>
                        <Mail className="size-3.5" />
                      </a>
                    )}
                    <span className="ml-auto text-xs text-slate-400">{timeAgo(c.updated_at)}</span>
                  </div>
                </div>
              </li>
            ))}
          </ul>

          {/* Pagination */}
          <div className="flex items-center justify-between border-t border-slate-100 px-4 py-3 text-sm text-slate-500">
            <span>
              {data!.total} contact{data!.total === 1 ? '' : 's'}
              {selectable && selected!.size > 0 && ` · ${selected!.size} selected`}
            </span>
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
        </div>
      )}
    </Card>
  )
}
