import { useMemo, useRef, useState, type FormEvent } from 'react'
import { useNavigate } from 'react-router-dom'
import { ArrowRightLeft, FileUp, Lock, Plus, Search, UserCog } from 'lucide-react'
import { isApiError } from '../../api/http'
import { handoverDoneMessage, isOwnerHasContacts } from '../../lib/handover'
import { listTeams } from '../../api/teams'
import { createUser, listAllUsers, replaceAdmin, updateUser } from '../../api/users'
import { TransferDialog } from '../../components/contacts/TransferDialog'
import { ReplaceAdminDialog } from '../../components/users/ReplaceAdminDialog'
import { Button } from '../../components/ui/Button'
import { Card, PageHeader } from '../../components/ui/Card'
import { ConfirmDialog } from '../../components/ui/ConfirmDialog'
import { Field, Input, Select } from '../../components/ui/Field'
import { Modal } from '../../components/ui/Modal'
import { ErrorState, Spinner } from '../../components/ui/States'
import { useToast } from '../../components/ui/Toast'
import { useCurrentUser } from '../../context/AuthContext'
import { useAsync } from '../../hooks/useAsync'
import { ADMIN_LOCK_REASON, adminRowKind, NON_ADMIN_ROLES, replacementCandidates, replacementErrorMessage, singleFlight } from '../../lib/adminReplacement'
import { ROLE_LABEL, type Role } from '../../lib/constants'
import { displayName, initials } from '../../lib/format'
import { assignableOwners } from '../../lib/permissions'
import type { User, UserPatch } from '../../lib/types'

const EMPTY_FORM = { email: '', name: '', role: 'member' as Role, teamId: '' }

/**
 * Admin: who may sign in (GET/POST /api/users, PATCH /api/users/:id). Rules the backend enforces,
 * reflected here so the page does not offer what it would refuse:
 *  - only members have a team here; an ED gets their team by being made its ED on the Teams page;
 *  - a team's ED cannot change role or be deactivated until the team has another ED;
 *  - you cannot change your own role or deactivate yourself;
 *  - Q-18: there are always exactly two active admins. Nobody is made an admin here, and an admin
 *    is never demoted, deactivated or reactivated on their own: the other admin uses Replace
 *    (POST /api/admin-replacements), which swaps them in one transaction (lib/adminReplacement.ts).
 * Users are never deleted: deactivate them instead (this also ends their sessions).
 * Stage 4: Hand over moves ALL of a member's or ED's contacts to one person (preview, reason,
 * confirm; Q-13 to Q-15), and can deactivate them in the same step.
 */
