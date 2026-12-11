// ─────────────────────────────────────────────────────────────
// MOCK DATABASE — an in-memory copy of the fake data.
// Every function in src/api/ reads/writes this for now.
// When Raghav's backend is ready, the api/ files call Supabase instead
// and this file is deleted. Pages never import this file directly.
// ─────────────────────────────────────────────────────────────
import * as seed from '../mocks/data'
import type { User } from '../lib/types'

export const db = {
  users: structuredClone(seed.users),
  teams: structuredClone(seed.teams),
  contacts: structuredClone(seed.contacts),
  contact_history: structuredClone(seed.contactHistory),
  contact_transfers: [] as import('../lib/types').ContactTransfer[],
  upload_transfers: [] as import('../lib/types').UploadTransfer[],
  hr_pitch: structuredClone(seed.hrPitch),
}

// Who is "logged in" (in the real app the backend knows this from the session).
let currentUserId: string | null = localStorage.getItem('hrdb.mockUser')

export function setMockUser(id: string | null) {
  currentUserId = id
  if (id) localStorage.setItem('hrdb.mockUser', id)
  else localStorage.removeItem('hrdb.mockUser')
}

export function me(): User {
  const u = db.users.find((x) => x.id === currentUserId)
  if (!u || !u.is_active) throw new ApiError('Not signed in', 401)
  return u
}

/** Pretend network delay so we can see loading states. */
export function delay(ms = 250) {
  return new Promise((r) => setTimeout(r, ms))
}

export class ApiError extends Error {
  status: number
  fieldErrors?: Record<string, string>
  constructor(message: string, status = 400, fieldErrors?: Record<string, string>) {
    super(message)
    this.status = status
    this.fieldErrors = fieldErrors
  }
}

export function newId(prefix: string) {
  return `${prefix}-${Math.random().toString(36).slice(2, 10)}`
}

// ── Access rules (Raghav enforces these for real with database policies) ──

/** IDs of every user whose contacts the current user may see. */
export function visibleOwnerIds(user: User): string[] {
  if (user.role === 'admin') return db.users.map((u) => u.id)
  if (user.role === 'ed') return db.users.filter((u) => u.team_id === user.team_id).map((u) => u.id)
  return [user.id]
}

export function canSeeContact(user: User, ownerId: string) {
  return visibleOwnerIds(user).includes(ownerId)
}
