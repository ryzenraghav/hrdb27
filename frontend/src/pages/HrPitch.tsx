import { Copy } from 'lucide-react'
import { listPitchSections } from '../api/pitch'
import { Card, PageHeader } from '../components/ui/Card'
import { EmptyState, ErrorState, Skeleton } from '../components/ui/States'
import { useToast } from '../components/ui/Toast'
import { useCurrentUser } from '../context/AuthContext'
import { useAsync } from '../hooks/useAsync'
import { displayName, formatDate } from '../lib/format'

/** Read-only call script (GET /api/hr-pitch, in display order). {caller_name} is replaced with the signed-in person's name. */
export default function HrPitch() {
  const me = useCurrentUser()
  const toast = useToast()
  const { data, loading, error, reload } = useAsync((signal) => listPitchSections(signal).then((r) => r.items), [])

  const fill = (text: string) => text.replaceAll('{caller_name}', displayName(me))

  function copyAll() {
    navigator.clipboard.writeText(data!.map((s) => `${s.sectionTitle}\n${fill(s.body)}`).join('\n\n'))
    toast.success('Pitch copied')
  }

  const lastUpdated = data?.reduce((max, s) => (s.updatedAt > max ? s.updatedAt : max), '')

  return (
    <>
      <PageHeader
        title="HR Pitch"
        subtitle={lastUpdated ? `What to say when you call an HR · updated ${formatDate(lastUpdated)}` : 'What to say when you call an HR'}
        actions={
          data?.length ? (
            <button onClick={copyAll} className="inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-sm font-medium text-slate-600 hover:bg-slate-100">
              <Copy className="size-4" /> Copy
            </button>
          ) : null
        }
      />

      {error ? (
        <Card>
          <ErrorState message={error} onRetry={reload} />
        </Card>
      ) : loading ? (
        <div className="space-y-4">
          {[1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-32 rounded-xl" />
          ))}
        </div>
      ) : data!.length === 0 ? (
        <Card>
          <EmptyState title="No pitch yet" message="The Admin hasn't written the HR pitch yet." />
        </Card>
      ) : (
        <ol className="mx-auto max-w-3xl space-y-4">
          {data!.map((s, i) => (
            <li key={s.id}>
              <Card className="p-5 sm:p-6">
                <div className="flex items-center gap-3">
                  <span className="grid size-7 shrink-0 place-items-center rounded-full bg-brand-50 text-sm font-semibold text-brand-700">{i + 1}</span>
                  <h2 className="font-semibold text-slate-900">{s.sectionTitle}</h2>
                </div>
                <p className="mt-3 text-[15px] leading-relaxed whitespace-pre-line text-slate-700 sm:pl-10">{fill(s.body)}</p>
              </Card>
            </li>
          ))}
        </ol>
      )}
    </>
  )
}
