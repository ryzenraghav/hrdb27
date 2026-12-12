import { useId, useState } from 'react'
import { ArrowDown } from 'lucide-react'
import { Button } from '../ui/Button'
import { Field, Select } from '../ui/Field'
import { Modal } from '../ui/Modal'
import { ROLE_LABEL } from '../../lib/constants'
import { displayName, initials } from '../../lib/format'
import type { User } from '../../lib/types'

interface Props {
  /** The admin being replaced; the dialog is open while this is set. */
  outgoing: User | null
  /** Who may become an admin (replacementCandidates in lib/adminReplacement.ts). */
  candidates: User[]
  teamName: ReadonlyMap<string, string>
  submitting: boolean
  error: string | null
  onSubmit: (incoming: User) => void
  onClose: () => void
}

/**
 * Q-18: swap the other admin for a new one, in one confirmed step (POST /api/admin-replacements).
 * The page owns the request (and its no-double-submit guard); this dialog only collects the choice
 * and the explicit confirmation, and shows the outcome it is given.
 */
export function ReplaceAdminDialog({ outgoing, candidates, teamName, submitting, error, onSubmit, onClose }: Props) {
  const ids = useId()
  const [selectedId, setSelectedId] = useState('')
  const [understood, setUnderstood] = useState(false)
  const incoming = candidates.find((u) => u.id === selectedId) ?? null
  const outName = outgoing ? displayName(outgoing) : ''
  const inName = incoming ? displayName(incoming) : 'the new admin'
  const incomingTeam = incoming?.teamId ? teamName.get(incoming.teamId) : undefined
  const canSubmit = !!outgoing && !!incoming && understood && !submitting

  return (
    <Modal
      open={!!outgoing}
      onClose={onClose}
      title="Replace an admin"
      description="HRDB always has exactly two admins. One replaces the other in a single step."
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={submitting}>
            Cancel
          </Button>
          <Button variant="danger" loading={submitting} disabled={!canSubmit} onClick={() => incoming && canSubmit && onSubmit(incoming)}>
            {submitting ? 'Replacing…' : 'Replace admin'}
          </Button>
        </>
      }
    >
      {outgoing && (
        <div className="space-y-4">
          <Person label="Outgoing admin" user={outgoing} detail="Loses admin access" tone="out" />

          {candidates.length === 0 ? (
            <p className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900" role="status">
              Nobody can become an admin right now. The new admin must be an active member, or an active ED who does not lead a team.
            </p>
          ) : (
            <Field label="New admin" htmlFor={`${ids}-incoming`} required hint="Active members, and EDs who do not lead a team.">
              <Select
                id={`${ids}-incoming`}
                value={selectedId}
                disabled={submitting}
                onChange={(e) => (setSelectedId(e.target.value), setUnderstood(false))}
              >
                <option value="">Choose a person…</option>
                {candidates.map((u) => (
                  <option key={u.id} value={u.id}>
                    {displayName(u)} · {u.email} · {ROLE_LABEL[u.role]}
                    {u.teamId && teamName.get(u.teamId) ? ` · ${teamName.get(u.teamId)}` : ''}
                  </option>
                ))}
              </Select>
            </Field>
          )}

          {incoming && (
            <>
              <div className="flex justify-center text-slate-400" aria-hidden="true">
                <ArrowDown className="size-4" />
              </div>
              <Person label="Incoming admin" user={incoming} detail="Becomes an admin" tone="in" />
            </>
          )}

          <div className="rounded-xl border border-slate-200 bg-slate-50 p-3 text-sm text-slate-700">
            <p className="font-medium text-slate-900">When you confirm, both changes happen together:</p>
            <ul className="mt-1.5 list-disc space-y-1 pl-5">
              <li>
                <strong>{inName}</strong> becomes an admin with no team
                {incomingTeam ? ` (they leave ${incomingTeam})` : ''}.
              </li>
              <li>
                <strong>{outName}</strong> loses admin access at once: their account is deactivated and they are signed out everywhere.
              </li>
            </ul>
            <p className="mt-2 text-slate-600">
              If anything fails, neither change is saved and both current admins stay as they are.
            </p>
          </div>

          <label className={`flex items-start gap-2.5 text-sm ${incoming ? 'text-slate-700' : 'text-slate-400'}`}>
            <input
              type="checkbox"
              aria-labelledby={`${ids}-understood`}
              className="mt-0.5 size-4 rounded border-slate-300 accent-red-600"
              checked={understood}
              disabled={!incoming || submitting}
              onChange={(e) => setUnderstood(e.target.checked)}
            />
            <span id={`${ids}-understood`}>
              I understand that <strong>{outName}</strong> will lose admin access and <strong>{inName}</strong> will become an admin.
            </span>
          </label>

          {error && (
            <div className="rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-800" role="alert">
              {error}
            </div>
          )}
        </div>
      )}
    </Modal>
  )
}

function Person({ label, user, detail, tone }: { label: string; user: User; detail: string; tone: 'in' | 'out' }) {
  const name = displayName(user)
  return (
    <div className={`flex items-center gap-3 rounded-xl border p-3 ${tone === 'out' ? 'border-red-200 bg-red-50/60' : 'border-emerald-200 bg-emerald-50/60'}`}>
      <span className="grid size-9 shrink-0 place-items-center rounded-full bg-white text-xs font-semibold text-slate-700 ring-1 ring-slate-200">
        {initials(name)}
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-xs font-medium tracking-wide text-slate-500 uppercase">{label}</p>
        <p className="truncate font-medium text-slate-900">{name}</p>
        <p className="truncate text-xs text-slate-500">
          {user.email} · {ROLE_LABEL[user.role]}
        </p>
      </div>
      <span className={`shrink-0 text-xs font-medium ${tone === 'out' ? 'text-red-700' : 'text-emerald-700'}`}>{detail}</span>
    </div>
  )
}
