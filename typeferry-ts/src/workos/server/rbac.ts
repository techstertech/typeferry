import type { ClientNode } from '../../server/client-node'
import {
  getOrCreateMethodMeta,
  queueMethodUpdate,
} from '../../server/decorators/metadata'
import { TypeFerryAsyncLocalStorage } from '../../server/typeferry-async-local-storage'
import { Errors, PublicError } from '../../utils'
import { WORKOS_AUTH_PROVIDER, type WorkOSMatchMode } from '../shared/types'
import type {
  OrgMatchOptions,
  PermissionMatchOptions,
  RoleMatchOptions,
  WorkOSAuthContext,
  WorkOSMethodDecorator,
  WorkOSMethodMiddleware,
} from './types'

function isWorkOSAuthContext(value: unknown): value is WorkOSAuthContext {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }

  const record = value as Record<string, unknown>
  const user = record.user
  const workosUser = record.workosUser

  return (
    record.provider === WORKOS_AUTH_PROVIDER &&
    typeof record.sessionId === 'string' &&
    record.sessionId.length > 0 &&
    typeof record.workosUserId === 'string' &&
    record.workosUserId.length > 0 &&
    typeof workosUser === 'object' &&
    workosUser !== null &&
    typeof (workosUser as Record<string, unknown>).id === 'string' &&
    typeof user === 'object' &&
    user !== null &&
    typeof (user as Record<string, unknown>)._id === 'string' &&
    Array.isArray(record.roles) &&
    Array.isArray(record.permissions)
  )
}

/**
 * Extracts the validated `WorkOSAuthContext` from an authenticated `ClientNode`,
 * or `null` when the client is unauthenticated or not authenticated via WorkOS.
 */
export function getWorkOSContext(client: ClientNode): WorkOSAuthContext | null {
  if (!client.authenticated) return null
  return isWorkOSAuthContext(client.context) ? client.context : null
}

/**
 * Reads the current `WorkOSAuthContext` from `TypeFerryAsyncLocalStorage`
 * inside an active RPC method execution, or `null` when unavailable.
 */
export function getCurrentWorkOSContext(): WorkOSAuthContext | null {
  const store: unknown = TypeFerryAsyncLocalStorage.getStore()
  if (typeof store !== 'object' || store === null || !('context' in store)) {
    return null
  }

  const context = (store as { readonly context?: unknown }).context
  return isWorkOSAuthContext(context) ? context : null
}

/**
 * Normalizes and validates a non-empty list of role or permission strings.
 */
export function normalizeRequiredList(
  values: string | readonly string[],
  label: string,
): readonly string[] {
  const list = typeof values === 'string' ? [values] : [...values]
  const normalized = list
    .map(entry => entry.trim())
    .filter(entry => entry.length > 0)

  if (normalized.length === 0) {
    throw new Error(`At least one non-empty ${label} is required`)
  }

  return normalized
}

/**
 * Evaluates whether `granted` satisfies `required` under `'any'` or `'all'` mode.
 */
export function matchesGrantList(
  granted: readonly string[],
  required: readonly string[],
  mode: WorkOSMatchMode,
): boolean {
  const grantedSet = new Set(granted)
  if (mode === 'any') {
    return required.some(item => grantedSet.has(item))
  }
  return required.every(item => grantedSet.has(item))
}

function attachProtectedMiddleware(
  middleware: WorkOSMethodMiddleware,
): WorkOSMethodDecorator {
  return function <T extends (...args: never[]) => unknown>(
    target: T,
    context: ClassMethodDecoratorContext,
  ): T {
    const key = String(context.name)

    queueMethodUpdate(Class => {
      const meta = getOrCreateMethodMeta(Class, key)
      meta.protected = true
      meta.middleware.push(middleware)
    })

    return target
  }
}

function ensureAuthenticatedWorkOSContext(
  client: ClientNode,
  allowServerCalls: boolean,
  errorMessage: string,
): WorkOSAuthContext | 'server_bypass' {
  if (client.isServer && allowServerCalls) return 'server_bypass'

  const context = getWorkOSContext(client)
  if (!context) {
    throw new PublicError(errorMessage)
  }

  return context
}

/**
 * Middleware requiring an authenticated WorkOS session scoped to an active
 * organization (`context.organizationId !== null`).
 */
export function requireOrg(
  options: OrgMatchOptions = {},
): WorkOSMethodMiddleware {
  const errorMessage = options.errorMessage ?? Errors.METHOD_FORBIDDEN
  const allowServerCalls = options.allowServerCalls ?? false

  return function requireOrgMiddleware(this: ClientNode, params) {
    const result = ensureAuthenticatedWorkOSContext(
      this,
      allowServerCalls,
      errorMessage,
    )
    if (result === 'server_bypass') return params

    if (!result.organizationId) {
      throw new PublicError(errorMessage)
    }

    return params
  }
}

/**
 * Middleware requiring one (`match: 'any'`, default) or all (`match: 'all'`)
 * specified WorkOS roles on the authenticated session.
 */
export function requireRole(
  roles: string | readonly string[],
  options: RoleMatchOptions = {},
): WorkOSMethodMiddleware {
  const required = normalizeRequiredList(roles, 'role')
  const match = options.match ?? 'any'
  const errorMessage = options.errorMessage ?? Errors.METHOD_FORBIDDEN
  const allowServerCalls = options.allowServerCalls ?? false

  return function requireRoleMiddleware(this: ClientNode, params) {
    const result = ensureAuthenticatedWorkOSContext(
      this,
      allowServerCalls,
      errorMessage,
    )
    if (result === 'server_bypass') return params

    if (!matchesGrantList(result.roles, required, match)) {
      throw new PublicError(errorMessage)
    }

    return params
  }
}

/**
 * Middleware requiring all (`match: 'all'`, default) or any (`match: 'any'`)
 * specified WorkOS permissions on the authenticated session.
 */
export function requirePermission(
  permissions: string | readonly string[],
  options: PermissionMatchOptions = {},
): WorkOSMethodMiddleware {
  const required = normalizeRequiredList(permissions, 'permission')
  const match = options.match ?? 'all'
  const errorMessage = options.errorMessage ?? Errors.METHOD_FORBIDDEN
  const allowServerCalls = options.allowServerCalls ?? false

  return function requirePermissionMiddleware(this: ClientNode, params) {
    const result = ensureAuthenticatedWorkOSContext(
      this,
      allowServerCalls,
      errorMessage,
    )
    if (result === 'server_bypass') return params

    if (!matchesGrantList(result.permissions, required, match)) {
      throw new PublicError(errorMessage)
    }

    return params
  }
}

/**
 * Method decorator enforcing authentication and an active WorkOS organization.
 * Marks the method `protected: true` and checks authentication at runtime.
 */
export function RequireOrg(
  options: OrgMatchOptions = {},
): WorkOSMethodDecorator {
  return attachProtectedMiddleware(requireOrg(options))
}

/**
 * Method decorator enforcing authentication and required WorkOS role(s).
 * Marks the method `protected: true` and checks authentication at runtime.
 */
export function RequireRole(
  roles: string | readonly string[],
  options: RoleMatchOptions = {},
): WorkOSMethodDecorator {
  return attachProtectedMiddleware(requireRole(roles, options))
}

/**
 * Method decorator enforcing authentication and required WorkOS permission(s).
 * Marks the method `protected: true` and checks authentication at runtime.
 */
export function RequirePermission(
  permissions: string | readonly string[],
  options: PermissionMatchOptions = {},
): WorkOSMethodDecorator {
  return attachProtectedMiddleware(requirePermission(permissions, options))
}
