// All contact operations. Each one checks permissions the same way
// Raghav's database policies will, so the UI behaves realistically.
import { DEFAULT_STATUS, PAGE_SIZE, STATUSES, type Status } from '../lib/constants'
import { cleanEmail, cleanPhone, isValidEmail, isValidPhone } from '../lib/normalize'
import type {
  Contact,
  ContactFilters,
  ContactInput,
  ContactRow,
  FieldErrors,
  HistoryEvent,
  Paged,
  StatusCounts,
} from '../lib/types'
import { ApiError, canSeeContact, db, delay, me, newId, visibleOwnerIds } from './mockDb'

function toRow(c: Contact): ContactRow {
  const owner = db.users.find((u) => u.id === c.owner_id)
  const team = db.teams.find((t) => t.id === owner?.team_id)
  return { ...c, owner_name: owner?.name ?? 'Unknown', team_id: team?.id ?? null, team_name: team?.name ?? null }
}

function nameOf(userId: string) {
  return db.users.find((u) => u.id === userId)?.name ?? 'Unknown'
}

/** List contacts the current user may see, with search, filters and pagination. */
export async function listContacts(f: ContactFilters = {}): Promise<Paged<ContactRow>> {
  // TODO Supabase: supabase.from('contacts').select('*, owner:users(name, team_id)', { count: 'exact' })
  //   .or(`hr_name.ilike.%${q}%,company.ilike.%${q}%,phone.ilike.%${q}%`).eq('status', ...).range(from, to)
  await delay()
  const user = me()
  const allowed = visibleOwnerIds(user)
  const q = (f.search ?? '').trim().toLowerCase()
  const qPhone = cleanPhone(q)

  let rows = db.contacts.filter((c) => allowed.includes(c.owner_id)).map(toRow)
  if (q)
    rows = rows.filter(
      (c) =>
        c.hr_name.toLowerCase().includes(q) ||
        c.company.toLowerCase().includes(q) ||
        (qPhone.length > 2 && c.phone.includes(qPhone)),
    )
  if (f.status) rows = rows.filter((c) => c.status === f.status)
  if (f.owner_id) rows = rows.filter((c) => c.owner_id === f.owner_id)
  if (f.team_id) rows = rows.filter((c) => c.team_id === f.team_id)

  rows.sort((a, b) => b.updated_at.localeCompare(a.updated_at))
  const page = f.page ?? 1
  const page_size = f.page_size ?? PAGE_SIZE
  return { rows: rows.slice((page - 1) * page_size, page * page_size), total: rows.length, page, page_size }
}

/** One contact + its full history. Returns "not found" if you're not allowed to see it. */
export async function getContact(id: string): Promise<{ contact: ContactRow; history: HistoryEvent[] }> {
  await delay()
  const user = me()
  const c = db.contacts.find((x) => x.id === id)
  if (!c || !canSeeContact(user, c.owner_id)) throw new ApiError('Contact not found', 404)

  const statusEvents: HistoryEvent[] = db.contact_history
    .filter((h) => h.contact_id === id)
    .map((h) => ({ ...h, changed_by_name: nameOf(h.changed_by) }))

  // Reassignments also appear in the timeline as notes.
  const transferEvents: HistoryEvent[] = db.contact_transfers
    .filter((t) => t.contact_id === id)
    .map((t) => ({
      id: t.id,
      contact_id: id,
      old_status: null,
      new_status: c.status,
      note: `Reassigned from ${nameOf(t.from_owner_id)} to ${nameOf(t.to_owner_id)}`,
      changed_by: t.transferred_by,
      changed_by_name: nameOf(t.transferred_by),
      changed_at: t.transferred_at,
    }))

  const history = [...statusEvents, ...transferEvents].sort((a, b) => b.changed_at.localeCompare(a.changed_at))
  return { contact: toRow(c), history }
}

