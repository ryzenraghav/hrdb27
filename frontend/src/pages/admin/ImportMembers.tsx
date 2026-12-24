import { useRef, useState, type ChangeEvent } from 'react'
import { Link } from 'react-router-dom'
import { ArrowLeft, CheckCircle2, Download, FileUp, Info, RotateCcw, UserPlus } from 'lucide-react'
import { listTeams } from '../../api/teams'
import { commitMemberImport, getMemberImportTemplate, previewMemberImport, type MemberImportFile } from '../../api/users'
import { Button } from '../../components/ui/Button'
import { Card, CardHeader, PageHeader } from '../../components/ui/Card'
import { ConfirmDialog } from '../../components/ui/ConfirmDialog'
import { Field, Select } from '../../components/ui/Field'
import { ErrorState } from '../../components/ui/States'
import { useToast } from '../../components/ui/Toast'
import { useAsync } from '../../hooks/useAsync'
import { MAX_IMPORT_CHARS, MAX_IMPORT_ROWS, downloadCsv } from '../../lib/csv'
import { decodeCsvBytes, encodingNotice } from '../../lib/csvEncoding'
import { commitFailure, confirmLabel, previewSummary, recheckedMessage, rowState, rowsToShow, teamOptionLabel, type RowState } from '../../lib/memberImport'
import type { MemberImportPreview, MemberImportResult } from '../../lib/types'

const STATE_LABEL: Record<RowState, { text: string; cls: string }> = {
  ready: { text: 'Ready', cls: 'bg-emerald-50 text-emerald-700' },
  warning: { text: 'Check', cls: 'bg-amber-50 text-amber-700' },
  error: { text: 'Has errors', cls: 'bg-red-50 text-red-700' },
}

/**
 * Admin: add a team's members from a CSV file (GET/POST /api/users/import...).
 *  1. Choose the team and the file. The server checks every row; nothing is saved.
 *  2. Confirm. Everyone is added, or nobody: one error anywhere keeps the button disabled, and the
 *     server checks it all again before it saves.
 * The import only ever creates members. If the answer to a confirm is lost, the file is checked again,
 * which shows whether the people are now in HRDB; sending it twice cannot add anyone twice.
 */
