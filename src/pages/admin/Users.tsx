import { useMemo, useState, type FormEvent } from 'react'
import { Plus, Search } from 'lucide-react'
import { ApiError } from '../../api/mockDb'
import { addUser, listTeams, listUsers, updateUser } from '../../api/teams'
import { Button } from '../../components/ui/Button'
import { Card, PageHeader } from '../../components/ui/Card'
import { ConfirmDialog } from '../../components/ui/ConfirmDialog'
import { Field, Input, Select } from '../../components/ui/Field'
import { Modal } from '../../components/ui/Modal'
import { ErrorState, Spinner } from '../../components/ui/States'
import { useToast } from '../../components/ui/Toast'
import { useProfile } from '../../context/AuthContext'
import { useAsync } from '../../hooks/useAsync'
import { ROLE_LABEL, ROLES, type Role } from '../../lib/constants'
import { initials } from '../../lib/format'
import type { User } from '../../lib/types'

export default function UsersPage() {
  const me = useProfile()
  const toast = useToast()
  const users = useAsync(() => listUsers(), [])
  const teams = useAsync(() => listTeams(), [])
  const [q, setQ] = useState('')
  const [adding, setAdding] = useState(false)
  const [form, setForm] = useState({ email: '', name: '', role: 'member' as Role, team_id: '' })
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [saving, setSaving] = useState(false)
  const [toggle, setToggle] = useState<User | null>(null)

  const filtered = useMemo(
    () => (users.data ?? []).filter((u) => !q || u.name.toLowerCase().includes(q.toLowerCase()) || u.email.includes(q.toLowerCase())),
    [users.data, q],
  )

  async function change(u: User, patch: Partial<Pick<User, 'role' | 'team_id' | 'is_active'>>) {
    try {
      await updateUser(u.id, patch)
      toast.success(`${u.name} updated`)
      users.reload()
    } catch (e) {
      toast.error((e as Error).message)
    }
  }

  async function submit(e: FormEvent) {
    e.preventDefault()
    setSaving(true)
    setErrors({})
    try {
      await addUser({ ...form, team_id: form.team_id || null })
      toast.success('User added. They can sign in with Google now.')
      setAdding(false)
      setForm({ email: '', name: '', role: 'member', team_id: '' })
      users.reload()
    } catch (err) {
      if (err instanceof ApiError && err.fieldErrors) setErrors(err.fieldErrors)
      else toast.error((err as Error).message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <>
      <PageHeader
        title="Users"
        subtitle="Only people on this list can sign in. Deactivated users lose access immediately."
        actions={
          <Button icon={<Plus className="size-4" />} onClick={() => setAdding(true)}>
            Add user
          </Button>
        }
      />

      <Card>
        <div className="border-b border-slate-100 p-4">
          <div className="relative max-w-sm">
            <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-slate-400" />
            <Input aria-label="Search users" placeholder="Search name or email" className="pl-9" value={q} onChange={(e) => setQ(e.target.value)} />
          </div>
        </div>
        {users.error ? (
          <ErrorState message={users.error} onRetry={users.reload} />
        ) : users.loading && !users.data ? (
          <Spinner />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-slate-50 text-left text-xs font-medium tracking-wide text-slate-500 uppercase">
                <tr>
                  <th className="px-4 py-3">User</th>
                  <th className="px-4 py-3">Role</th>
                  <th className="px-4 py-3">Team</th>
                  <th className="px-4 py-3">Access</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filtered.map((u) => (
                  <tr key={u.id} className={u.is_active ? '' : 'bg-slate-50/70'}>
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-3">
                        <span className={`grid size-8 shrink-0 place-items-center rounded-full text-xs font-semibold ${u.is_active ? 'bg-brand-100 text-brand-700' : 'bg-slate-200 text-slate-500'}`}>
                          {initials(u.name)}
                        </span>
                        <div className="min-w-0">
                          <p className={`font-medium ${u.is_active ? 'text-slate-900' : 'text-slate-500'}`}>
                            {u.name}
                            {u.id === me.id && <span className="ml-1.5 text-xs font-normal text-slate-400">(you)</span>}
                          </p>
                          <p className="text-xs text-slate-500">{u.email}</p>
                        </div>
                      </div>
                    </td>
                    <td className="px-4 py-3">
                      <Select aria-label={`Role for ${u.name}`} value={u.role} disabled={u.id === me.id} onChange={(e) => change(u, { role: e.target.value as Role })} className="h-9 w-28">
                        {ROLES.map((r) => (
                          <option key={r} value={r}>
                            {ROLE_LABEL[r]}
                          </option>
                        ))}
                      </Select>
                    </td>
                    <td className="px-4 py-3">
                      {u.role === 'admin' ? (
                        <span className="text-slate-400">—</span>
                      ) : (
                        <Select aria-label={`Team for ${u.name}`} value={u.team_id ?? ''} onChange={(e) => change(u, { team_id: e.target.value || null })} className="h-9 w-36">
                          <option value="">No team</option>
                          {teams.data?.map((t) => (
                            <option key={t.id} value={t.id}>
                              {t.name}
                            </option>
                          ))}
                        </Select>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      {u.id === me.id ? (
                        <span className="text-xs text-slate-400">Active</span>
                      ) : (
                        <button
                          onClick={() => setToggle(u)}
                          className={`rounded-full px-2.5 py-1 text-xs font-medium ring-1 ring-inset ${
                            u.is_active ? 'bg-emerald-50 text-emerald-700 ring-emerald-200 hover:bg-emerald-100' : 'bg-slate-100 text-slate-600 ring-slate-200 hover:bg-slate-200'
                          }`}
                        >
                          {u.is_active ? 'Active' : 'Deactivated'}
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Modal
        open={adding}
        onClose={() => setAdding(false)}
        title="Add user"
        description="They sign in with this Google email. No sign-up needed."
        footer={
          <>
            <Button variant="secondary" onClick={() => setAdding(false)}>
              Cancel
            </Button>
            <Button type="submit" form="user-form" loading={saving}>
              Add user
            </Button>
          </>
        }
      >
        <form id="user-form" onSubmit={submit} className="space-y-4" noValidate>
          <Field label="Google email" htmlFor="u-email" required error={errors.email}>
            <Input id="u-email" type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} invalid={!!errors.email} autoFocus />
          </Field>
          <Field label="Name" htmlFor="u-name" hint="Optional. Filled from their Google profile on first sign-in.">
            <Input id="u-name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          </Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Role" htmlFor="u-role">
              <Select id="u-role" value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value as Role })}>
                {ROLES.map((r) => (
                  <option key={r} value={r}>
                    {ROLE_LABEL[r]}
                  </option>
                ))}
              </Select>
            </Field>
            {form.role !== 'admin' && (
              <Field label="Team" htmlFor="u-team" required error={errors.team_id}>
                <Select id="u-team" value={form.team_id} onChange={(e) => setForm({ ...form, team_id: e.target.value })} invalid={!!errors.team_id}>
                  <option value="">Choose…</option>
                  {teams.data?.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name}
                    </option>
                  ))}
                </Select>
              </Field>
            )}
          </div>
        </form>
      </Modal>

      <ConfirmDialog
        open={!!toggle}
        danger={toggle?.is_active}
        title={toggle?.is_active ? `Deactivate ${toggle?.name}?` : `Reactivate ${toggle?.name}?`}
        message={
          toggle?.is_active
            ? 'They will be signed out on their next action and cannot sign in again. Their contacts stay in HRDB. Use Handover to move them to someone else.'
            : 'They will be able to sign in again.'
        }
        confirmLabel={toggle?.is_active ? 'Deactivate' : 'Reactivate'}
        onConfirm={async () => {
          await change(toggle!, { is_active: !toggle!.is_active })
          setToggle(null)
        }}
        onCancel={() => setToggle(null)}
      />
    </>
  )
}