/** Validation the backend will also do. Returns field errors (empty object = OK). */
export function validateContact(input: ContactInput, ignoreId?: string): FieldErrors {
  const e: FieldErrors = {}
  if (!input.hr_name.trim()) e.hr_name = 'HR name is required'
  if (!input.company.trim()) e.company = 'Company is required'
  if (!input.phone.trim()) e.phone = 'Phone is required'
  else if (!isValidPhone(input.phone)) e.phone = 'Enter a 10-digit phone number'
  if (input.email && !isValidEmail(input.email)) e.email = 'Enter a valid email'
  if (!Number.isInteger(input.hr_count) || input.hr_count < 1) e.hr_count = 'HR count must be 1 or more'

  // Duplicate check: never say WHO owns it.
  const phone = cleanPhone(input.phone)
  const email = cleanEmail(input.email)
  for (const c of db.contacts) {
    if (c.id === ignoreId) continue
    if (!e.phone && cleanPhone(c.phone) === phone) e.phone = 'This phone number is already in HRDB'
    if (email && !e.email && cleanEmail(c.email) === email) e.email = 'This email is already in HRDB'
  }
  return e
}

function clean(input: ContactInput): ContactInput {
  return {
    ...input,
    hr_name: input.hr_name.trim(),
    company: input.company.trim(),
    phone: cleanPhone(input.phone),
    email: input.email ? cleanEmail(input.email) : null,
    address: input.address?.trim() || null,
  }
}

/** Create a contact. ED/Admin may pass ownerId to create it for someone else. */
export async function createContact(input: ContactInput, ownerId?: string): Promise<ContactRow> {
  // TODO Supabase: supabase.from('contacts').insert({...}) — DB unique index rejects duplicates
  await delay()
  const user = me()
  const owner = ownerId ?? user.id
  if (!canSeeContact(user, owner)) throw new ApiError('You cannot add contacts for this member', 403)
  const errors = validateContact(input)
  if (Object.keys(errors).length) throw new ApiError('Please fix the highlighted fields', 422, errors)

  const ts = new Date().toISOString()
  const c: Contact = {
    ...clean(input),
    id: newId('c'),
    owner_id: owner,
    status: DEFAULT_STATUS,
    follow_up_date: null,
    created_by: user.id,
    created_at: ts,
    updated_at: ts,
  }
  db.contacts.push(c)
  return toRow(c)
}

export async function updateContact(id: string, input: ContactInput): Promise<ContactRow> {
  await delay()
  const user = me()
  const c = db.contacts.find((x) => x.id === id)
  if (!c || !canSeeContact(user, c.owner_id)) throw new ApiError('Contact not found', 404)
  const errors = validateContact(input, id)
  if (Object.keys(errors).length) throw new ApiError('Please fix the highlighted fields', 422, errors)
  Object.assign(c, clean(input), { updated_at: new Date().toISOString() })
  return toRow(c)
}

/** Change status + add a history row (one atomic operation on the backend). */
export async function updateStatus(
  id: string,
  newStatus: Status,
  note?: string,
  followUpDate?: string | null,
): Promise<ContactRow> {
  // TODO Supabase: supabase.rpc('update_contact_status', { contact_id, new_status, note, follow_up_date })
  await delay()
  const user = me()
  const c = db.contacts.find((x) => x.id === id)
  if (!c || !canSeeContact(user, c.owner_id)) throw new ApiError('Contact not found', 404)
  if (!STATUSES.includes(newStatus)) throw new ApiError('Invalid status')
  const ts = new Date().toISOString()
  db.contact_history.push({
    id: newId('h'),
    contact_id: id,
    old_status: c.status,
    new_status: newStatus,
    note: note?.trim() || null,
    changed_by: user.id,
    changed_at: ts,
  })
  c.status = newStatus
  c.follow_up_date = newStatus === 'Call postponed' ? (followUpDate ?? null) : null
  c.updated_at = ts
  return toRow(c)
}

/** ED (own team) / Admin only. Members cannot delete. */
export async function deleteContacts(ids: string[]): Promise<number> {
  await delay()
  const user = me()
  if (user.role === 'member') throw new ApiError('Members cannot delete contacts', 403)
  let n = 0
  for (const id of ids) {
    const i = db.contacts.findIndex((c) => c.id === id && canSeeContact(user, c.owner_id))
    if (i >= 0) {
      db.contacts.splice(i, 1)
      n++
    }
  }
  return n
}

