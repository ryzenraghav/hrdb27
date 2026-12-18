import { useState } from 'react'
import { ArrowRightLeft } from 'lucide-react'
import { commitTransfer, previewTransfer } from '../../api/contacts'
import { isApiError } from '../../api/http'
import { displayName } from '../../lib/format'
import { movableTotal, moveLabel } from '../../lib/handover'
import type { TransferPreview, TransferRequest, TransferResult, User } from '../../lib/types'
import { Button } from '../ui/Button'
import { Field, Select, Textarea } from '../ui/Field'
import { Modal } from '../ui/Modal'
import { Spinner } from '../ui/States'
import { StatusBadge } from './StatusBadge'

/**
 * `deactivate` preselects "Also deactivate" (Q-15: the Users page opens it after a refused
 * deactivation); `notice` explains why the dialog opened (BV-04: shown inside the dialog, not in a toast).
 */
type Source = { kind: 'selected'; contactIds: string[] } | { kind: 'handover'; from: User; deactivate?: boolean; notice?: string }

/**
 * Stage 4: move several contacts to one new owner, in two steps.
 *  1. Choose the new owner; the backend previews exactly which contacts move (nothing changes).
 *  2. Confirm (with a reason when required: a handover, or any move to another team, Q-13). The
 *     move is all or nothing; if any contact changed since the preview, nothing moves and the
 *     preview is refreshed (Q-14b). Status and follow-up dates stay as they are (Q-14).
 * A handover (admin) moves ALL of one person's contacts and can deactivate them in the same step
 * (Q-15).
 */
interface Props {
  source: Source | null
  /** Who may receive (lib/permissions.ts assignableOwners). */
  owners: User[]
  onClose: () => void
  onDone: (result: TransferResult) => void
}

/** Keyed by what is being moved, so each opening starts with no owner, preview or reason. */
export function TransferDialog(props: Props) {
  const s = props.source
  const key = s === null ? '' : s.kind === 'handover' ? `h:${s.from.id}` : `s:${s.contactIds.join(',')}`
  return <TransferForm key={key} {...props} />
}

