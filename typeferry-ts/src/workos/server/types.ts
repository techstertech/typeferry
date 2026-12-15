import type { ClientNode, ClientNodeContext } from '../../server/client-node'
import type { EventOptions } from '../../server/event'
import type { ChannelChecker, Server } from '../../server/server'
import type { WebSocketTransportOptions } from '../../server/transports/websocket-transport'
import type {
  WorkOSImpersonator,
  WorkOSMatchMode,
  WorkOSPublicSession,
  WorkOSUser,
} from '../shared/types'

export type {
  WorkOSImpersonator,
  WorkOSMatchMode,
  WorkOSPublicSession,
  WorkOSUser,
}

/**
 * Raw user shape accepted from `@workos-inc/node` v12 responses.
 */
export interface WorkOSRawUser {
  readonly id: string
  readonly email: string
  readonly emailVerified: boolean
  readonly firstName: string | null
  readonly lastName: string | null
  readonly profilePictureUrl: string | null
}

/**
 * Raw impersonator shape returned by `@workos-inc/node` v12 responses.
 */
export interface WorkOSRawImpersonator {
  readonly email: string
  readonly reason: string | null
}

/**
 * Application-local user principal returned by `resolveLocalUser`.
 * Its `_id` populates `ClientNode.userId` while `workosUser` preserves
 * the immutable WorkOS identity.
 */
export type WorkOSLocalUser = Record<string, unknown> & {
  readonly _id: string
}

/**
 * PKCE fields accepted by `workos.userManagement.getAuthorizationUrl`.
 * Mirrors `@workos-inc/node` v12's discriminated union.
 */
export type WorkOSPKCEFields =
  | {
      readonly codeChallenge?: never
      readonly codeChallengeMethod?: never
    }
  | {
      readonly codeChallenge: string
      readonly codeChallengeMethod: 'S256'
    }

/**
 * Authorization URL options passed to `workos.userManagement.getAuthorizationUrl`.
 */
export type WorkOSAuthorizationUrlOptions = {
  readonly clientId?: string
  readonly redirectUri: string
  readonly provider?: string
  readonly state?: string
  readonly organizationId?: string
  readonly connectionId?: string
  readonly screenHint?: 'sign-in' | 'sign-up'
} & WorkOSPKCEFields

/**
 * Code-exchange options passed to `workos.userManagement.authenticateWithCode`.
 */
export interface WorkOSAuthenticateWithCodeOptions {
  readonly clientId?: string
  readonly code: string
  readonly codeVerifier?: string
  readonly ipAddress?: string
  readonly userAgent?: string
  readonly session?: {
    readonly sealSession: boolean
    readonly cookiePassword?: string
  }
}

/**
 * Result returned by `workos.userManagement.authenticateWithCode`.
 */
export interface WorkOSAuthenticationResult {
  readonly user: WorkOSRawUser
  readonly organizationId?: string
  readonly accessToken: string
  readonly refreshToken: string
  readonly impersonator?: WorkOSRawImpersonator
  readonly sealedSession?: string
}

/**
 * Result returned by `CookieSession.authenticate()`.
 */
export type WorkOSSessionAuthenticateResult =
  | {
      readonly authenticated: true
      readonly accessToken: string
      readonly sessionId: string
      readonly organizationId?: string
      readonly role?: string
      readonly roles?: readonly string[]
      readonly permissions?: readonly string[]
      readonly user: WorkOSRawUser
      readonly impersonator?: WorkOSRawImpersonator
    }
  | {
      readonly authenticated: false
      readonly reason: string
    }

/**
 * Result returned by `CookieSession.refresh()`.
 */
export type WorkOSSessionRefreshResult =
  | {
      readonly authenticated: true
      readonly sessionId: string
      readonly organizationId?: string
      readonly role?: string
      readonly roles?: readonly string[]
      readonly permissions?: readonly string[]
      readonly user: WorkOSRawUser
      readonly impersonator?: WorkOSRawImpersonator
      readonly sealedSession?: string
      readonly session?: WorkOSAuthenticationResult
    }
  | {
      readonly authenticated: false
      readonly reason: string
      readonly retryable?: boolean
      readonly retryAfter?: number
      readonly error?: unknown
    }

/**
 * Structural subset of `@workos-inc/node`'s `CookieSession`.
 */
