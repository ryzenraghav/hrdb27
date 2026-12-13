import { useState } from 'react'
import { Link } from 'react-router-dom'
import { CalendarClock, Phone, Plus } from 'lucide-react'
import { listContacts } from '../../api/contacts'
import { getDashboard } from '../../api/dashboard'
import { ContactFormModal } from '../../components/contacts/ContactFormModal'
import { SummaryCards } from '../../components/SummaryCards'
import { Button } from '../../components/ui/Button'
import { Card, CardHeader, PageHeader } from '../../components/ui/Card'
import { EmptyState, ErrorState, Spinner } from '../../components/ui/States'
import { useCurrentUser } from '../../context/AuthContext'
import { useAsync } from '../../hooks/useAsync'
import { displayName, formatDate } from '../../lib/format'
import { telHref } from '../../lib/phone'
import type { Contact } from '../../lib/types'

/** Follow-ups shown on the dashboard: overdue first (oldest first), then today's. */
const FOLLOW_UP_LIMIT = 20

export default function MemberDashboard() {
  const me = useCurrentUser()
  const [adding, setAdding] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)

  // A member's dashboard and contact list cover only their own contacts (backend scope "own").
  const stats = useAsync((signal) => getDashboard({}, signal), [reloadKey])
  const followUps = useAsync(
    async (signal): Promise<{ contact: Contact; overdue: boolean }[]> => {
      const query = { sort: 'followUpDate', order: 'asc', pageSize: FOLLOW_UP_LIMIT } as const
      const [overdue, today] = await Promise.all([
        listContacts({ ...query, followUp: 'overdue' }, signal),
        listContacts({ ...query, followUp: 'today' }, signal),
      ])
      return [...overdue.items.map((contact) => ({ contact, overdue: true })), ...today.items.map((contact) => ({ contact, overdue: false }))]
    },
    [reloadKey],
  )

  return (
    <>
      <PageHeader
        title={`Hi, ${displayName(me).split(' ')[0]} 👋`}
        subtitle="Here's where your HR outreach stands."
        actions={
          <Button icon={<Plus className="size-4" />} onClick={() => setAdding(true)}>
            Add contact
          </Button>
        }
      />

      {stats.error ? (
        <Card>
          <ErrorState message={stats.error} onRetry={stats.reload} />
        </Card>
      ) : (
        <SummaryCards counts={stats.data?.contacts.byStatus} total={stats.data?.contacts.total} loading={stats.loading} />
      )}

      <div className="mt-6">
        <Card>
          <CardHeader title="Today's follow-ups" subtitle="Your contacts with a follow-up date today or earlier." />
          {followUps.error ? (
            <ErrorState message={followUps.error} onRetry={followUps.reload} />
          ) : followUps.loading && !followUps.data ? (
            <Spinner />
          ) : followUps.data!.length === 0 ? (
            <EmptyState title="You're all caught up" message="No follow-ups due today." />
          ) : (
            <ul className="divide-y divide-slate-100">
              {followUps.data!.map(({ contact: c, overdue }) => {
                return (
                  <li key={c.id} className="flex items-center gap-3 px-5 py-3">
                    <CalendarClock className={`size-5 shrink-0 ${overdue ? 'text-red-500' : 'text-amber-500'}`} />
                    <Link to={`/contacts/${c.id}`} className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium text-slate-900">{c.hrName}</p>
                      <p className={`text-xs ${overdue ? 'text-red-600' : 'text-slate-500'}`}>
                        {c.company} · {overdue ? `overdue since ${formatDate(c.followUpDate)}` : 'due today'}
                      </p>
                    </Link>
                    <a href={telHref(c.phone)} className="rounded-lg bg-brand-50 p-2 text-brand-700 hover:bg-brand-100" aria-label={`Call ${c.hrName}`}>
                      <Phone className="size-4" />
                    </a>
                  </li>
                )
              })}
            </ul>
          )}
        </Card>

      </div>

      <ContactFormModal open={adding} onClose={() => setAdding(false)} onSaved={() => setReloadKey((k) => k + 1)} />
    </>
  )
}
