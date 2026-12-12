import { listAllUsers } from '../api/users'
import { useCurrentUser } from '../context/AuthContext'
import { assignableOwners } from '../lib/permissions'
import { useAsync } from './useAsync'

/**
 * Users the signed-in ED or admin may give a contact to (on create or reassign), sorted as the
 * backend returns them (role, name, email). Members get an empty list and no request is made.
 */
export function useAssignableOwners() {
  const user = useCurrentUser()
  return useAsync(
    async (signal) => (user.role === 'member' ? [] : assignableOwners(user, await listAllUsers({ isActive: true }, signal))),
    [user.id, user.role, user.teamId],
  )
}
