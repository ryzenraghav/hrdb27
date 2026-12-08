import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { ArrowDown, ArrowUp, Eye, Plus, Trash2 } from 'lucide-react'
import { getPitch, savePitch } from '../../api/pitch'
import { newId } from '../../api/mockDb'
import { Button } from '../../components/ui/Button'
import { Card, PageHeader } from '../../components/ui/Card'
import { Field, Input, Textarea } from '../../components/ui/Field'
import { ErrorState, Spinner } from '../../components/ui/States'
import { useToast } from '../../components/ui/Toast'
import { useAsync } from '../../hooks/useAsync'

type Draft = { id: string; title: string; body: string }

export default function PitchEditor() {
  const toast = useToast()
  const { data, loading, error, reload } = useAsync(() => getPitch(), [])
  const [sections, setSections] = useState<Draft[]>([])
  const [saving, setSaving] = useState(false)
  const [dirty, setDirty] = useState(false)

  useEffect(() => {
    if (data) {
      setSections(data.map(({ id, title, body }) => ({ id, title, body })))
      setDirty(false)
    }
  }, [data])

  function update(i: number, patch: Partial<Draft>) {
    setSections((s) => s.map((x, j) => (j === i ? { ...x, ...patch } : x)))
    setDirty(true)
  }

  function move(i: number, dir: -1 | 1) {
    setSections((s) => {
      const next = [...s]
      ;[next[i], next[i + dir]] = [next[i + dir], next[i]]
      return next
    })
    setDirty(true)
  }

  function remove(i: number) {
    setSections((s) => s.filter((_, j) => j !== i))
    setDirty(true)
  }

  function add() {
    setSections((s) => [...s, { id: newId('p'), title: '', body: '' }])
    setDirty(true)
  }

  async function save() {
    if (sections.some((s) => !s.title.trim() || !s.body.trim())) {
      toast.error('Every section needs a title and text')
      return
    }
    setSaving(true)
    try {
      await savePitch(sections)
      toast.success('HR Pitch published for everyone')
      reload()
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setSaving(false)
    }
  }

  if (error) return <ErrorState message={error} onRetry={reload} />
  if (loading && !data) return <Spinner />

  return (
    <>
      <PageHeader
        title="Edit HR Pitch"
        subtitle="One shared script for everyone. Write {caller_name} where the caller's own name should appear."
        actions={
          <>
            <Link to="/pitch">
              <Button variant="secondary" icon={<Eye className="size-4" />}>
                Preview
              </Button>
            </Link>
            <Button onClick={save} loading={saving} disabled={!dirty}>
              {dirty ? 'Publish changes' : 'Saved'}
            </Button>
          </>
        }
      />

      <div className="mx-auto max-w-3xl space-y-4">
        {sections.map((s, i) => (
          <Card key={s.id} className="p-5">
            <div className="mb-4 flex items-center justify-between">
              <span className="text-xs font-semibold tracking-wide text-slate-400 uppercase">Section {i + 1}</span>
              <div className="flex gap-1">
                <button onClick={() => move(i, -1)} disabled={i === 0} className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 disabled:opacity-30" aria-label="Move up">
                  <ArrowUp className="size-4" />
                </button>
                <button
                  onClick={() => move(i, 1)}
                  disabled={i === sections.length - 1}
                  className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 disabled:opacity-30"
                  aria-label="Move down"
                >
                  <ArrowDown className="size-4" />
                </button>
                <button onClick={() => remove(i)} className="rounded-lg p-1.5 text-slate-400 hover:bg-red-50 hover:text-red-600" aria-label="Delete section">
                  <Trash2 className="size-4" />
                </button>
              </div>
            </div>
            <div className="space-y-3">
              <Field label="Title" htmlFor={`t-${s.id}`}>
                <Input id={`t-${s.id}`} value={s.title} onChange={(e) => update(i, { title: e.target.value })} />
              </Field>
              <Field label="Text" htmlFor={`b-${s.id}`}>
                <Textarea id={`b-${s.id}`} rows={4} value={s.body} onChange={(e) => update(i, { body: e.target.value })} />
              </Field>
            </div>
          </Card>
        ))}
        <button
          onClick={add}
          className="flex w-full items-center justify-center gap-2 rounded-xl border-2 border-dashed border-slate-300 py-4 text-sm font-medium text-slate-500 hover:border-brand-400 hover:text-brand-700"
        >
          <Plus className="size-4" /> Add section
        </button>
      </div>
    </>
  )
}
