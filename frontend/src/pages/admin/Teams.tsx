import { useState } from 'react'
import { Pencil, Plus, Users } from 'lucide-react'
import { isApiError } from '../../api/http'
import { createTeam, listTeams, updateTeam } from '../../api/teams'
import { listAllUsers } from '../../api/users'
import { Button } from '../../components/ui/Button'
import { Card, PageHeader } from '../../components/ui/Card'
import { Field, Input, Select } from '../../components/ui/Field'
import { Modal } from '../../components/ui/Modal'
import { EmptyState, ErrorState, Spinner } from '../../components/ui/States'
import { useToast } from '../../components/ui/Toast'
import { useAsync } from '../../hooks/useAsync'
import { displayName } from '../../lib/format'
import type { Team, TeamPatch } from '../../lib/types'

/**
 * Admin: teams (GET/POST /api/teams, PATCH /api/teams/:id). Every team has exactly one ED, who
 * must be an active user with the ED role and lead no other team. Teams are never deleted.
 */
export default function TeamsPage() {
  const toast = useToast()
  const teams = useAsync((signal) => listTeams(signal).then((r) => r.items), [])
  const users = useAsync((signal) => listAllUsers({ role: 'ed', isActive: true }, signal), [])
  const [editing, setEditing] = useState<Team | 'new' | null>(null)
  const [name, setName] = useState('')
  const [edId, setEdId] = useState('')
  const [errors, setErrors] = useState<{ name?: string; edId?: string }>({})
  const [saving, setSaving] = useState(false)

  function open(t: Team | 'new') {
    setEditing(t)
    setName(t === 'new' ? '' : t.name)
    setEdId(t === 'new' ? '' : (t.ed.id ?? ''))
    setErrors({})
  }

  // EDs who lead no team yet, plus the edited team's current ED.
  const leading = new Set((teams.data ?? []).map((t) => t.ed.id))
  const current = editing && editing !== 'new' ? editing.ed.id : null
  const edCandidates = (users.data ?? []).filter((u) => !leading.has(u.id) || u.id === current)

  async function save() {
    if (!editing) return
    if (!name.trim() || !edId) {
      setErrors({ name: name.trim() ? undefined : 'Enter a team name', edId: edId ? undefined : 'Choose the team’s ED' })
      return
    }
    setSaving(true)
    try {
      if (editing === 'new') {
        await createTeam({ name: name.trim(), edId })
      } else {
        const patch: TeamPatch = {}
        if (name.trim() !== editing.name) patch.name = name.trim()
        if (edId !== editing.ed.id) patch.edId = edId
        if (Object.keys(patch).length > 0) await updateTeam(editing.id, patch)
      }
      toast.success(editing === 'new' ? 'Team created' : 'Team updated')
      setEditing(null)
      teams.reload()
      users.reload()
    } catch (e) {
      if (isApiError(e) && e.fieldErrors) setErrors(e.fieldErrors)
      else if (isApiError(e) && e.code === 'team_name_taken') setErrors({ name: e.message })
      else if (isApiError(e) && (e.code === 'ed_already_assigned' || e.code === 'invalid_team_ed')) setErrors({ edId: e.message })
      else toast.error((e as Error).message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <>
      <PageHeader
        title="Teams"
        subtitle="Each team has one ED. A contact's team comes from whoever owns it."
        actions={
          <Button icon={<Plus className="size-4" />} onClick={() => open('new')}>
            New team
          </Button>
        }
      />

      {teams.error ? (
        <Card>
          <ErrorState message={teams.error} onRetry={teams.reload} />
        </Card>
      ) : teams.loading && !teams.data ? (
        <Spinner />
      ) : teams.data!.length === 0 ? (
        <Card>
          <EmptyState title="No teams yet" action={<Button onClick={() => open('new')}>Create the first team</Button>} />
        </Card>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {teams.data!.map((t) => (
            <Card key={t.id} className="p-5">
              <div className="flex items-start justify-between">
                <div>
                  <h2 className="font-semibold text-slate-900">{t.name}</h2>
                  <p className="mt-1 text-sm text-slate-500">ED: {t.ed.label}</p>
                </div>
                <button onClick={() => open(t)} className="rounded-lg p-2 text-slate-400 hover:bg-slate-100 hover:text-slate-700" aria-label={`Edit ${t.name}`}>
                  <Pencil className="size-4" />
                </button>
              </div>
              <p className="mt-4 inline-flex items-center gap-1.5 text-sm text-slate-600">
                <Users className="size-4 text-slate-400" /> {t.activeMembers ?? 0} active member{t.activeMembers === 1 ? '' : 's'}
              </p>
            </Card>
          ))}
        </div>
      )}

      <Modal
        open={!!editing}
        onClose={() => setEditing(null)}
        title={editing === 'new' ? 'New team' : 'Edit team'}
        footer={
          <>
            <Button variant="secondary" onClick={() => setEditing(null)}>
              Cancel
            </Button>
            <Button onClick={save} loading={saving}>
              Save
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          <Field label="Team name" htmlFor="t-name" required error={errors.name}>
            <Input id="t-name" value={name} maxLength={100} onChange={(e) => (setName(e.target.value), setErrors((x) => ({ ...x, name: undefined })))} invalid={!!errors.name} autoFocus />
          </Field>
          <Field
            label="ED"
            htmlFor="t-ed"
            required
            error={errors.edId}
            hint={edCandidates.length === 0 && !users.loading ? 'No free ED. Give someone the ED role on the Users page first.' : 'An active ED who leads no other team. The previous ED leaves the team.'}
          >
            <Select id="t-ed" value={edId} onChange={(e) => (setEdId(e.target.value), setErrors((x) => ({ ...x, edId: undefined })))} invalid={!!errors.edId}>
              <option value="">Choose…</option>
              {edCandidates.map((u) => (
                <option key={u.id} value={u.id}>
                  {displayName(u)}
                </option>
              ))}
            </Select>
          </Field>
        </div>
      </Modal>
    </>
  )
}
