import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { ArrowDown, ArrowUp, Eye, Plus, Trash2 } from 'lucide-react'
import { createPitchSection, deletePitchSection, listPitchSections, updatePitchSection } from '../../api/pitch'
import { Button } from '../../components/ui/Button'
import { Card, PageHeader } from '../../components/ui/Card'
import { Field, Input, Textarea } from '../../components/ui/Field'
import { ErrorState, Spinner } from '../../components/ui/States'
import { useToast } from '../../components/ui/Toast'
import { useAsync } from '../../hooks/useAsync'
import { planPitchChanges, type PitchDraft, type PitchStep } from '../../lib/pitchPlan'

let nextKey = 0
const newKey = () => `new-${++nextKey}`

function runStep(step: PitchStep): Promise<unknown> {
  if (step.kind === 'delete') return deletePitchSection(step.id)
  if (step.kind === 'update') return updatePitchSection(step.id, step.patch)
  return createPitchSection(step.input)
}

/**
 * Admin: edit the shared HR pitch. "Publish changes" sends one request per changed section
 * (the backend has no replace-all call), in order, and stops at the first one refused. The page
 * then reloads what the backend holds, so it never shows unsaved text as saved.
 */
export default function PitchEditor() {
  const toast = useToast()
  const { data, loading, error, reload } = useAsync((signal) => listPitchSections(signal).then((r) => r.items), [])
  const [sections, setSections] = useState<PitchDraft[]>([])
  const [saving, setSaving] = useState(false)
  const [dirty, setDirty] = useState(false)

  useEffect(() => {
    if (data) {
      setSections(data.map(({ id, sectionTitle, body }) => ({ key: id, id, sectionTitle, body })))
      setDirty(false)
    }
  }, [data])

  function update(i: number, patch: Partial<PitchDraft>) {
    setSections((s) => s.map((x, j) => (j === i ? { ...x, ...patch } : x)))
    setDirty(true)
  }

  function move(i: number, dir: -1 | 1) {
    setSections((s) => {
      const next = [...s]
      ;[next[i], next[i + dir]] = [next[i + dir]!, next[i]!]
      return next
    })
    setDirty(true)
  }

  function remove(i: number) {
    setSections((s) => s.filter((_, j) => j !== i))
    setDirty(true)
  }

  function add() {
    setSections((s) => [...s, { key: newKey(), id: null, sectionTitle: '', body: '' }])
    setDirty(true)
  }

  async function save() {
    if (sections.some((s) => !s.sectionTitle.trim() || !s.body.trim())) {
      toast.error('Every section needs a title and text')
      return
    }
    const titles = sections.map((s) => s.sectionTitle.trim().toLowerCase())
    if (new Set(titles).size !== titles.length) {
      toast.error('Two sections have the same title. Every title must be different.')
      return
    }
    const steps = planPitchChanges(data ?? [], sections)
    setSaving(true)
    let done = 0
    try {
      for (const step of steps) {
        await runStep(step)
        done++
      }
      toast.success('HR Pitch published for everyone')
    } catch (e) {
      const failed = steps[done]!
      toast.error(`Saved ${done} of ${steps.length} changes. "${failed.title}" was not saved: ${(e as Error).message}`)
    } finally {
      setSaving(false)
      reload()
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
          <Card key={s.key} className="p-5">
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
              <Field label="Title" htmlFor={`t-${s.key}`}>
                <Input id={`t-${s.key}`} value={s.sectionTitle} maxLength={200} onChange={(e) => update(i, { sectionTitle: e.target.value })} />
              </Field>
              <Field label="Text" htmlFor={`b-${s.key}`}>
                <Textarea id={`b-${s.key}`} rows={4} value={s.body} maxLength={20000} onChange={(e) => update(i, { body: e.target.value })} />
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
