import { useRef, useState, type ChangeEvent } from 'react'
import { CheckCircle2, Download, FileUp, Info, RotateCcw, Upload as UploadIcon } from 'lucide-react'
import { commitImport, getImportTemplate, newImportKey, previewImport, type ImportFile } from '../api/contacts'
import { isApiError } from '../api/http'
import { Button } from '../components/ui/Button'
import { Card, CardHeader, PageHeader } from '../components/ui/Card'
import { Field, Select } from '../components/ui/Field'
import { useToast } from '../components/ui/Toast'
import { useCurrentUser } from '../context/AuthContext'
import { useAssignableOwners } from '../hooks/useAssignableOwners'
import { MAX_IMPORT_CHARS, MAX_IMPORT_ROWS, UPLOAD_COLUMNS, downloadCsv } from '../lib/csv'
import { decodeCsvBytes, encodingNotice } from '../lib/csvEncoding'
import { displayName } from '../lib/format'
import { formatIndianPhone } from '../lib/phone'
import type { ImportPreview, ImportResult, ImportRowStatus } from '../lib/types'

const STATUS_LABEL: Record<ImportRowStatus, { text: string; cls: string }> = {
  new: { text: 'Will be added', cls: 'bg-emerald-50 text-emerald-700' },
  invalid: { text: 'Has errors', cls: 'bg-red-50 text-red-700' },
  duplicate_in_file: { text: 'Repeated in file', cls: 'bg-amber-50 text-amber-700' },
  already_in_hrdb: { text: 'Already in HRDB', cls: 'bg-slate-100 text-slate-600' },
}

/**
 * Stage 4: import contacts from a CSV file.
 *  1. Choose the file (and, for an ED or admin, the member it is for). The server checks every row
 *     and shows what would happen; nothing is saved yet.
 *  2. Confirm. The valid, new rows are added; the rest are skipped and listed (partial import,
 *     Q-25). If the file or HRDB changed since the preview, nothing is imported: preview again.
 * The confirm button sends an import key made once per preview, so a retry after a lost response
 * returns the first result instead of importing twice. Excel and Google Sheets: save as CSV first.
 * The file's bytes are decoded by lib/csvEncoding (UTF-8, UTF-16 with a mark, or Excel's Windows-1252);
 * a file that cannot be read safely is refused before anything is sent (QA-01).
 */
