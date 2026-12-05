/**
 * Default Hono route prefix mounted by the WorkOS BFF plugin.
 * Shares the `/oauth` prefix already proxied by `typeferry develop`.
 */
export const WORKOS_DEFAULT_ROUTE_PREFIX = '/oauth/workos' as const

/**
 * Default BroadcastChannel name for cross-tab WorkOS session sync.
 */
export const WORKOS_DEFAULT_BROADCAST_CHANNEL = 'typeferry-workos-sync' as const

/**
 * Default sealed session cookie name used by WorkOS AuthKit BFF apps.
 */
export const WORKOS_DEFAULT_SESSION_COOKIE = 'wos-session' as const

/**
 * Default signed CSRF login state cookie name.
 */
export const WORKOS_DEFAULT_STATE_COOKIE = 'wos-auth-state' as const

/**
 * Default prefix for organization-scoped realtime channels.
 */
export const WORKOS_DEFAULT_ORG_CHANNEL_PREFIX = 'org:' as const

/**
 * Default Redis pub/sub channel for WorkOS cluster revocation fan-out.
 */
export const WORKOS_DEFAULT_CLUSTER_REVOCATION_CHANNEL =
  'typeferry:workos:revocation' as const

/**
 * Provider discriminator stored on authenticated WorkOS contexts.
 */
export const WORKOS_AUTH_PROVIDER = 'workos' as const

/**
 * Matching strategy for multi-role or multi-permission checks.
 */
export type WorkOSMatchMode = 'any' | 'all'

/**
 * Normalized WorkOS user profile stored on `ClientNode.context.user`
 * and returned to browser clients in `WorkOSPublicSession`.
 */
export type WorkOSUser = {
  /** Mirrors WorkOS `user.id` so `ClientNode.userId` and `clientsByUserId` work natively. */
  readonly _id: string
  readonly id: string
  readonly email: string
  readonly emailVerified: boolean
  readonly firstName: string | null
  readonly lastName: string | null
  readonly profilePictureUrl: string | null
}

/**
 * WorkOS impersonation metadata present when an admin impersonates a user.
 */
export interface WorkOSImpersonator {
  readonly email: string
  readonly reason: string | null
}

/**
 * Browser-safe session payload returned by `/session`, `/refresh`, and
 * `/switch-organization`. Never contains access tokens, refresh tokens,
 * sealed session strings, or cookie passwords.
 */
export interface WorkOSPublicSession {
  readonly user: WorkOSUser
  /** Optional application-local user `_id` resolved by `resolveLocalUser`. */
  readonly localUserId?: string
  readonly sessionId: string
  readonly organizationId: string | null
  readonly role: string | null
  readonly roles: readonly string[]
  readonly permissions: readonly string[]
  readonly impersonator?: WorkOSImpersonator
}

/**
 * JSON envelope returned by `POST <prefix>/ws-ticket`.
 */
export interface WorkOSWebSocketTicketEnvelope {
  readonly ticket: string
  readonly expiresAt: number
}

/**
 * JSON envelope returned by BFF session endpoints.
 */
export interface WorkOSSessionEnvelope {
  readonly authenticated: boolean
  readonly session: WorkOSPublicSession | null
}

/**
 * JSON envelope returned by `POST <prefix>/logout`.
 */
export interface WorkOSLogoutEnvelope {
  readonly logoutUrl: string | null
}