export default function ImportMembersPage() {
  const toast = useToast()
  const teams = useAsync((signal) => listTeams(signal).then((r) => r.items), [])
  const fileInput = useRef<HTMLInputElement>(null)
  const [teamId, setTeamId] = useState('')
  const [file, setFile] = useState<MemberImportFile | null>(null)
  const [preview, setPreview] = useState<MemberImportPreview | null>(null)
  const [result, setResult] = useState<MemberImportResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [busy, setBusy] = useState<'template' | 'preview' | 'import' | null>(null)
  const [confirming, setConfirming] = useState(false)

  function clearOutcome() {
    setPreview(null)
    setResult(null)
    setError(null)
  }

  function reset() {
    clearOutcome()
    setFile(null)
    setNotice(null)
    setTeamId('')
  }

  async function template() {
    setBusy('template')
    try {
      downloadCsv(await getMemberImportTemplate())
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setBusy(null)
    }
  }

  /** Checks the file for the team. Returns the preview, or null when the file as a whole was refused. */
  async function check(team: string, f: MemberImportFile): Promise<MemberImportPreview | null> {
    clearOutcome()
    setBusy('preview')
    try {
      const p = await previewMemberImport(team, f)
      setPreview(p)
      return p
    } catch (e) {
      setError((e as Error).message)
      return null
    } finally {
      setBusy(null)
    }
  }

  async function onFile(e: ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0]
    if (!f) return
    clearOutcome()
    setFile(null)
    setNotice(null)
    if (!/\.csv$/i.test(f.name)) {
      setError('Choose a .csv file. Save an Excel file or Google Sheet as CSV (UTF-8) first.')
      return
    }
    const decoded = decodeCsvBytes(await f.arrayBuffer())
    // Cleared so that choosing the same file again, after fixing it, is noticed.
    if (fileInput.current) fileInput.current.value = ''
    if (!decoded.ok) {
      setError(decoded.message)
      return
    }
    if (decoded.text.length > MAX_IMPORT_CHARS) {
      setError(`The file is too large. The limit is ${MAX_IMPORT_ROWS.toLocaleString('en-IN')} rows.`)
      return
    }
    const next: MemberImportFile = { csv: decoded.text, fileName: f.name.slice(0, 200) }
    setNotice(encodingNotice(decoded.encoding))
    setFile(next)
    if (teamId) await check(teamId, next)
  }

  async function onTeam(id: string) {
    setTeamId(id)
    clearOutcome()
    if (file && id) await check(id, file)
  }

  async function confirm() {
    if (!file || !preview?.canImport) return
    setBusy('import')
    setError(null)
    try {
      const r = await commitMemberImport(preview.team.id, file, preview.token)
      setResult(r)
      setPreview(null)
      toast.success(`Added ${r.added} member${r.added === 1 ? '' : 's'} to ${r.team.name}`)
    } catch (e) {
      const kind = commitFailure(e)
      if (kind === 'refused') {
        setError((e as Error).message)
      } else {
        setError(recheckedMessage(kind, (e as Error).message, await check(preview.team.id, file)))
      }
    } finally {
      setBusy(null)
      setConfirming(false)
      teams.reload()
    }
  }

  const locked = busy === 'preview' || busy === 'import'

  return (
    <>
      <Link to="/admin/users" className="mb-3 inline-flex items-center gap-1.5 text-sm text-slate-500 hover:text-slate-900">
        <ArrowLeft className="size-4" /> Users
      </Link>
      <PageHeader
        title="Import members"
        subtitle="Add a team's members from a CSV file, one team at a time."
        actions={
          <Button variant="secondary" icon={<Download className="size-4" />} onClick={template} loading={busy === 'template'}>
            Download template
          </Button>
        }
      />

      <div className="grid max-w-5xl gap-6">
        <Card className="p-6">
          <div className="flex gap-3">
            <Info className="mt-0.5 size-5 shrink-0 text-brand-600" />
            <div className="space-y-2 text-sm text-slate-700">
              <p>
                One person per row, with the columns <span className="font-mono text-xs text-slate-600">name, email</span>. Every email must be an
                @svce.ac.in address. You may add a <span className="font-mono text-xs text-slate-600">team</span> column: each row must then name the
                team you choose here.
              </p>
              <p>
                You see every row before anything is saved. If any row has an error, nobody is added. Everyone is added as a member; EDs, admins and
                people already in HRDB are never changed.
              </p>
            </div>
          </div>

          {teams.error ? (
            <ErrorState message={teams.error} onRetry={teams.reload} />
          ) : (
            <div className="mt-5 grid gap-4 sm:grid-cols-2">
              <Field label="Team" htmlFor="member-import-team" required hint="Everyone in the file joins this team.">
                <Select id="member-import-team" value={teamId} disabled={locked || result !== null} onChange={(e) => void onTeam(e.target.value)}>
                  <option value="">{teams.loading && !teams.data ? 'Loading…' : 'Choose…'}</option>
                  {(teams.data ?? []).map((t) => (
                    <option key={t.id} value={t.id}>
                      {teamOptionLabel(t)}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="CSV file" htmlFor="member-import-file" required hint={file ? `Chosen: ${file.fileName}` : undefined}>
                <input
                  ref={fileInput}
                  id="member-import-file"
                  type="file"
                  accept=".csv,text/csv"
                  disabled={locked || result !== null}
                  onChange={(e) => void onFile(e)}
                  className="block w-full text-sm text-slate-600 file:mr-3 file:rounded-lg file:border-0 file:bg-slate-100 file:px-3 file:py-2 file:text-sm file:font-medium"
                />
              </Field>
            </div>
          )}

          {error && (
            <p className="mt-4 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700" role="alert">
              {error}
            </p>
          )}
          {busy === 'preview' && (
            <p className="mt-4 text-sm text-slate-500" role="status">
              Checking the file…
            </p>
          )}
          {file && !teamId && <p className="mt-4 text-sm text-slate-500">Choose the team to check the file.</p>}
        </Card>

        {preview && (
          <Card>
            <CardHeader
              title="Preview: nothing is saved yet"
              subtitle={previewSummary(preview)}
              action={
                <Button className="shrink-0" icon={<UserPlus className="size-4" />} onClick={() => setConfirming(true)} disabled={!preview.canImport || busy !== null}>
                  {confirmLabel(preview)}
                </Button>
              }
            />
            {preview.fileErrors.map((e) => (
              <p key={e.code} className="border-b border-slate-100 bg-red-50 px-5 py-3 text-sm text-red-700">
                {e.message}
              </p>
            ))}
            {notice && (
              <p className="border-b border-slate-100 px-5 py-3 text-sm text-amber-700" role="status">
                {notice}
              </p>
            )}
            {preview.columns.ignored.length > 0 && (
              <p className="border-b border-slate-100 px-5 py-3 text-sm text-amber-700">Columns ignored: {preview.columns.ignored.join(', ')}</p>
            )}
            <div className="max-h-[32rem] overflow-auto">
              <table className="w-full text-left text-sm">
                <thead className="sticky top-0 bg-slate-50 text-xs text-slate-500 uppercase">
                  <tr>
                    <th className="px-4 py-2">Line</th>
                    <th className="px-4 py-2">Name</th>
                    <th className="px-4 py-2">Email</th>
                    <th className="px-4 py-2">Result</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {rowsToShow(preview.rows).map((r) => {
                    const state = STATE_LABEL[rowState(r)]
                    return (
                      <tr key={r.row}>
                        <td className="px-4 py-2 align-top text-slate-500">{r.row}</td>
                        <td className="px-4 py-2 align-top text-slate-900">{r.name ?? '—'}</td>
                        <td className="px-4 py-2 align-top text-slate-600">{r.email ?? '—'}</td>
                        <td className="px-4 py-2 align-top">
                          <span className={`rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap ${state.cls}`}>{state.text}</span>
                          {[...r.errors.map((x) => ({ ...x, cls: 'text-red-700' })), ...r.warnings.map((x) => ({ ...x, cls: 'text-amber-700' }))].map((x) => (
                            <p key={`${x.field}-${x.code}`} className={`mt-1 text-xs ${x.cls}`}>
                              {x.message}
                            </p>
                          ))}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          </Card>
        )}

        {result && (
          <Card>
            <CardHeader
              title={`${result.added} member${result.added === 1 ? '' : 's'} added to ${result.team.name}`}
              subtitle={`The team now has ${result.team.activeMembers} of ${result.team.capacity} members. They can sign in with Google now.`}
              action={
                <Button className="shrink-0" variant="secondary" icon={<RotateCcw className="size-4" />} onClick={reset}>
                  Import another team
                </Button>
              }
            />
            <ul className="divide-y divide-slate-100 text-sm">
              {result.members.map((m) => (
                <li key={m.id} className="flex items-center gap-2 px-5 py-2">
                  <CheckCircle2 className="size-4 shrink-0 text-emerald-500" />
                  <span className="text-slate-900">{m.name}</span>
                  <span className="text-slate-500">{m.email}</span>
                </li>
              ))}
            </ul>
          </Card>
        )}

        {!file && !busy && !error && !result && (
          <p className="flex items-center gap-2 text-sm text-slate-500">
            <FileUp className="size-4" /> Choose a team and a file to see the preview.
          </p>
        )}
      </div>

      <ConfirmDialog
        open={confirming && preview !== null}
        title={preview ? `${confirmLabel(preview)}?` : ''}
        message="They can sign in as soon as they are added. HRDB has no undo and cannot delete people; a mistake is fixed by deactivating someone on the Users page."
        confirmLabel="Add members"
        loading={busy === 'import'}
        onConfirm={confirm}
        onCancel={() => setConfirming(false)}
      />
    </>
  )
}
