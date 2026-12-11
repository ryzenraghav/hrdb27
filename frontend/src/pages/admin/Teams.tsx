import { useState } from 'react'
import { Pencil, Plus, Users } from 'lucide-react'
import { ApiError } from '../../api/mockDb'
import { createTeam, listTeams, listUsers, updateTeam, type TeamWithEd } from '../../api/teams'
import { Button } from '../../components/ui/Button'
import { Card, PageHeader } from '../../components/ui/Card'
import { Field, Input, Select } from '../../components/ui/Field'
import { Modal } from '../../components/ui/Modal'
import { EmptyState, ErrorState, Spinner } from '../../components/ui/States'
import { useToast } from '../../components/ui/Toast'
import { useAsync } from '../../hooks/useAsync'

export default function TeamsPage() {
  const toast = useToast()
  const teams = useAsync(() => listTeams(), [])
  const users = useAsync(() => listUsers(), [])
  const [editing, setEditing] = useState<TeamWithEd | 'new' | null>(null)
  const [name, setName] = useState('')
  const [edId, setEdId] = useState('')
  const [error, setError] = useState<string>()
  const [saving, setSaving] = useState(false)

  function open(t: TeamWithEd | 'new') {
    setEditing(t)
    setName(t === 'new' ? '' : t.name)
    setEdId(t === 'new' ? '' : (t.ed_id ?? ''))
    setError(undefined)
  }

  async function save() {
    setSaving(true)
    try {
      if (editing === 'new') await createTeam(name, edId || null)
      else await updateTeam(editing!.id, { name, ed_id: edId || null })
      toast.success(editing === 'new' ? 'Team created' : 'Team updated')
      setEditing(null)
      teams.reload()
      users.reload()
    } catch (e) {
      if (e instanceof ApiError && e.fieldErrors?.name) setError(e.fieldErrors.name)
      else toast.error((e as Error).message)
    } finally {
      setSaving(false)
    }
  }

  const edCandidates = (users.data ?? []).filter((u) => u.is_active && u.role !== 'admin')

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
                  <p className="mt-1 text-sm text-slate-500">ED: {t.ed_name ?? <span className="text-amber-600">not assigned</span>}</p>
                </div>
                <button onClick={() => open(t)} className="rounded-lg p-2 text-slate-400 hover:bg-slate-100 hover:text-slate-700" aria-label={`Edit ${t.name}`}>
                  <Pencil className="size-4" />
                </button>
              </div>
              <p className="mt-4 inline-flex items-center gap-1.5 text-sm text-slate-600">
                <Users className="size-4 text-slate-400" /> {t.member_count} people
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
          <Field label="Team name" htmlFor="t-name" required error={error}>
            <Input id="t-name" value={name} onChange={(e) => (setName(e.target.value), setError(undefined))} invalid={!!error} autoFocus />
          </Field>
          <Field label="ED" htmlFor="t-ed" hint="The chosen person becomes this team's ED.">
            <Select id="t-ed" value={edId} onChange={(e) => setEdId(e.target.value)}>
              <option value="">No ED yet</option>
              {edCandidates.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.name}
                  {u.team_name ? ` · ${u.team_name}` : ''}
                </option>
              ))}
            </Select>
          </Field>
        </div>
      </Modal>
    </>
  )
}