export interface WorkOSCookieSessionLike {
  authenticate(): Promise<WorkOSSessionAuthenticateResult>
  refresh(options?: {
    readonly cookiePassword?: string
    readonly organizationId?: string
  }): Promise<WorkOSSessionRefreshResult>
  getLogoutUrl(options?: { readonly returnTo?: string }): Promise<string>
}

/**
 * Verified webhook event envelope returned by `workos.webhooks.constructEvent`.
 */
export interface WorkOSWebhookEvent {
  readonly id: string
  readonly event: string
  readonly data: unknown
  readonly createdAt?: string | Date
}

/**
 * Minimal structural contract satisfied by `WorkOS` from `@workos-inc/node` v12
 * and by `createFakeWorkOS().workos` from `typeferry/workos/testing`.
 */
export interface WorkOSClientLike {
  readonly userManagement: {
    getAuthorizationUrl(options: WorkOSAuthorizationUrlOptions): string
    authenticateWithCode(
      options: WorkOSAuthenticateWithCodeOptions,
    ): Promise<WorkOSAuthenticationResult>
    loadSealedSession(options: {
      readonly sessionData: string
      readonly cookiePassword: string
    }): WorkOSCookieSessionLike
    /**
     * Optional server-side session revocation API exposed by WorkOS user management.
     */
    revokeSession?(options: { readonly sessionId: string }): Promise<void>
  }
  readonly webhooks?: {
    constructEvent(options: {
      readonly payload: string
      readonly sigHeader: string
      readonly secret: string
      readonly tolerance?: number
    }): Promise<WorkOSWebhookEvent>
  }
}

/**
 * Authenticated WorkOS identity context installed onto `ClientNode.context`.
 */
export interface WorkOSAuthContext extends ClientNodeContext {
  readonly provider: 'workos'
  /** Resolved local principal when `resolveLocalUser` is configured, otherwise `workosUser`. */
  readonly user: WorkOSUser | WorkOSLocalUser
  /** Immutable normalized WorkOS user profile. */
  readonly workosUser: WorkOSUser
  /** Immutable WorkOS user ID (`user_...`) used for webhook eviction and org checks. */
  readonly workosUserId: string
  readonly sessionId: string
  readonly organizationId: string | null
  readonly role: string | null
  readonly roles: readonly string[]
  readonly permissions: readonly string[]
  readonly impersonator?: WorkOSImpersonator
}

/**
 * Cookie configuration for WorkOS sealed session and login CSRF state cookies.
 */
export interface WorkOSCookieOptions {
  /** Sealed session cookie name. Default: `'wos-session'`. */
  readonly name?: string
  /** Login CSRF state cookie name. Default: `'wos-auth-state'`. */
  readonly stateCookieName?: string
  /** Session cookie Max-Age in seconds. Default: `14 * 24 * 60 * 60` (14 days). */
  readonly maxAgeSeconds?: number
  /** SameSite policy applied symmetrically on set and clear. Default: `'Lax'`. */
  readonly sameSite?: 'Lax' | 'Strict'
  /** Secure flag. Default: `process.env.NODE_ENV === 'production'`. */
  readonly secure?: boolean
  /** Cookie Path. Default: `'/'`. */
  readonly path?: string
  /** Optional Cookie Domain for subdomain deployments. */
  readonly domain?: string
}

/**
 * Bounded TTL store tracking revoked sessions and invalidated organization
 * memberships so WebSocket auto-reconnect cannot reuse still-unexpired JWTs.
 */
export interface WorkOSRevocationStore {
  /** Records a revoked session ID until its sealed cookie JWT can no longer authenticate. */
  markSessionRevoked(sessionId: string, ttlMs: number): void | Promise<void>
  isSessionRevoked(sessionId: string): boolean | Promise<boolean>
  /** Records an organization membership change timestamp (ms) for staleness comparison against JWT `iat`. */
  markOrgMemberInvalidated(
    userId: string,
    organizationId: string,
    invalidatedAtMs: number,
    ttlMs: number,
  ): void | Promise<void>
  getOrgMemberInvalidatedAt(
    userId: string,
    organizationId: string,
  ): number | null | Promise<number | null>
}

/**
 * Normalized revocation event emitted to multi-instance cluster fan-out hooks.
 */
