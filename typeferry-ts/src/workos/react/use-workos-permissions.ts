import { useMemo } from 'react'

import { useWorkOSSession } from './workos-provider'

const EMPTY_LIST: readonly string[] = []

/**
 * Value returned by `useWorkOSPermissions()`.
 * Provided strictly for UI rendering; the TypeFerry server remains the sole
 * authorization authority.
 */
export interface UseWorkOSPermissionsResult {
  readonly organizationId: string | null
  readonly role: string | null
  readonly roles: readonly string[]
  readonly permissions: readonly string[]
  readonly hasRole: (role: string) => boolean
  readonly hasAnyRole: (roles: readonly string[]) => boolean
  readonly hasPermission: (permission: string) => boolean
  readonly hasAnyPermission: (permissions: readonly string[]) => boolean
  readonly hasAllPermissions: (permissions: readonly string[]) => boolean
}

/**
 * Returns memoized role and permission predicates derived from the active
 * WorkOS BFF session. UI-only convenience; server guards enforce authorization.
 */
export function useWorkOSPermissions(): UseWorkOSPermissionsResult {
  const { session } = useWorkOSSession()

  const organizationId = session?.organizationId ?? null
  const role = session?.role ?? null
  const roles = session?.roles ?? EMPTY_LIST
  const permissions = session?.permissions ?? EMPTY_LIST

  return useMemo(() => {
    const roleSet = new Set(roles)
    const permissionSet = new Set(permissions)

    return {
      organizationId,
      role,
      roles,
      permissions,
      hasRole: (target: string) => roleSet.has(target),
      hasAnyRole: (targets: readonly string[]) =>
        targets.some(target => roleSet.has(target)),
      hasPermission: (target: string) => permissionSet.has(target),
      hasAnyPermission: (targets: readonly string[]) =>
        targets.some(target => permissionSet.has(target)),
      hasAllPermissions: (targets: readonly string[]) =>
        targets.length > 0 && targets.every(target => permissionSet.has(target)),
    }
  }, [organizationId, permissions, role, roles])
}