function TransferForm({ source, owners, onClose, onDone }: Props) {
  const [toOwnerId, setToOwnerId] = useState('')
  const [preview, setPreview] = useState<TransferPreview | null>(null)
  const [loading, setLoading] = useState(false)
  const [reason, setReason] = useState('')
  const [deactivate, setDeactivate] = useState(source?.kind === 'handover' && source.deactivate === true)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const open = source !== null

  const request = (to: string): TransferRequest | null =>
    source === null || !to
      ? null
      : source.kind === 'selected'
        ? { kind: 'selected', contactIds: source.contactIds, toOwnerId: to }
        : { kind: 'handover', fromOwnerId: source.from.id, toOwnerId: to }

  /** `keepMessage` stays visible above the new preview (BV-01: why the preview was refreshed). */
  async function loadPreview(to: string, keepMessage: string | null = null) {
    setToOwnerId(to)
    setPreview(null)
    setError(keepMessage)
    const r = request(to)
    if (!r) return
    setLoading(true)
    try {
      setPreview(await previewTransfer(r))
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setLoading(false)
    }
  }

  async function confirm() {
    const r = request(toOwnerId)
    if (!r || !preview) return
    setBusy(true)
    setError(null)
    try {
      const result = await commitTransfer(r, preview.token, { reason: reason.trim() || undefined, deactivateFrom: deactivate })
      onDone(result)
    } catch (e) {
      const message = (e as Error).message
      // BV-01: nothing moved; refresh the preview and keep saying why, so the user reviews it again.
      if (isApiError(e) && e.code === 'transfer_stale') void loadPreview(toOwnerId, `${message} Check the refreshed list below, then confirm again.`)
      else setError(message)
    } finally {
      setBusy(false)
    }
  }

  const choices = source?.kind === 'handover' ? owners.filter((u) => u.id !== source.from.id) : owners
  const reasonOk = !preview?.reasonRequired || (reason.trim().length >= 3 && reason.trim().length <= 500)
  const title = source?.kind === 'handover' ? `Hand over ${displayName(source.from)}'s contacts` : 'Transfer contacts'

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      title={title}
      description={
        source?.kind === 'handover'
          ? 'Every contact they own moves to one person, with its status, follow-up date and history.'
          : `${source?.kind === 'selected' ? source.contactIds.length : 0} selected. They keep their status, follow-up date and history.`
      }
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button icon={<ArrowRightLeft className="size-4" />} onClick={confirm} loading={busy} disabled={!preview || movableTotal(preview) === 0 || !reasonOk}>
            {preview ? moveLabel(preview.count, preview.deletedCount) : 'Move'}
          </Button>
        </>
      }
    >
      <div className="space-y-4 text-sm">
        {source?.kind === 'handover' && source.notice && (
          <p className="rounded-lg bg-amber-50 px-3 py-2 text-amber-800" role="status">
            {source.notice}
          </p>
        )}
        <Field label="New owner" htmlFor="transfer-to" required>
          <Select id="transfer-to" value={toOwnerId} onChange={(e) => void loadPreview(e.target.value)}>
            <option value="">Choose…</option>
            {choices.map((u) => (
              <option key={u.id} value={u.id}>
                {displayName(u)}
                {u.role === 'ed' ? ' (ED)' : ''}
              </option>
            ))}
          </Select>
        </Field>

        {error && (
          <p className="rounded-lg bg-red-50 px-3 py-2 text-red-700" role="alert">
            {error}
          </p>
        )}
        {loading && <Spinner label="Checking the contacts…" />}

        {preview && (
          <>
            <div className="rounded-lg bg-slate-50 px-3 py-2 text-slate-700">
              <span className="font-medium">{preview.count}</span> contact{preview.count === 1 ? '' : 's'} will move to{' '}
              <span className="font-medium">{preview.to.name}</span>
              {preview.to.teamName ? ` (${preview.to.teamName})` : ''}.
              {preview.crossTeam && <span className="ml-1 font-medium text-amber-700">Some move to another team.</span>}
              {preview.deletedCount > 0 && (
                <span className="mt-1 block text-slate-600">
                  {preview.deletedCount} deleted contact{preview.deletedCount === 1 ? '' : 's'} also move{preview.deletedCount === 1 ? 's' : ''}, so a later restore
                  goes to the new owner.
                </span>
              )}
            </div>
            <div className="max-h-64 overflow-y-auto rounded-lg ring-1 ring-slate-200">
              <table className="w-full text-left">
                <thead className="sticky top-0 bg-slate-50 text-xs text-slate-500 uppercase">
                  <tr>
                    <th className="px-3 py-2">HR name</th>
                    <th className="px-3 py-2">Company</th>
                    <th className="px-3 py-2">Owner now</th>
                    <th className="px-3 py-2">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {preview.contacts.map((c) => (
                    <tr key={c.id}>
                      <td className="px-3 py-2 text-slate-900">{c.hrName}</td>
                      <td className="px-3 py-2 text-slate-600">{c.company}</td>
                      <td className="px-3 py-2 text-slate-600">
                        {c.owner?.name ?? '—'}
                        {c.teamName ? <span className="text-slate-400"> · {c.teamName}</span> : null}
                      </td>
                      <td className="px-3 py-2">
                        <StatusBadge status={c.status} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <Field
              label="Reason"
              htmlFor="transfer-reason"
              required={preview.reasonRequired}
              hint={preview.reasonRequired ? 'Required for a handover or a move to another team (3 to 500 characters).' : 'Optional. Kept in the audit log.'}
            >
              <Textarea id="transfer-reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} />
            </Field>
            {source?.kind === 'handover' && (
              <label className="flex items-start gap-2 text-slate-700">
                <input type="checkbox" className="mt-0.5" checked={deactivate} onChange={(e) => setDeactivate(e.target.checked)} />
                <span>
                  Also deactivate {displayName(source.from)} (signs them out). If they cannot be deactivated (for example, a team&apos;s ED), nothing
                  moves.
                </span>
              </label>
            )}
          </>
        )}
      </div>
    </Modal>
  )
}
