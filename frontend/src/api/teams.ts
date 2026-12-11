// Team / user data and the grouped counts used by the ED and Admin charts.
import { ROLES, type Role } from '../lib/constants'
import type { GroupedCounts, Team, User } from '../lib/types'
import { emptyCounts } from './contacts'
import { ApiError, db, delay, me, newId, visibleOwnerIds } from './mockDb'

/** Members the current user can assign contacts to (ED: own team incl. self; Admin: everyone active). */
export async function listAssignableUsers(): Promise<User[]> {
  await delay(100)
  const user = me()
  const allowed = visibleOwnerIds(user)
  return db.users.filter((u) => allowed.includes(u.id) && u.is_active && u.role !== 'admin')
}

/** ED: one row per member of my team with their status counts. */
export async function teamMemberCounts(teamId?: string): Promise<GroupedCounts[]> {
  // TODO Supabase: supabase.rpc('team_member_status_counts')
  await delay()
  const user = me()
  const tId = user.role === 'admin' ? teamId : user.team_id
  if (user.role === 'member') throw new ApiError('Not allowed', 403)
  return db.users
    .filter((u) => u.team_id === tId && u.role !== 'admin')
    .map((u) => {
      const counts = emptyCounts()
      let total = 0
      for (const c of db.contacts) {
        if (c.owner_id !== u.id) continue
        counts[c.status]++
        total++
      }
      return { id: u.id, name: u.name + (u.role === 'ed' ? ' (ED)' : ''), total, counts }
    })
}

/** Admin: one row per team with status counts. */
export async function teamCounts(): Promise<GroupedCounts[]> {
  await delay()
  if (me().role !== 'admin') throw new ApiError('Admin only', 403)
  return db.teams.map((t) => {
    const counts = emptyCounts()
    let total = 0
    const ids = db.users.filter((u) => u.team_id === t.id).map((u) => u.id)
    for (const c of db.contacts) {
      if (!ids.includes(c.owner_id)) continue
      counts[c.status]++
      total++
    }
    return { id: t.id, name: t.name, total, counts }
  })
}

export interface TeamWithEd extends Team {
  ed_name: string | null
  member_count: number
}

export async function listTeams(): Promise<TeamWithEd[]> {
  await delay(150)
  me()
  return db.teams.map((t) => ({
    ...t,
    ed_name: db.users.find((u) => u.id === t.ed_id)?.name ?? null,
    member_count: db.users.filter((u) => u.team_id === t.id).length,
  }))
}

export async function listUsers(): Promise<(User & { team_name: string | null })[]> {
  await delay(150)
  const user = me()
  const allowed = visibleOwnerIds(user)
  return db.users
    .filter((u) => allowed.includes(u.id))
    .map((u) => ({ ...u, team_name: db.teams.find((t) => t.id === u.team_id)?.name ?? null }))
}

// ── Admin: user + team management ──

function requireAdmin() {
  if (me().role !== 'admin') throw new ApiError('Admin only', 403)
}

export async function addUser(input: { email: string; name: string; role: Role; team_id: string | null }) {
  await delay()
  requireAdmin()
  const email = input.email.trim().toLowerCase()
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new ApiError('Enter a valid email', 422, { email: 'Enter a valid email' })
  if (db.users.some((u) => u.email === email)) throw new ApiError('User already exists', 422, { email: 'This email is already added' })
  if (!ROLES.includes(input.role)) throw new ApiError('Invalid role')
  if (input.role !== 'admin' && !input.team_id) throw new ApiError('Pick a team', 422, { team_id: 'Pick a team' })
  const u: User = {
    id: newId('u'),
    name: input.name.trim() || email.split('@')[0],
    email,
    role: input.role,
    team_id: input.role === 'admin' ? null : input.team_id,
    is_active: true,
  }
  db.users.push(u)
  return u
}

export async function updateUser(id: string, patch: Partial<Pick<User, 'role' | 'team_id' | 'is_active'>>) {
  await delay()
  requireAdmin()
  const u = db.users.find((x) => x.id === id)
  if (!u) throw new ApiError('User not found', 404)
  if (u.id === me().id && patch.is_active === false) throw new ApiError('You cannot deactivate yourself')
  Object.assign(u, patch)
  return u
}

export async function createTeam(name: string, edId: string | null) {
  await delay()
  requireAdmin()
  if (!name.trim()) throw new ApiError('Team name is required', 422, { name: 'Team name is required' })
  const t: Team = { id: newId('t'), name: name.trim(), ed_id: edId }
  db.teams.push(t)
  if (edId) Object.assign(db.users.find((u) => u.id === edId)!, { role: 'ed', team_id: t.id })
  return t
}

export async function updateTeam(id: string, patch: { name?: string; ed_id?: string | null }) {
  await delay()
  requireAdmin()
  const t = db.teams.find((x) => x.id === id)
  if (!t) throw new ApiError('Team not found', 404)
  if (patch.name !== undefined) {
    if (!patch.name.trim()) throw new ApiError('Team name is required', 422, { name: 'Team name is required' })
    t.name = patch.name.trim()
  }
  if (patch.ed_id !== undefined) {
    t.ed_id = patch.ed_id
    if (patch.ed_id) Object.assign(db.users.find((u) => u.id === patch.ed_id)!, { role: 'ed', team_id: t.id })
  }
  return t
}
