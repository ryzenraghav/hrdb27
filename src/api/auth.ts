import { db, delay, me, setMockUser, ApiError } from './mockDb'
import type { User } from '../lib/types'

export interface Profile extends User {
  team_name: string | null
}

/** Current user's profile (id, name, email, role, team). */
export async function getProfile(): Promise<Profile> {
  // TODO Supabase: supabase.auth.getUser() then select from users where email = auth email
  await delay(150)
  const u = me()
  return { ...u, team_name: db.teams.find((t) => t.id === u.team_id)?.name ?? null }
}

/** MOCK sign-in: pick a user. Real app: supabase.auth.signInWithOAuth({ provider: 'google' }) */
export async function mockSignIn(userId: string): Promise<Profile> {
  await delay(300)
  const u = db.users.find((x) => x.id === userId)
  if (!u) throw new ApiError('Access not granted', 403)
  if (!u.is_active) throw new ApiError('Your access has been deactivated', 403)
  setMockUser(userId)
  return getProfile()
}

/** Simulates a Google email that is not in the users table. */
export async function mockSignInUnknown(): Promise<never> {
  await delay(300)
  throw new ApiError('Access not granted', 403)
}

export async function signOut() {
  // TODO Supabase: supabase.auth.signOut()
  setMockUser(null)
}

/** Only for the mock login screen. */
export function mockAccounts(): User[] {
  return db.users
}