/** Move contacts to another member. ED: only within own team. Admin: anywhere. */
export async function reassignContacts(ids: string[], toOwnerId: string): Promise<number> {
  // TODO Supabase: supabase.rpc('reassign_contacts', { contact_ids, to_owner_id })
  await delay()
  const user = me()
  if (user.role === 'member') throw new ApiError('Members cannot reassign contacts', 403)
  if (!canSeeContact(user, toOwnerId)) throw new ApiError('Destination member must be in your team', 403)
  const ts = new Date().toISOString()
  let n = 0
  for (const id of ids) {
    const c = db.contacts.find((x) => x.id === id && canSeeContact(user, x.owner_id))
    if (!c || c.owner_id === toOwnerId) continue
    db.contact_transfers.push({
      id: newId('tr'),
      contact_id: id,
      from_owner_id: c.owner_id,
      to_owner_id: toOwnerId,
      transferred_by: user.id,
      transferred_at: ts,
    })
    c.owner_id = toOwnerId
    c.updated_at = ts
    n++
  }
  return n
}

/** Admin: move ALL contacts of a departing member to someone else. */
export async function handoverAll(fromOwnerId: string, toOwnerId: string): Promise<number> {
  const ids = db.contacts.filter((c) => c.owner_id === fromOwnerId).map((c) => c.id)
  return reassignContacts(ids, toOwnerId)
}

export function emptyCounts(): StatusCounts {
  return Object.fromEntries(STATUSES.map((s) => [s, 0])) as StatusCounts
}

/** Counts per status for everything the current user can see (optionally one owner/team). */
export async function getStatusCounts(opts: { owner_id?: string; team_id?: string } = {}) {
  await delay(150)
  const user = me()
  const allowed = visibleOwnerIds(user)
  const counts = emptyCounts()
  let total = 0
  for (const c of db.contacts) {
    if (!allowed.includes(c.owner_id)) continue
    if (opts.owner_id && c.owner_id !== opts.owner_id) continue
    if (opts.team_id && db.users.find((u) => u.id === c.owner_id)?.team_id !== opts.team_id) continue
    counts[c.status]++
    total++
  }
  return { counts, total }
}

/** Recent status changes visible to the current user (activity feed). */
export async function recentActivity(limit = 8) {
  await delay(150)
  const user = me()
  const allowed = visibleOwnerIds(user)
  const mine = user.role === 'member'
  return db.contact_history
    .map((h) => ({ h, c: db.contacts.find((c) => c.id === h.contact_id) }))
    .filter(({ c }) => c && allowed.includes(c.owner_id))
    .filter(({ h }) => !mine || h.changed_by === user.id)
    .sort((a, b) => b.h.changed_at.localeCompare(a.h.changed_at))
    .slice(0, limit)
    .map(({ h, c }) => ({
      ...h,
      changed_by_name: nameOf(h.changed_by),
      hr_name: c!.hr_name,
      company: c!.company,
      phone: c!.phone,
      email: c!.email,
    }))
}

/** Member's "Call postponed" contacts due today or overdue. */
export async function dueFollowUps(today: string) {
  await delay(150)
  const user = me()
  return db.contacts
    .filter((c) => c.owner_id === user.id && c.status === 'Call postponed' && c.follow_up_date && c.follow_up_date <= today)
    .sort((a, b) => (a.follow_up_date ?? '').localeCompare(b.follow_up_date ?? ''))
    .map(toRow)
}

/** Every visible contact (for CSV export). ED: own team. Admin: all or one team. Member: denied. */
export async function exportContacts(teamId?: string): Promise<ContactRow[]> {
  // TODO Supabase: authorised export query / edge function
  await delay()
  const user = me()
  if (user.role === 'member') throw new ApiError('Members cannot export', 403)
  const allowed = visibleOwnerIds(user)
  return db.contacts
    .filter((c) => allowed.includes(c.owner_id))
    .map(toRow)
    .filter((c) => !teamId || c.team_id === teamId)
}