export default function UsersPage() {
  const me = useCurrentUser()
  const navigate = useNavigate()
  const toast = useToast()
  const users = useAsync((signal) => listAllUsers({}, signal), [])
  const teams = useAsync((signal) => listTeams(signal).then((r) => r.items), [])
  const [q, setQ] = useState('')
  const [adding, setAdding] = useState(false)
  const [form, setForm] = useState(EMPTY_FORM)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [saving, setSaving] = useState(false)
  const [toggle, setToggle] = useState<User | null>(null)
  const [toggling, setToggling] = useState(false)
  // Admin replacement: the admin being replaced (dialog open while set), the request state, and a
  // guard so a double click or a reopened dialog can never send a second request.
  const [replaceTarget, setReplaceTarget] = useState<User | null>(null)
  const [replacing, setReplacing] = useState(false)
  const [replaceError, setReplaceError] = useState<string | null>(null)
  const replaceOnce = useMemo(() => singleFlight(replaceAdmin), [])
  const openTarget = useRef<string | null>(null)
  const [handoverFrom, setHandoverFrom] = useState<User | null>(null)
  // Q-15: after a refused deactivation the handover opens with "Also deactivate" ticked.
  const [handoverDeactivate, setHandoverDeactivate] = useState(false)
  const [handoverNotice, setHandoverNotice] = useState<string | undefined>(undefined)
  const receivers = useMemo(() => assignableOwners(me, users.data ?? []), [me, users.data])

  const teamName = useMemo(() => new Map((teams.data ?? []).map((t) => [t.id, t.name])), [teams.data])
  // Which team each ED leads (from the teams list), so locked EDs can be shown as such.
  const leads = useMemo(() => new Map((teams.data ?? []).flatMap((t) => (t.ed.id ? [[t.ed.id, t.name] as const] : []))), [teams.data])

  // Who may become an admin. EDs who lead a team are excluded; if the teams did not load, EDs are left out.
  const candidates = useMemo(
    () => replacementCandidates(users.data ?? [], teams.data ? new Set(leads.keys()) : null),
    [users.data, teams.data, leads],
  )

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase()
    return (users.data ?? []).filter((u) => !needle || displayName(u).toLowerCase().includes(needle) || u.email.includes(needle))
  }, [users.data, q])

  async function change(u: User, patch: UserPatch) {
    try {
      await updateUser(u.id, patch)
      toast.success(`${displayName(u)} updated`)
    } catch (e) {
      if (patch.isActive === false && isOwnerHasContacts(e)) {
        // BV-04: the explanation goes inside the handover dialog, which opens at once, not in a toast under it.
        setHandoverDeactivate(true)
        setHandoverNotice((e as Error).message)
        setHandoverFrom(u)
      } else {
        toast.error((e as Error).message)
      }
    } finally {
      users.reload()
    }
  }

  async function submit(e: FormEvent) {
    e.preventDefault()
    setSaving(true)
    setErrors({})
    try {
      await createUser({
        name: form.name.trim() || null,
        email: form.email.trim(),
        role: form.role,
        teamId: form.role === 'member' ? form.teamId || null : null,
      })
      toast.success('User added. They can sign in with Google now.')
      setAdding(false)
      setForm(EMPTY_FORM)
      users.reload()
    } catch (err) {
      if (isApiError(err) && err.fieldErrors) setErrors(err.fieldErrors)
      else if (isApiError(err) && err.code === 'email_taken') setErrors({ email: err.message })
      else toast.error((err as Error).message)
    } finally {
      setSaving(false)
    }
  }

  function openReplace(u: User) {
    openTarget.current = u.id
    setReplaceError(null)
    setReplaceTarget(u)
  }

  function closeReplace() {
    // Closing never cancels a request already sent; its outcome is then reported as a toast.
    openTarget.current = null
    setReplaceTarget(null)
  }

  async function submitReplace(outgoing: User, incoming: User) {
    if (replaceOnce.pending()) return
    setReplacing(true)
    setReplaceError(null)
    try {
      const result = await replaceOnce(outgoing.id, incoming.id)
      toast.success(`${displayName(result.replacement)} is now an admin. ${displayName(result.outgoing)} no longer has admin access.`)
      if (openTarget.current === outgoing.id) closeReplace()
    } catch (err) {
      const message = replacementErrorMessage(err, displayName(outgoing), displayName(incoming))
      if (openTarget.current === outgoing.id) setReplaceError(message)
      else toast.error(message)
    } finally {
      setReplacing(false)
      users.reload()
      teams.reload()
    }
  }

  async function confirmToggle() {
    if (!toggle) return
    setToggling(true)
    await change(toggle, { isActive: !toggle.isActive })
    setToggling(false)
    setToggle(null)
  }

  return (
    <>
      <PageHeader
        title="Users"
        subtitle="Only people on this list can sign in. Deactivating someone ends their sessions at once."
        actions={
          <>
            <Button variant="secondary" icon={<FileUp className="size-4" />} onClick={() => navigate('/admin/users/import')}>
              Import members
            </Button>
            <Button icon={<Plus className="size-4" />} onClick={() => (setForm(EMPTY_FORM), setErrors({}), setAdding(true))}>
              Add user
            </Button>
          </>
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
                {filtered.map((u) => {
                  const name = displayName(u)
                  const self = u.id === me.id
                  const ledTeam = leads.get(u.id)
                  const kind = adminRowKind(u, me.id)
                  const locked = self || ledTeam !== undefined
                  const lockReason = self ? 'You cannot change your own access' : `Leads ${ledTeam}: give the team another ED first`
                  return (
                    <tr key={u.id} className={u.isActive ? '' : 'bg-slate-50/70'}>
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-3">
                          <span className={`grid size-8 shrink-0 place-items-center rounded-full text-xs font-semibold ${u.isActive ? 'bg-brand-100 text-brand-700' : 'bg-slate-200 text-slate-500'}`}>
                            {initials(name)}
                          </span>
                          <div className="min-w-0">
                            <p className={`font-medium ${u.isActive ? 'text-slate-900' : 'text-slate-500'}`}>
                              {name}
                              {self && <span className="ml-1.5 text-xs font-normal text-slate-400">(you)</span>}
                            </p>
                            <p className="text-xs text-slate-500">
                              {u.email}
                              {u.googleLinked ? '' : ' · not signed in yet'}
                            </p>
                          </div>
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        {kind === 'not-admin' ? (
                          <Select
                            aria-label={`Role for ${name}`}
                            value={u.role}
                            disabled={locked}
                            title={locked ? lockReason : undefined}
                            onChange={(e) => change(u, { role: e.target.value as Role })}
                            className="h-9 w-28"
                          >
                            {NON_ADMIN_ROLES.map((r) => (
                              <option key={r} value={r}>
                                {ROLE_LABEL[r]}
                              </option>
                            ))}
                          </Select>
                        ) : (
                          <span className="inline-flex items-center gap-1.5 text-slate-700" title={ADMIN_LOCK_REASON[kind]}>
                            <Lock className="size-3.5 text-slate-400" aria-hidden="true" />
                            {ROLE_LABEL.admin}
                            <span className="sr-only">. {ADMIN_LOCK_REASON[kind]}</span>
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3">
                        {u.role === 'member' ? (
                          <Select aria-label={`Team for ${name}`} value={u.teamId ?? ''} onChange={(e) => change(u, { teamId: e.target.value || null })} className="h-9 w-36">
                            <option value="">No team</option>
                            {teams.data?.map((t) => (
                              <option key={t.id} value={t.id}>
                                {t.name}
                              </option>
                            ))}
                          </Select>
                        ) : u.role === 'ed' && u.teamId ? (
                          <span className="text-slate-600" title="Change a team's ED on the Teams page">
                            {teamName.get(u.teamId) ?? 'Team'} (ED)
                          </span>
                        ) : (
                          <span className="text-slate-400">—</span>
                        )}
                      </td>
                      <td className="px-4 py-3">
                        {kind === 'replaceable' ? (
                          <div className="flex items-center gap-2">
                            <span className="text-xs text-slate-400" title={ADMIN_LOCK_REASON.replaceable}>
                              Active
                            </span>
                            <Button
                              size="sm"
                              variant="secondary"
                              icon={<UserCog className="size-4" />}
                              aria-label={`Replace admin ${name}`}
                              disabled={replacing}
                              onClick={() => openReplace(u)}
                            >
                              Replace…
                            </Button>
                          </div>
                        ) : kind !== 'not-admin' ? (
                          <span className="text-xs text-slate-400" title={ADMIN_LOCK_REASON[kind]}>
                            {u.isActive ? 'Active' : 'Deactivated'}
                          </span>
                        ) : (
                          <div className="flex items-center gap-2">
                            {locked ? (
                              <span className="text-xs text-slate-400" title={lockReason}>
                                {u.isActive ? 'Active' : 'Deactivated'}
                              </span>
                            ) : (
                              <button
                                onClick={() => setToggle(u)}
                                className={`rounded-full px-2.5 py-1 text-xs font-medium ring-1 ring-inset ${
                                  u.isActive ? 'bg-emerald-50 text-emerald-700 ring-emerald-200 hover:bg-emerald-100' : 'bg-slate-100 text-slate-600 ring-slate-200 hover:bg-slate-200'
                                }`}
                              >
                                {u.isActive ? 'Active' : 'Deactivated'}
                              </button>
                            )}
                            <Button size="sm" variant="ghost" icon={<ArrowRightLeft className="size-4" />} aria-label={`Hand over ${name}'s contacts`} onClick={() => { setHandoverDeactivate(false); setHandoverNotice(undefined); setHandoverFrom(u) }}>
                              Hand over
                            </Button>
                          </div>
                        )}
                      </td>
                    </tr>
                  )
                })}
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
          <Field label="Google email" htmlFor="u-email" required error={errors.email} hint="Must be an @svce.ac.in address.">
            <Input id="u-email" type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} invalid={!!errors.email} autoFocus />
          </Field>
          <Field label="Name" htmlFor="u-name" error={errors.name} hint="Optional.">
            <Input id="u-name" value={form.name} maxLength={150} onChange={(e) => setForm({ ...form, name: e.target.value })} invalid={!!errors.name} />
          </Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label="Role"
              htmlFor="u-role"
              hint={form.role === 'ed' ? 'Then make them a team’s ED on the Teams page.' : 'Admins are never added here: HRDB keeps exactly two, changed only with Replace.'}
            >
              <Select id="u-role" value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value as Role })}>
                {NON_ADMIN_ROLES.map((r) => (
                  <option key={r} value={r}>
                    {ROLE_LABEL[r]}
                  </option>
                ))}
              </Select>
            </Field>
            {form.role === 'member' && (
              <Field label="Team" htmlFor="u-team" error={errors.teamId}>
                <Select id="u-team" value={form.teamId} onChange={(e) => setForm({ ...form, teamId: e.target.value })} invalid={!!errors.teamId}>
                  <option value="">No team yet</option>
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

      <TransferDialog
        source={handoverFrom ? { kind: 'handover', from: handoverFrom, deactivate: handoverDeactivate, notice: handoverNotice } : null}
        owners={receivers}
        onClose={() => setHandoverFrom(null)}
        onDone={(r) => {
          toast.success(handoverDoneMessage(r))
          setHandoverFrom(null)
          users.reload()
        }}
      />
      <ReplaceAdminDialog
        key={replaceTarget?.id ?? 'closed'}
        outgoing={replaceTarget}
        candidates={candidates}
        teamName={teamName}
        submitting={replacing}
        error={replaceError}
        onSubmit={(incoming) => replaceTarget && submitReplace(replaceTarget, incoming)}
        onClose={closeReplace}
      />

      <ConfirmDialog
        open={!!toggle}
        danger={toggle?.isActive}
        title={toggle ? `${toggle.isActive ? 'Deactivate' : 'Reactivate'} ${displayName(toggle)}?` : ''}
        message={
          toggle?.isActive
            ? 'They are signed out now and cannot sign in again. Someone who owns contacts (deleted ones included) cannot be deactivated here: use Hand over with "Also deactivate" instead.'
            : 'They will be able to sign in again.'
        }
        confirmLabel={toggle?.isActive ? 'Deactivate' : 'Reactivate'}
        loading={toggling}
        onConfirm={confirmToggle}
        onCancel={() => setToggle(null)}
      />
    </>
  )
}
