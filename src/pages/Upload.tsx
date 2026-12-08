import { useMemo, useRef, useState, type DragEvent } from 'react'
import { Link } from 'react-router-dom'
import { CheckCircle2, Download, FileSpreadsheet, Link2, UploadCloud } from 'lucide-react'
import { listAssignableUsers } from '../api/teams'
import { commitUpload, fetchGoogleSheetCsv, previewUpload, rowToInput } from '../api/uploads'
import { Button } from '../components/ui/Button'
import { Card, CardHeader, PageHeader } from '../components/ui/Card'
import { Field, Input, Select } from '../components/ui/Field'
import { useToast } from '../components/ui/Toast'
import { useProfile } from '../context/AuthContext'
import { useAsync } from '../hooks/useAsync'
import { UPLOAD_COLUMNS } from '../lib/constants'
import { downloadTemplate, parseCsvText, parseSpreadsheet } from '../lib/csv'
import type { UploadPreview, UploadRowResult, UploadSummary } from '../lib/types'

const REQUIRED = ['hr_name', 'phone', 'company']
type Step = 'choose' | 'preview' | 'done'
type Tab = 'all' | UploadRowResult['kind']

const KIND_STYLE: Record<UploadRowResult['kind'], { label: string; cls: string }> = {
  new: { label: 'New', cls: 'bg-emerald-50 text-emerald-700 ring-emerald-200' },
  duplicate: { label: 'Duplicate', cls: 'bg-amber-50 text-amber-800 ring-amber-200' },
  invalid: { label: 'Invalid', cls: 'bg-red-50 text-red-700 ring-red-200' },
}

