import type { HrPitchSection } from '../lib/types'
import { ApiError, db, delay, me } from './mockDb'

/** Ordered HR pitch sections (everyone can read). */
export async function getPitch(): Promise<HrPitchSection[]> {
  // TODO Supabase: supabase.from('hr_pitch').select('*').order('display_order')
  // NOTE for Raghav: there is no hr_pitch table in the current table list yet.
  await delay()
  me()
  return [...db.hr_pitch].sort((a, b) => a.display_order - b.display_order)
}

/** Admin only: replace all sections (new order = array order). */
export async function savePitch(sections: Pick<HrPitchSection, 'id' | 'title' | 'body'>[]): Promise<HrPitchSection[]> {
  await delay(400)
  if (me().role !== 'admin') throw new ApiError('Admin only', 403)
  const ts = new Date().toISOString()
  db.hr_pitch = sections.map((s, i) => ({ ...s, display_order: i + 1, updated_at: ts }))
  return getPitch()
}
