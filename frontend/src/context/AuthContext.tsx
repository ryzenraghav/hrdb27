import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react'
import { getProfile, mockSignIn, signOut as apiSignOut, type Profile } from '../api/auth'

// Holds "who is logged in" so every page can read it with useAuth().
interface AuthState {
  profile: Profile | null
  loading: boolean
  signIn: (userId: string) => Promise<void>
  signOut: () => Promise<void>
}

const AuthContext = createContext<AuthState | null>(null)

export function AuthProvider({ children }: { children: ReactNode }) {
  const [profile, setProfile] = useState<Profile | null>(null)
  const [loading, setLoading] = useState(true)

  // On first load, check if someone is already signed in.
  useEffect(() => {
    getProfile()
      .then(setProfile)
      .catch(() => setProfile(null))
      .finally(() => setLoading(false))
  }, [])

  const signIn = useCallback(async (userId: string) => {
    setProfile(await mockSignIn(userId))
  }, [])

  const signOut = useCallback(async () => {
    await apiSignOut()
    setProfile(null)
  }, [])

  return <AuthContext.Provider value={{ profile, loading, signIn, signOut }}>{children}</AuthContext.Provider>
}

export function useAuth() {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used inside <AuthProvider>')
  return ctx
}

/** Same as useAuth().profile but guaranteed to exist (use inside protected pages). */
export function useProfile(): Profile {
  const { profile } = useAuth()
  if (!profile) throw new Error('Not signed in')
  return profile
}
