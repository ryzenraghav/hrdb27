import { useState } from 'react'
import { Link } from 'react-router-dom'
import { CalendarClock, Phone, Plus } from 'lucide-react'
import { dueFollowUps, getStatusCounts, recentActivity } from '../../api/contacts'
import { StatusBadge } from '../../components/contacts/StatusBadge'
import { ContactFormModal } from '../../components/contacts/ContactFormModal'
import { SummaryCards } from '../../components/SummaryCards'
import { Button } from '../../components/ui/Button'
import { Card, CardHeader, PageHeader } from '../../components/ui/Card'
import { EmptyState, Spinner } from '../../components/ui/States'
import { useProfile } from '../../context/AuthContext'
import { useAsync } from '../../hooks/useAsync'
import { formatDate, timeAgo, todayISO } from '../../lib/format'

export default function MemberDashboard() {
  const profile = useProfile()
  const [adding, setAdding] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)
  const today = todayISO()

  const stats = useAsync(() => getStatusCounts({ owner_id: profile.id }), [profile.id, reloadKey])
  const followUps = useAsync(() => dueFollowUps(today), [today, reloadKey])
  const activity = useAsync(() => recentActivity(6), [reloadKey])

  return (
    <>
      <PageHeader
        title={`Hi, ${profile.name.split(' ')[0]} 👋`}
        subtitle="Here's where your HR outreach stands."
        actions={
          <Button icon={<Plus className="size-4" />} onClick={() => setAdding(true)}>
            Add contact
          </Button>
        }
      />

      <SummaryCards counts={stats.data?.counts} total={stats.data?.total} loading={stats.loading} />

      <div className="mt-6 grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader title="Today's follow-ups" subtitle="Calls you postponed that are due today or overdue." />
          {followUps.loading ? (
            <Spinner />
          ) : followUps.data!.length === 0 ? (
            <EmptyState title="You're all caught up" message="No follow-ups due today." />
          ) : (
            <ul className="divide-y divide-slate-100">
              {followUps.data!.map((c) => {
                const overdue = c.follow_up_date! < today
                return (
                  <li key={c.id} className="flex items-center gap-3 px-5 py-3">
                    <CalendarClock className={`size-5 shrink-0 ${overdue ? 'text-red-500' : 'text-amber-500'}`} />
                    <Link to={`/contacts/${c.id}`} className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium text-slate-900">{c.hr_name}</p>
                      <p className={`text-xs ${overdue ? 'text-red-600' : 'text-slate-500'}`}>
                        {c.company} · {overdue ? `overdue since ${formatDate(c.follow_up_date)}` : 'due today'}
                      </p>
                    </Link>
                    <a href={`tel:${c.phone}`} className="rounded-lg bg-brand-50 p-2 text-brand-700 hover:bg-brand-100" aria-label={`Call ${c.hr_name}`}>
                      <Phone className="size-4" />
                    </a>
                  </li>
                )
              })}
            </ul>
          )}
        </Card>

        <Card>
          <CardHeader
            title="Recent activity"
            action={
              <Link to="/contacts" className="text-sm font-medium text-brand-700 hover:underline">
                View all
              </Link>
            }
          />
          {activity.loading ? (
            <Spinner />
          ) : activity.data!.length === 0 ? (
            <EmptyState title="No activity yet" message="Update a contact's status and it shows up here." />
          ) : (
            <ul className="divide-y divide-slate-100">
              {activity.data!.map((a) => (
                <li key={a.id} className="flex items-center gap-3 px-5 py-3">
                  <Link to={`/contacts/${a.contact_id}`} className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium text-slate-900">{a.hr_name}</p>
                    <p className="truncate text-xs text-slate-500">{a.company}</p>
                  </Link>
                  <StatusBadge status={a.new_status} />
                  <span className="w-16 text-right text-xs text-slate-400">{timeAgo(a.changed_at)}</span>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>

      <ContactFormModal open={adding} onClose={() => setAdding(false)} onSaved={() => setReloadKey((k) => k + 1)} />
    </>
  )
}
