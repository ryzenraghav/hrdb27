import { getTeam } from '../api/teams'
import { useCurrentUser } from '../context/AuthContext'
import { useAsync } from './useAsync'

/**
 * The signed-in user's team (GET /api/teams/:id), or null for users without one (admins).
 * The session response carries only teamId, so the name is loaded here.
 */
export function useMyTeam() {
  const { teamId } = useCurrentUser()
  return useAsync((signal) => (teamId ? getTeam(teamId, signal) : Promise.resolve(null)), [teamId])
}