export default function UploadPage() {
  const me = useCurrentUser()
  const toast = useToast()
  const owners = useAssignableOwners()
  const fileInput = useRef<HTMLInputElement>(null)
  const [forMemberId, setForMemberId] = useState('')
  const [file, setFile] = useState<ImportFile | null>(null)
  const [preview, setPreview] = useState<ImportPreview | null>(null)
  const [result, setResult] = useState<ImportResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [busy, setBusy] = useState<'template' | 'preview' | 'import' | null>(null)
  const importKey = useRef<string | null>(null)
  const needsRecipient = me.role !== 'member'

  function reset() {
    setFile(null)
    setPreview(null)
    setResult(null)
    setError(null)
    setNotice(null)
    importKey.current = null
    if (fileInput.current) fileInput.current.value = ''
  }

  async function template() {
    setBusy('template')
    try {
      downloadCsv(await getImportTemplate())
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setBusy(null)
    }
  }

  async function runPreview(next: ImportFile) {
    setPreview(null)
    setResult(null)
    setError(null)
    importKey.current = null
    setBusy('preview')
    try {
      const p = await previewImport(next)
      setPreview(p)
      importKey.current = newImportKey()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(null)
    }
  }

  async function onFile(e: ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0]
    if (!f) return
    if (!/\.csv$/i.test(f.name)) {
      setError('Choose a .csv file. Save an Excel file or Google Sheet as CSV (UTF-8) first.')
      return
    }
    setNotice(null)
    // Not f.text(): that decodes as UTF-8 and silently turns every other letter into "�" (QA-01).
    const decoded = decodeCsvBytes(await f.arrayBuffer())
    if (!decoded.ok) {
      setFile(null)
      setPreview(null)
      setResult(null)
      setError(decoded.message)
      return
    }
    const csv = decoded.text
    if (csv.length > MAX_IMPORT_CHARS) {
      setError(`The file is too large. Split it into files of at most ${MAX_IMPORT_ROWS.toLocaleString('en-IN')} rows.`)
      return
    }
    const next: ImportFile = { csv, fileName: f.name.slice(0, 200), forMemberId: needsRecipient ? forMemberId : undefined }
    setNotice(encodingNotice(decoded.encoding))
    setFile(next)
    if (!needsRecipient || forMemberId) await runPreview(next)
  }

  async function onRecipient(id: string) {
    setForMemberId(id)
    if (file && id) await runPreview({ ...file, forMemberId: id })
  }

  async function confirm() {
    if (!file || !preview || !importKey.current) return
    setBusy('import')
    setError(null)
    try {
      const r = await commitImport({ ...file, forMemberId: needsRecipient ? forMemberId : undefined }, preview.token, importKey.current)
      setResult(r)
      setPreview(null)
      toast.success(r.replayed ? 'This import was already done' : `Added ${r.rowsAdded} contact${r.rowsAdded === 1 ? '' : 's'}`)
    } catch (e) {
      setError((e as Error).message)
      // The file or HRDB changed since the preview: show the new preview (a new key comes with it).
      if (isApiError(e) && e.code === 'import_changed') await runPreview({ ...file, forMemberId: needsRecipient ? forMemberId : undefined })
    } finally {
      setBusy(null)
    }
  }

  const shown = result ?? preview
  const rows = shown?.rows ?? []
  const problems = rows.filter((r) => r.status !== 'new')

  return (
    <>
      <PageHeader
        title="Upload contacts"
        subtitle="Add many HR contacts at once from a CSV file."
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
                One contact per row, with these columns: <span className="font-mono text-xs text-slate-600">{UPLOAD_COLUMNS.join(', ')}</span>. hr_name,
                phone and company are required. Use Online or Offline for interview_mode, None, Own or Required for transport, and Yes or No for
                internship. Up to {MAX_IMPORT_ROWS.toLocaleString('en-IN')} rows per file.
              </p>
              <p>
                You see every row&apos;s result before anything is saved. Rows with errors, rows repeated in the file and numbers or emails already in
                HRDB are skipped; the rest are added. Excel: save as CSV UTF-8 (Comma delimited). Google Sheets: use File → Download → CSV.
              </p>
            </div>
          </div>

          <div className="mt-5 grid gap-4 sm:grid-cols-2">
            {needsRecipient && (
              <Field label="For member" htmlFor="import-for" required hint={me.role === 'ed' ? 'An active member of your team.' : 'An active member or ED.'}>
                <Select id="import-for" value={forMemberId} onChange={(e) => void onRecipient(e.target.value)}>
                  <option value="">{owners.loading ? 'Loading…' : 'Choose…'}</option>
                  {(owners.data ?? []).map((u) => (
                    <option key={u.id} value={u.id}>
                      {displayName(u)}
                      {u.role === 'ed' ? ' (ED)' : ''}
                    </option>
                  ))}
                </Select>
              </Field>
            )}
            <Field label="CSV file" htmlFor="import-file" required>
              <input
                ref={fileInput}
                id="import-file"
                type="file"
                accept=".csv,text/csv"
                onChange={(e) => void onFile(e)}
                className="block w-full text-sm text-slate-600 file:mr-3 file:rounded-lg file:border-0 file:bg-slate-100 file:px-3 file:py-2 file:text-sm file:font-medium"
              />
            </Field>
          </div>

          {error && (
            <p className="mt-4 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700" role="alert">
              {error}
            </p>
          )}
          {busy === 'preview' && <p className="mt-4 text-sm text-slate-500">Checking the file…</p>}
        </Card>

        {shown && (
          <Card>
            <CardHeader
              title={result ? (result.replayed ? 'Already imported' : 'Import finished') : 'Preview: nothing is saved yet'}
              subtitle={
                result
                  ? `${result.rowsAdded} added, ${result.rowsSkipped} skipped of ${result.rowsTotal} rows.`
                  : preview
                    ? `${preview.totals.new} of ${preview.totals.rows} rows will be added. ${preview.totals.invalid} with errors, ${preview.totals.duplicateInFile} repeated in the file, ${preview.totals.alreadyInHrdb} already in HRDB.`
                    : undefined
              }
              action={
                result ? (
                  <Button variant="secondary" icon={<RotateCcw className="size-4" />} onClick={reset}>
                    Upload another
                  </Button>
                ) : (
                  <Button icon={<UploadIcon className="size-4" />} onClick={confirm} loading={busy === 'import'} disabled={!preview || preview.totals.new === 0}>
                    {preview ? `Add ${preview.totals.new} contact${preview.totals.new === 1 ? '' : 's'}` : 'Add'}
                  </Button>
                )
              }
            />
            {notice && (
              <p className="border-b border-slate-100 px-5 py-3 text-sm text-amber-700" role="status">
                {notice}
              </p>
            )}
            {preview && preview.columns.ignored.length > 0 && (
              <p className="border-b border-slate-100 px-5 py-3 text-sm text-amber-700">Columns ignored: {preview.columns.ignored.join(', ')}</p>
            )}
            {result?.replayed && (
              <p className="flex items-center gap-2 px-5 py-4 text-sm text-slate-600">
                <CheckCircle2 className="size-4 text-emerald-500" /> This file was already imported with this confirmation; nothing was added again.
              </p>
            )}
            {rows.length > 0 && (
              <div className="max-h-[28rem] overflow-auto">
                <table className="w-full text-left text-sm">
                  <thead className="sticky top-0 bg-slate-50 text-xs text-slate-500 uppercase">
                    <tr>
                      <th className="px-4 py-2">Line</th>
                      <th className="px-4 py-2">HR name</th>
                      <th className="px-4 py-2">Company</th>
                      <th className="px-4 py-2">Phone</th>
                      <th className="px-4 py-2">Result</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {(problems.length > 0 ? [...problems, ...rows.filter((r) => r.status === 'new')] : rows).map((r) => (
                      <tr key={r.row}>
                        <td className="px-4 py-2 text-slate-500">{r.row}</td>
                        <td className="px-4 py-2 text-slate-900">{r.hrName ?? '—'}</td>
                        <td className="px-4 py-2 text-slate-600">{r.company ?? '—'}</td>
                        <td className="px-4 py-2 whitespace-nowrap text-slate-600">{r.phone ? formatIndianPhone(r.phone) : '—'}</td>
                        <td className="px-4 py-2">
                          <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${STATUS_LABEL[r.status].cls}`}>{STATUS_LABEL[r.status].text}</span>
                          {r.duplicateOfRow !== null && <span className="ml-2 text-xs text-slate-500">same as line {r.duplicateOfRow}</span>}
                          {r.errors.length > 0 && (
                            <ul className="mt-1 space-y-0.5 text-xs text-red-700">
                              {r.errors.map((err, i) => (
                                <li key={i}>
                                  {err.field ? <span className="font-mono">{err.field}</span> : null}
                                  {err.field ? ': ' : ''}
                                  {err.message}
                                </li>
                              ))}
                            </ul>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        )}

        {!shown && !busy && !error && (
          <p className="flex items-center gap-2 text-sm text-slate-500">
            <FileUp className="size-4" /> Choose a file to see its preview.
          </p>
        )}
      </div>
    </>
  )
}