/** Upload wizard: choose file/sheet → preview → import → summary. */
export default function UploadPage() {
  const profile = useProfile()
  const toast = useToast()
  const fileInput = useRef<HTMLInputElement>(null)
  const canPickMember = profile.role !== 'member'
  const members = useAsync(() => (canPickMember ? listAssignableUsers() : Promise.resolve([])), [canPickMember])

  const [step, setStep] = useState<Step>('choose')
  const [targetId, setTargetId] = useState(profile.id)
  const [sheetUrl, setSheetUrl] = useState('')
  const [sourceName, setSourceName] = useState('')
  const [busy, setBusy] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [preview, setPreview] = useState<UploadPreview | null>(null)
  const [tab, setTab] = useState<Tab>('all')
  const [summary, setSummary] = useState<UploadSummary | null>(null)

  async function handleRows(rows: Record<string, string>[], name: string) {
    if (rows.length === 0) throw new Error('The file has no rows')
    const missing = REQUIRED.filter((col) => !(col in rows[0]))
    if (missing.length) throw new Error(`Missing column${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}. Download the template to see the exact headers.`)
    setSourceName(name)
    setPreview(await previewUpload(rows.map(rowToInput)))
    setTab('all')
    setStep('preview')
  }

  async function run(task: () => Promise<void>) {
    setBusy(true)
    try {
      await task()
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const onFile = (file: File | undefined) => file && run(async () => handleRows(await parseSpreadsheet(file), file.name))
  const onSheet = () => run(async () => handleRows(parseCsvText(await fetchGoogleSheetCsv(sheetUrl)), 'Google Sheet'))

  function onDrop(e: DragEvent) {
    e.preventDefault()
    setDragging(false)
    onFile(e.dataTransfer.files[0])
  }

  const newRows = useMemo(
    () => preview?.results.filter((r): r is Extract<UploadRowResult, { kind: 'new' }> => r.kind === 'new') ?? [],
    [preview],
  )

  const commit = () =>
    run(async () => {
      const result = await commitUpload(
        newRows.map((r) => r.data),
        sourceName,
        targetId !== profile.id ? targetId : undefined,
      )
      setSummary(result)
      setStep('done')
    })

  function reset() {
    setStep('choose')
    setPreview(null)
    setSummary(null)
    setSheetUrl('')
    if (fileInput.current) fileInput.current.value = ''
  }

  const targetName = members.data?.find((m) => m.id === targetId)?.name ?? profile.name
  const visible = preview?.results.filter((r) => tab === 'all' || r.kind === tab) ?? []

  return (
    <>
      <PageHeader
        title="Upload contacts"
        subtitle="Add many HR contacts at once from a CSV, Excel file or Google Sheet."
        actions={
          <Button variant="secondary" icon={<Download className="size-4" />} onClick={downloadTemplate}>
            Download template
          </Button>
        }
      />

      {/* Step indicator */}
      <ol className="mb-6 flex items-center gap-2 text-sm">
        {(['choose', 'preview', 'done'] as Step[]).map((s, i) => {
          const active = s === step
          const past = ['choose', 'preview', 'done'].indexOf(step) > i
          return (
            <li key={s} className="flex items-center gap-2">
              {i > 0 && <span className="h-px w-6 bg-slate-300 sm:w-10" />}
              <span
                className={`grid size-6 place-items-center rounded-full text-xs font-semibold ${
                  active ? 'bg-brand-600 text-white' : past ? 'bg-brand-100 text-brand-700' : 'bg-slate-200 text-slate-500'
                }`}
              >
                {i + 1}
              </span>
              <span className={active ? 'font-medium text-slate-900' : 'text-slate-500'}>{['Choose', 'Preview', 'Done'][i]}</span>
            </li>
          )
        })}
      </ol>

      {step === 'choose' && (
        <div className="grid gap-6 lg:grid-cols-3">
          <div className="space-y-6 lg:col-span-2">
            {canPickMember && (
              <Card className="p-5">
                <Field label="Upload contacts for" htmlFor="target" hint="The contacts will belong to this person.">
                  <Select id="target" value={targetId} onChange={(e) => setTargetId(e.target.value)}>
                    <option value={profile.id}>Myself ({profile.name})</option>
                    {members.data
                      ?.filter((m) => m.id !== profile.id)
                      .map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.name}
                        </option>
                      ))}
                  </Select>
                </Field>
              </Card>
            )}

            <Card>
              <label
                onDragOver={(e) => (e.preventDefault(), setDragging(true))}
                onDragLeave={() => setDragging(false)}
                onDrop={onDrop}
                className={`m-4 flex cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed px-6 py-12 text-center transition-colors ${
                  dragging ? 'border-brand-500 bg-brand-50' : 'border-slate-300 hover:border-brand-400 hover:bg-slate-50'
                }`}
              >
                <UploadCloud className="size-10 text-brand-500" />
                <p className="mt-3 font-medium text-slate-900">{busy ? 'Reading file…' : 'Drop a file here or click to choose'}</p>
                <p className="mt-1 text-sm text-slate-500">CSV or Excel (.xlsx)</p>
                <input ref={fileInput} type="file" accept=".csv,.xlsx,.xls" className="sr-only" disabled={busy} onChange={(e) => onFile(e.target.files?.[0])} />
              </label>

              <div className="flex items-center gap-3 px-4 text-xs text-slate-400 uppercase">
                <span className="h-px flex-1 bg-slate-200" /> or <span className="h-px flex-1 bg-slate-200" />
              </div>

              <div className="p-4">
                <Field label="Google Sheets link" htmlFor="sheet" hint='Share the sheet as "Anyone with the link can view" first.'>
                  <div className="flex gap-2">
                    <div className="relative flex-1">
                      <Link2 className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-slate-400" />
                      <Input id="sheet" className="pl-9" placeholder="https://docs.google.com/spreadsheets/d/…" value={sheetUrl} onChange={(e) => setSheetUrl(e.target.value)} />
                    </div>
                    <Button onClick={onSheet} disabled={!sheetUrl.trim()} loading={busy}>
                      Read
                    </Button>
                  </div>
                </Field>
              </div>
            </Card>
          </div>

          <Card className="h-fit">
            <CardHeader title="How it works" />
            <div className="space-y-4 p-5 text-sm text-slate-600">
              <p>1. Download the template and fill one HR per row.</p>
              <p>
                2. Required columns: <span className="font-medium text-slate-900">hr_name, phone, company</span>.
              </p>
              <p>3. You'll see a preview first. Nothing is saved until you confirm.</p>
              <p>4. Contacts already in HRDB are skipped automatically.</p>
              <div>
                <p className="mb-2 text-xs font-medium tracking-wide text-slate-500 uppercase">Column headers</p>
                <div className="flex flex-wrap gap-1.5">
                  {UPLOAD_COLUMNS.map((c) => (
                    <code key={c} className={`rounded px-1.5 py-0.5 text-xs ${REQUIRED.includes(c) ? 'bg-brand-50 text-brand-700' : 'bg-slate-100'}`}>
                      {c}
                    </code>
                  ))}
                </div>
              </div>
            </div>
          </Card>
        </div>
      )}

      {step === 'preview' && preview && (
        <Card>
          <div className="flex flex-col gap-4 border-b border-slate-100 p-5 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-center gap-3">
              <FileSpreadsheet className="size-8 text-emerald-600" />
              <div>
                <p className="font-medium text-slate-900">{sourceName}</p>
                <p className="text-sm text-slate-500">
                  {preview.results.length} rows · for {targetName}
                </p>
              </div>
            </div>
            <div className="flex gap-2">
              <Button variant="secondary" onClick={reset} disabled={busy}>
                Cancel
              </Button>
              <Button onClick={commit} loading={busy} disabled={newRows.length === 0}>
                Import {newRows.length} new contact{newRows.length === 1 ? '' : 's'}
              </Button>
            </div>
          </div>

          <div className="flex gap-1 overflow-x-auto border-b border-slate-100 px-4" role="tablist">
            {(['all', 'new', 'duplicate', 'invalid'] as Tab[]).map((t) => (
              <button
                key={t}
                role="tab"
                aria-selected={tab === t}
                onClick={() => setTab(t)}
                className={`-mb-px border-b-2 px-3 py-3 text-sm font-medium whitespace-nowrap ${
                  tab === t ? 'border-brand-600 text-brand-700' : 'border-transparent text-slate-500 hover:text-slate-800'
                }`}
              >
                {t === 'all' ? 'All' : KIND_STYLE[t].label}{' '}
                <span className="ml-1 rounded-full bg-slate-100 px-1.5 py-0.5 text-xs text-slate-600">
                  {t === 'all' ? preview.results.length : preview.counts[t]}
                </span>
              </button>
            ))}
          </div>

          <div className="max-h-[480px] overflow-auto">
            <table className="w-full text-sm">
              <thead className="sticky top-0 bg-slate-50 text-left text-xs font-medium tracking-wide text-slate-500 uppercase">
                <tr>
                  <th className="px-4 py-3">Row</th>
                  <th className="px-4 py-3">Result</th>
                  <th className="px-4 py-3">HR name</th>
                  <th className="px-4 py-3">Company</th>
                  <th className="px-4 py-3">Phone</th>
                  <th className="px-4 py-3">Problem</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {visible.map((r) => (
                  <tr key={r.row}>
                    <td className="px-4 py-2.5 text-slate-400 tabular-nums">{r.row}</td>
                    <td className="px-4 py-2.5">
                      <span className={`rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset ${KIND_STYLE[r.kind].cls}`}>{KIND_STYLE[r.kind].label}</span>
                    </td>
                    <td className="px-4 py-2.5 font-medium text-slate-900">{r.data.hr_name || '—'}</td>
                    <td className="px-4 py-2.5 text-slate-600">{r.data.company || '—'}</td>
                    <td className="px-4 py-2.5 whitespace-nowrap text-slate-600">{r.data.phone || '—'}</td>
                    <td className="px-4 py-2.5 text-slate-500">{'message' in r ? r.message : ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      {step === 'done' && summary && (
        <Card className="mx-auto max-w-lg p-8 text-center">
          <CheckCircle2 className="mx-auto size-12 text-emerald-500" />
          <h2 className="mt-4 text-xl font-semibold">Upload complete</h2>
          <div className="mt-6 grid grid-cols-3 gap-3">
            {[
              ['Added', summary.added, 'text-emerald-600'],
              ['Skipped', summary.skipped + (preview?.counts.duplicate ?? 0), 'text-amber-600'],
              ['Errors', summary.errors + (preview?.counts.invalid ?? 0), 'text-red-600'],
            ].map(([label, n, cls]) => (
              <div key={label as string} className="rounded-xl bg-slate-50 p-4">
                <p className={`text-2xl font-semibold ${cls}`}>{n}</p>
                <p className="text-sm text-slate-500">{label}</p>
              </div>
            ))}
          </div>
          <p className="mt-4 text-sm text-slate-500">Skipped rows were already in HRDB or repeated in the file.</p>
          <div className="mt-6 flex justify-center gap-2">
            <Button variant="secondary" onClick={reset}>
              Upload another
            </Button>
            <Link to={profile.role === 'admin' ? '/admin/contacts' : targetId === profile.id ? '/contacts' : '/ed/contacts'}>
              <Button>View contacts</Button>
            </Link>
          </div>
        </Card>
      )}
    </>
  )
}