export interface WorkOSRevocationEvent {
  readonly type:
    | 'session.revoked'
    | 'organization_membership.deleted'
    | 'organization_membership.updated'
    | 'logout'
    | 'user.evicted'
  readonly eventId?: string
  readonly userId?: string
  readonly sessionId?: string
  readonly organizationId?: string
}

/**
 * Non-secret session claims stored server-side for single-use WebSocket handshake tickets.
 * Never holds access tokens, refresh tokens, or sealed session payloads.
 */
export interface WorkOSWebSocketTicketRecord {
  readonly workosUser: WorkOSUser
  readonly sessionId: string
  readonly organizationId: string | null
  readonly role: string | null
  readonly roles: readonly string[]
  readonly permissions: readonly string[]
  readonly impersonator?: WorkOSImpersonator
  readonly issuedAtMs: number
}

/**
 * Single-use store backing `POST <routePrefix>/ws-ticket` and WebSocket `?ticket=` handshakes.
 */
export interface WorkOSWebSocketTicketStore {
  issue(
    ticketHash: string,
    record: WorkOSWebSocketTicketRecord,
    ttlMs: number,
  ): void | Promise<void>
  consume(
    ticketHash: string,
  ):
    | WorkOSWebSocketTicketRecord
    | null
    | Promise<WorkOSWebSocketTicketRecord | null>
}

/**
 * Native application (Capacitor / ASWebAuthenticationSession) BFF options.
 */
export interface WorkOSNativeOptions {
  /** Exact allowlist of custom-scheme or app callback URIs (non-empty). */
  readonly redirectUris: readonly string[]
  /** Single-use WebSocket ticket lifetime in ms. Default: `30_000`. Valid range: `1_000..120_000`. */
  readonly wsTicketTtlMs?: number
  /** Single-use ticket store. Defaults to bounded `InMemoryWorkOSWebSocketTicketStore`. */
  readonly wsTicketStore?: WorkOSWebSocketTicketStore
}

/**
 * Minimal structural subset of `node-redis` v4+ clients accepted by WorkOS Redis helpers.
 */
export interface WorkOSRedisLike {
  get(key: string): Promise<string | null>
  set(
    key: string,
    value: string,
    options?: { readonly PX?: number },
  ): Promise<unknown>
  getDel?(key: string): Promise<string | null>
  del?(key: string | string[]): Promise<number>
  eval?(
    script: string,
    options: { readonly keys: string[]; readonly arguments: string[] },
  ): Promise<unknown>
  publish?(channel: string, message: string): Promise<number>
  subscribe?(
    channel: string,
    listener: (message: string, channel: string) => void,
  ): Promise<unknown>
  unsubscribe?(channel?: string): Promise<unknown>
}

/**
 * Multi-instance Redis pub/sub synchronization options for WorkOS eviction.
 */
export interface WorkOSClusterRevocationOptions {
  readonly pub: WorkOSRedisLike
  readonly sub: WorkOSRedisLike
  /** Redis pub/sub channel. Default: `'typeferry:workos:revocation'`. */
  readonly channel?: string
  /** Optional HMAC-SHA256 shared secret for signing cluster revocation messages. */
  readonly signingSecret?: string
}

/**
 * Options for `WorkOSPlugin.resolveRequestSession`.
 */
export interface WorkOSRequestSessionOptions {
  /** Allow single-flight refresh when the sealed cookie JWT expired. Default: `false`. */
  readonly allowRefresh?: boolean
}

/**
 * Result returned by `WorkOSPlugin.resolveRequestSession`.
 */
export interface WorkOSResolvedRequestSession {
  readonly authenticated: boolean
  readonly context: WorkOSAuthContext | null
  readonly publicSession: WorkOSPublicSession | null
  /** Rotated or cleared `Set-Cookie` header string when applicable. */
  readonly setCookieHeader?: string
}

/**
 * Signed WorkOS webhook handler configuration.
 */
export interface WorkOSWebhookOptions {
  /** WorkOS webhook signing secret. Required to enable `POST <routePrefix>/webhook`. */
  readonly secret: string
  /** Optional idempotency check; return true if `eventId` was already processed. */
  readonly hasProcessedEvent?: (eventId: string) => boolean | Promise<boolean>
  /** Optional idempotency recorder called after successful handling. */
  readonly markEventProcessed?: (eventId: string) => void | Promise<void>
  /**
   * Optional multi-instance fan-out or external revocation store update.
   * Called after local revocation store update and socket eviction.
   */
  readonly onRevocation?: (event: WorkOSRevocationEvent) => void | Promise<void>
  /** Optional observer for any signature-verified WorkOS webhook event. */
  readonly onEvent?: (event: WorkOSWebhookEvent) => void | Promise<void>
}

/**
 * Options for `createOrgChannelAuthorizer`.
 */
export interface OrgChannelAuthorizerOptions {
  /** Prefix for organization channels. Default: `'org:'`. */
  readonly prefix?: string
  /** Allow users to subscribe to their own userId channel (`channel === client.userId`). Default: `true`. */
  readonly allowUserChannel?: boolean
  /** Optional authorization hook for custom or non-org channels. */
  readonly authorizeAdditionalChannel?: (
    client: ClientNode,
    channel: string,
    context: WorkOSAuthContext,
  ) => boolean | Promise<boolean>
  /** Optional live membership check run on every channel check (compatible with `revalidateOnDelivery: true`). */
  readonly validateLiveAccess?: (
    context: WorkOSAuthContext,
    channel: string,
  ) => boolean | Promise<boolean>
}

/**
 * Options for `createWorkOSPlugin`.
 */
export interface WorkOSPluginOptions {
  /** WorkOS SDK instance (or compatible test adapter). */
  readonly workos: WorkOSClientLike
  readonly clientId: string
  /** Absolute callback URL registered in WorkOS Dashboard. */
  readonly redirectUri: string
  /** At least 32 characters; validated eagerly at plugin construction. */
  readonly cookiePassword: string
  /** Hono route prefix. Default: `'/oauth/workos'` (auto-proxied by `typeferry develop`). */
  readonly routePrefix?: string
  /** Default relative redirect path after login/logout. Default: `'/'`. */
  readonly defaultReturnTo?: string
  /**
   * Allowed browser origins for state-changing POST routes (`/logout`, `/refresh`,
   * `/switch-organization`). When omitted, falls back to the origin of `redirectUri`.
   */
  readonly allowedOrigins?: readonly string[]
  readonly cookie?: WorkOSCookieOptions
  /** Allow single-flight refresh on HTTP RPC (`/__h`) when JWT expired. Default: `true`. */
  readonly autoRefreshOnHttpRpc?: boolean
  /**
   * Optional organization channel authorization setup. When `true`, installs
   * `createOrgChannelAuthorizer()` during `attach(server)`.
   */
  readonly orgChannelAuthorization?: boolean | OrgChannelAuthorizerOptions
  /**
   * Bounded TTL store tracking revoked sessions and invalidated org memberships.
   * Defaults to a built-in bounded in-memory TTL store.
   */
  readonly revocationStore?: WorkOSRevocationStore
  /** TTL (ms) for entries written to `revocationStore`. Default: `15 * 60 * 1000` (15 minutes). */
  readonly revocationTtlMs?: number
  /** Optional live revocation check invoked during HTTP auth and WS handshake. */
  readonly isSessionRevoked?: (
    context: WorkOSAuthContext,
  ) => boolean | Promise<boolean>
  /**
   * Optional hook to validate or reject login after code exchange (e.g. local user upsert).
   * Returning `false` or throwing rejects login; context enrichment belongs exclusively in `enrichContext`.
   */
  readonly onLogin?: (
    context: WorkOSAuthContext,
  ) => void | false | Promise<void | false>
  /**
   * Optional hook to map the WorkOS identity to an application-local principal.
   * Returned `_id` becomes `ClientNode.userId`, while `workosUser` / `workosUserId`
   * remain immutable on `WorkOSAuthContext`. Returning `false` or `null` fails closed.
   */
  readonly resolveLocalUser?: (
    context: WorkOSAuthContext,
  ) =>
    | WorkOSLocalUser
    | false
    | null
    | Promise<WorkOSLocalUser | false | null>
  /** Optional hook to enrich `ClientNode.context` on every authenticated request/handshake. */
  readonly enrichContext?: (
    context: WorkOSAuthContext,
  ) => Record<string, unknown> | false | Promise<Record<string, unknown> | false>
  /** Optional native application PKCE + single-use WebSocket ticket configuration. */
  readonly native?: WorkOSNativeOptions
  /** Optional Redis pub/sub cluster eviction fan-out configuration. */
  readonly clusterRevocation?: WorkOSClusterRevocationOptions
  /** Optional policy controlling query parameters forwarded to `getAuthorizationUrl`. */
  readonly resolveLoginOptions?: (
    request: {
      readonly organizationId?: string
      readonly screenHint?: 'sign-in' | 'sign-up'
    },
  ) => {
    readonly organizationId?: string
    readonly connectionId?: string
    readonly provider?: string
    readonly screenHint?: 'sign-in' | 'sign-up'
  }
  readonly webhooks?: WorkOSWebhookOptions
  /** Optional clock override (ms) for deterministic unit/integration tests. */
  readonly now?: () => number
}

/**
 * WorkOS BFF server plugin handle created by `createWorkOSPlugin`.
 */
export interface WorkOSPlugin {
  /** Pass directly to `new Server({ ws: workos.wsOptions })`. */
  readonly wsOptions: Pick<
    WebSocketTransportOptions,
    'allowQueryToken' | 'handshakeAuthenticator'
  >
  /** Registers `server.setAuth`, Hono auth routes, optional org channel auth, and optional webhook route. */
  attach(server: Server): void
  /** Resolves an HTTP request's `wos-session` cookie for non-RPC Hono routes. */
  resolveRequestSession(
    req: { readonly headers: { readonly cookie?: string | readonly string[] } },
    res?: { setHeader(name: string, value: string): void },
    options?: WorkOSRequestSessionOptions,
  ): Promise<WorkOSResolvedRequestSession>
  /** Checks whether `sessionId` is recorded in the revocation store (fails closed on store error). */
  isSessionRevoked(sessionId: string): Promise<boolean>
  /** Local WebSocket eviction helpers (safe to invoke from Redis cluster listeners). */
  evictSession(sessionId: string, userId?: string): number
  evictUser(userId: string): number
  evictOrganizationMember(userId: string, organizationId: string): number
}

/**
 * Method middleware function executed by TypeFerry's `Method.runMiddleware`.
 */
export type WorkOSMethodMiddleware<TParams = unknown> = (
  this: ClientNode,
  params: TParams,
) => TParams | Promise<TParams>

/**
 * TC39 Stage 3 class method decorator returned by RBAC decorators.
 */
export type WorkOSMethodDecorator = <T extends (...args: never[]) => unknown>(
  target: T,
  context: ClassMethodDecoratorContext,
) => T

/**
 * Options for `requireOrg` / `@RequireOrg`.
 */
export interface OrgMatchOptions {
  /** Error message thrown via `PublicError`. Default: `Errors.METHOD_FORBIDDEN`. */
  readonly errorMessage?: string
  /** Permit internal `server.call(...)` invocations (`node.isServer === true`). Default: `false`. */
  readonly allowServerCalls?: boolean
}

/**
 * Options for `requireRole` / `@RequireRole`.
 */
export interface RoleMatchOptions {
  /** Default: `'any'`. */
  readonly match?: WorkOSMatchMode
  /** Error message thrown via `PublicError`. Default: `Errors.METHOD_FORBIDDEN`. */
  readonly errorMessage?: string
  /** Permit internal `server.call(...)` invocations (`node.isServer === true`). Default: `false`. */
  readonly allowServerCalls?: boolean
}

/**
 * Options for `requirePermission` / `@RequirePermission`.
 */
export interface PermissionMatchOptions {
  /** Default: `'all'`. */
  readonly match?: WorkOSMatchMode
  /** Error message thrown via `PublicError`. Default: `Errors.METHOD_FORBIDDEN`. */
  readonly errorMessage?: string
  /** Permit internal `server.call(...)` invocations (`node.isServer === true`). Default: `false`. */
  readonly allowServerCalls?: boolean
}

/**
 * Shared live-access callback for WorkOS event subscription predicates.
 */
export type WorkOSEventLiveAccessCheck = (
  context: WorkOSAuthContext,
  eventName: string,
  channel: string,
) => boolean | Promise<boolean>

export type WorkOSEventSubscribePredicate = NonNullable<
  EventOptions['shouldSubscribe']
>

export type WorkOSChannelAuthorizer = ChannelChecker
