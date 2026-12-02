import { createHash } from 'node:crypto'

import type { ClientNode } from '../../server/client-node'
import type { Server } from '../../server/server'
import { PublicError } from '../../utils'
import {
  WORKOS_AUTH_PROVIDER,
  WORKOS_DEFAULT_ROUTE_PREFIX,
  type WorkOSImpersonator,
  type WorkOSPublicSession,
  type WorkOSUser,
} from '../shared/types'
import { createOrgChannelAuthorizer } from './channels'
import {
  clearSessionCookieHeader,
  isSafeRelativeReturnTo,
  parseCookieValue,
  resolveCookieConfig,
  serializeSessionCookieHeader,
} from './cookies'
import { InMemoryWorkOSRevocationStore } from './revocation-store'
import { mountWorkOSRoutes, type SessionResolutionResult } from './routes'
import type {
  WorkOSAuthContext,
  WorkOSAuthenticationResult,
  WorkOSPlugin,
  WorkOSPluginOptions,
  WorkOSRawImpersonator,
  WorkOSRawUser,
} from './types'

const MIN_COOKIE_PASSWORD_LENGTH = 32
const DEFAULT_REVOCATION_TTL_MS = 15 * 60 * 1000
const MAX_MINTED_COOKIE_ENTRIES = 10_000
const INVALID_JWT_REASON = 'invalid_jwt'

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function decodeJwtPayload(token: string | undefined): Record<string, unknown> | null {
  if (!token) return null
  const parts = token.split('.')
  const payloadSegment = parts[1]
  if (parts.length !== 3 || !payloadSegment) return null

  try {
    const parsed: unknown = JSON.parse(
      Buffer.from(payloadSegment, 'base64url').toString('utf8'),
    )
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return null
    }
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

function readJwtIatMs(token: string | undefined): number | null {
  const payload = decodeJwtPayload(token)
  const iat = payload?.iat
  if (typeof iat !== 'number' || !Number.isFinite(iat)) return null
  return iat * 1000
}

function normalizeRoles(
  role: string | undefined,
  roles: readonly string[] | undefined,
): readonly string[] {
  const unique = new Set<string>()
  if (role && role.length > 0) unique.add(role)
  if (roles) {
    for (const entry of roles) {
      if (typeof entry === 'string' && entry.length > 0) unique.add(entry)
    }
  }
  return [...unique]
}

function normalizePermissions(
  permissions: readonly string[] | undefined,
): readonly string[] {
  if (!permissions) return []
  return permissions.filter(
    (entry): entry is string => typeof entry === 'string' && entry.length > 0,
  )
}

function toWorkOSUser(raw: WorkOSRawUser): WorkOSUser {
  return {
    _id: raw.id,
    id: raw.id,
    email: raw.email,
    emailVerified: raw.emailVerified,
    firstName: raw.firstName,
    lastName: raw.lastName,
    profilePictureUrl: raw.profilePictureUrl,
  }
}

function toImpersonator(
  raw: WorkOSRawImpersonator | undefined,
): WorkOSImpersonator | undefined {
  if (!raw) return undefined
  return { email: raw.email, reason: raw.reason }
}

function toPublicSession(context: WorkOSAuthContext): WorkOSPublicSession {
  return {
    user: context.user,
    sessionId: context.sessionId,
    organizationId: context.organizationId,
    role: context.role,
    roles: context.roles,
    permissions: context.permissions,
    ...(context.impersonator === undefined
      ? {}
      : { impersonator: context.impersonator }),
  }
}

function buildAuthContext(fields: {
  readonly user: WorkOSRawUser
  readonly sessionId: string
  readonly organizationId?: string
  readonly role?: string
  readonly roles?: readonly string[]
  readonly permissions?: readonly string[]
  readonly impersonator?: WorkOSRawImpersonator
}): WorkOSAuthContext {
  const normalizedRoles = normalizeRoles(fields.role, fields.roles)
  const primaryRole = fields.role ?? normalizedRoles[0] ?? null
  const impersonator = toImpersonator(fields.impersonator)

  return {
    provider: WORKOS_AUTH_PROVIDER,
    user: toWorkOSUser(fields.user),
    sessionId: fields.sessionId,
    organizationId: fields.organizationId ?? null,
    role: primaryRole,
    roles: normalizedRoles,
    permissions: normalizePermissions(fields.permissions),
    ...(impersonator === undefined ? {} : { impersonator }),
  }
}

function mergeEnrichedContext(
  base: WorkOSAuthContext,
  enriched: Record<string, unknown>,
): WorkOSAuthContext {
  // Core WorkOS identity and RBAC fields cannot be overwritten by `enrichContext`.
  return {
    ...enriched,
    provider: base.provider,
    user: base.user,
    sessionId: base.sessionId,
    organizationId: base.organizationId,
    role: base.role,
    roles: base.roles,
    permissions: base.permissions,
    ...(base.impersonator === undefined
      ? {}
      : { impersonator: base.impersonator }),
  }
}

function validatePluginOptions(options: WorkOSPluginOptions): {
  readonly routePrefix: string
  readonly defaultReturnTo: string
  readonly allowedOrigins: ReadonlySet<string>
  readonly revocationTtlMs: number
} {
  if (
    typeof options.cookiePassword !== 'string' ||
    options.cookiePassword.length < MIN_COOKIE_PASSWORD_LENGTH
  ) {
    throw new Error(
      `WorkOS cookiePassword must be at least ${MIN_COOKIE_PASSWORD_LENGTH} characters`,
    )
  }

  if (typeof options.clientId !== 'string' || options.clientId.trim().length === 0) {
    throw new Error('WorkOS clientId must be a non-empty string')
  }

  let parsedRedirect: URL
  try {
    parsedRedirect = new URL(options.redirectUri)
  } catch {
    throw new Error('WorkOS redirectUri must be a valid http or https URL')
  }

  if (parsedRedirect.protocol !== 'http:' && parsedRedirect.protocol !== 'https:') {
    throw new Error('WorkOS redirectUri must use http or https protocol')
  }

  const routePrefix = options.routePrefix ?? WORKOS_DEFAULT_ROUTE_PREFIX
  if (
    !routePrefix.startsWith('/') ||
    routePrefix.length <= 1 ||
    routePrefix.endsWith('/')
  ) {
    throw new Error(
      'WorkOS routePrefix must start with "/" and must not end with "/"',
    )
  }

  const defaultReturnTo = options.defaultReturnTo ?? '/'
  if (!isSafeRelativeReturnTo(defaultReturnTo)) {
    throw new Error('WorkOS defaultReturnTo must be a safe relative path')
  }

  const revocationTtlMs = options.revocationTtlMs ?? DEFAULT_REVOCATION_TTL_MS
  if (!Number.isFinite(revocationTtlMs) || revocationTtlMs <= 0) {
    throw new Error('WorkOS revocationTtlMs must be a positive finite number')
  }

  if (options.webhooks !== undefined) {
    if (
      typeof options.webhooks.secret !== 'string' ||
      options.webhooks.secret.trim().length === 0
    ) {
      throw new Error('WorkOS webhook secret must be a non-empty string')
    }
  }

  const allowedOrigins = new Set<string>(
    options.allowedOrigins && options.allowedOrigins.length > 0
      ? options.allowedOrigins
      : [parsedRedirect.origin],
  )

  return {
    routePrefix,
    defaultReturnTo,
    allowedOrigins,
    revocationTtlMs,
  }
}

function readWorkOSContextFromNode(node: ClientNode): WorkOSAuthContext | null {
  const ctx = node.context
  if (!ctx || ctx.provider !== WORKOS_AUTH_PROVIDER) return null
  return ctx as WorkOSAuthContext
}

/**
 * Creates a WorkOS BFF authentication, RBAC, and webhook revocation plugin.
 *
 * Pass `plugin.wsOptions` to `new Server({ ws: plugin.wsOptions })` and call
 * `plugin.attach(server)` before `server.static(..., true)`.
 */
export function createWorkOSPlugin(options: WorkOSPluginOptions): WorkOSPlugin {
  const validated = validatePluginOptions(options)
  const cookieConfig = resolveCookieConfig(options.cookie)
  const now = options.now ?? Date.now
  const autoRefreshOnHttpRpc = options.autoRefreshOnHttpRpc ?? true
  const revocationStore =
    options.revocationStore ?? new InMemoryWorkOSRevocationStore({ now })

  let attachedServer: Server | null = null

  /**
   * Serializes concurrent refreshes for the same sealed cookie + target org
   * inside one Node instance so single-use refresh tokens do not race.
   */
  const inFlightRefreshes = new Map<string, Promise<SessionResolutionResult>>()

  /**
   * Records exact millisecond mint timestamps for sealed cookies created or
   * rotated by this instance so a fresh token minted in the same second as an
   * org invalidation passes staleness comparison immediately.
   */
  const cookieMintedAtMs = new Map<string, number>()

  const recordMintedCookie = (
    sealedSession: string,
    minTimestampMs?: number,
  ): void => {
    const hash = sha256Hex(sealedSession)
    cookieMintedAtMs.delete(hash)
    while (cookieMintedAtMs.size >= MAX_MINTED_COOKIE_ENTRIES) {
      const oldest = cookieMintedAtMs.keys().next()
      if (oldest.done) break
      cookieMintedAtMs.delete(oldest.value)
    }
    const timestamp =
      minTimestampMs === undefined ? now() : Math.max(now(), minTimestampMs)
    cookieMintedAtMs.set(hash, timestamp)
  }

  const getEffectiveIssuedAtMs = (
    sealedSession: string,
    accessToken: string | undefined,
  ): number | null => {
    const jwtIatMs = readJwtIatMs(accessToken)
    const mintedMs = cookieMintedAtMs.get(sha256Hex(sealedSession))

    if (jwtIatMs === null && mintedMs === undefined) return null
    return Math.max(jwtIatMs ?? 0, mintedMs ?? 0)
  }

  const applyEnrichmentAndLiveRevocation = async (
    baseContext: WorkOSAuthContext,
  ): Promise<WorkOSAuthContext | null> => {
    if (options.isSessionRevoked) {
      try {
        const revoked = await options.isSessionRevoked(baseContext)
        if (revoked) return null
      } catch {
        return null
      }
    }

    if (!options.enrichContext) return baseContext

    try {
      const enriched = await options.enrichContext(baseContext)
      if (enriched === false) return null
      return mergeEnrichedContext(baseContext, enriched)
    } catch {
      return null
    }
  }

  const isOrgMembershipStale = async (
    context: WorkOSAuthContext,
    effectiveIssuedAtMs: number | null,
  ): Promise<boolean> => {
    if (!context.organizationId) return false

    try {
      const invalidatedAtMs = await revocationStore.getOrgMemberInvalidatedAt(
        context.user.id,
        context.organizationId,
      )
      if (invalidatedAtMs === null) return false
      if (effectiveIssuedAtMs === null) return true
      return effectiveIssuedAtMs <= invalidatedAtMs
    } catch {
      return true
    }
  }

  const isSessionInDenylist = async (sessionId: string): Promise<boolean> => {
    try {
      return Boolean(await revocationStore.isSessionRevoked(sessionId))
    } catch {
      return true
    }
  }

  const performSingleFlightRefresh = async (
    sealedSession: string,
    organizationId?: string,
  ): Promise<SessionResolutionResult> => {
    const key = `${sha256Hex(sealedSession)}::${organizationId ?? ''}`
    const existing = inFlightRefreshes.get(key)
    if (existing) return existing

    const operation = (async (): Promise<SessionResolutionResult> => {
      try {
        const cookieSession = options.workos.userManagement.loadSealedSession({
          sessionData: sealedSession,
          cookiePassword: options.cookiePassword,
        })
        const refreshResult = await cookieSession.refresh(
          organizationId === undefined ? undefined : { organizationId },
        )

        if (!refreshResult.authenticated) {
          const isRetryable = refreshResult.retryable === true
          return {
            authenticated: false,
            context: null,
            publicSession: null,
            shouldClearCookie: !isRetryable,
            retryableFailure: isRetryable,
          }
        }

        const rotatedCookie =
          refreshResult.sealedSession ?? refreshResult.session?.sealedSession

        const baseContext = buildAuthContext({
          user: refreshResult.user,
          sessionId: refreshResult.sessionId,
          ...(refreshResult.organizationId === undefined
            ? {}
            : { organizationId: refreshResult.organizationId }),
          ...(refreshResult.role === undefined
            ? {}
            : { role: refreshResult.role }),
          ...(refreshResult.roles === undefined
            ? {}
            : { roles: refreshResult.roles }),
          ...(refreshResult.permissions === undefined
            ? {}
            : { permissions: refreshResult.permissions }),
          ...(refreshResult.impersonator === undefined
            ? {}
            : { impersonator: refreshResult.impersonator }),
        })

        if (rotatedCookie) {
          let minFreshMs: number | undefined
          if (baseContext.organizationId) {
            try {
              const invalidatedAt = await revocationStore.getOrgMemberInvalidatedAt(
                baseContext.user.id,
                baseContext.organizationId,
              )
              if (invalidatedAt !== null) {
                minFreshMs = invalidatedAt + 1
              }
            } catch {
              // Fall back to current clock if revocation store read fails.
            }
          }
          recordMintedCookie(rotatedCookie, minFreshMs)
        }

        if (await isSessionInDenylist(baseContext.sessionId)) {
          return {
            authenticated: false,
            context: null,
            publicSession: null,
            shouldClearCookie: true,
          }
        }

        const finalContext = await applyEnrichmentAndLiveRevocation(baseContext)
        if (!finalContext) {
          return {
            authenticated: false,
            context: null,
            publicSession: null,
            shouldClearCookie: true,
          }
        }

        return {
          authenticated: true,
          context: finalContext,
          publicSession: toPublicSession(finalContext),
          ...(rotatedCookie === undefined
            ? {}
            : { rotatedSealedSession: rotatedCookie }),
        }
      } catch {
        return {
          authenticated: false,
          context: null,
          publicSession: null,
          shouldClearCookie: false,
          retryableFailure: true,
        }
      }
    })()

    inFlightRefreshes.set(key, operation)
    try {
      return await operation
    } finally {
      if (inFlightRefreshes.get(key) === operation) {
        inFlightRefreshes.delete(key)
      }
    }
  }

  const resolveSealedCookie = async (
    sealedCookie: string | undefined,
    resolutionOptions: { readonly allowRefresh: boolean },
  ): Promise<SessionResolutionResult> => {
    if (!sealedCookie) {
      return {
        authenticated: false,
        context: null,
        publicSession: null,
      }
    }

    let authResult: Awaited<
      ReturnType<
        ReturnType<WorkOSPluginOptions['workos']['userManagement']['loadSealedSession']>['authenticate']
      >
    >
    try {
      const cookieSession = options.workos.userManagement.loadSealedSession({
        sessionData: sealedCookie,
        cookiePassword: options.cookiePassword,
      })
      authResult = await cookieSession.authenticate()
    } catch {
      return {
        authenticated: false,
        context: null,
        publicSession: null,
        shouldClearCookie: false,
      }
    }

    if (!authResult.authenticated) {
      if (
        authResult.reason === INVALID_JWT_REASON &&
        resolutionOptions.allowRefresh
      ) {
        return performSingleFlightRefresh(sealedCookie)
      }

      return {
        authenticated: false,
        context: null,
        publicSession: null,
        shouldClearCookie: authResult.reason !== INVALID_JWT_REASON,
      }
    }

    const baseContext = buildAuthContext({
      user: authResult.user,
      sessionId: authResult.sessionId,
      ...(authResult.organizationId === undefined
        ? {}
        : { organizationId: authResult.organizationId }),
      ...(authResult.role === undefined ? {} : { role: authResult.role }),
      ...(authResult.roles === undefined ? {} : { roles: authResult.roles }),
      ...(authResult.permissions === undefined
        ? {}
        : { permissions: authResult.permissions }),
      ...(authResult.impersonator === undefined
        ? {}
        : { impersonator: authResult.impersonator }),
    })

    if (await isSessionInDenylist(baseContext.sessionId)) {
      return {
        authenticated: false,
        context: null,
        publicSession: null,
        shouldClearCookie: true,
      }
    }

    const effectiveIssuedAtMs = getEffectiveIssuedAtMs(
      sealedCookie,
      authResult.accessToken,
    )
    if (await isOrgMembershipStale(baseContext, effectiveIssuedAtMs)) {
      if (resolutionOptions.allowRefresh) {
        return performSingleFlightRefresh(sealedCookie)
      }
      return {
        authenticated: false,
        context: null,
        publicSession: null,
        shouldClearCookie: false,
      }
    }

    const finalContext = await applyEnrichmentAndLiveRevocation(baseContext)
    if (!finalContext) {
      return {
        authenticated: false,
        context: null,
        publicSession: null,
        shouldClearCookie: true,
      }
    }

    return {
      authenticated: true,
      context: finalContext,
      publicSession: toPublicSession(finalContext),
    }
  }

  const buildContextFromCodeExchange = async (
    exchange: WorkOSAuthenticationResult,
    sealedSession: string,
  ): Promise<WorkOSAuthContext | null> => {
    const claims = decodeJwtPayload(exchange.accessToken)
    const sid = typeof claims?.sid === 'string' ? claims.sid : undefined

    if (sid) {
      const role = typeof claims?.role === 'string' ? claims.role : undefined
      const roles = Array.isArray(claims?.roles)
        ? claims.roles.filter((v): v is string => typeof v === 'string')
        : undefined
      const permissions = Array.isArray(claims?.permissions)
        ? claims.permissions.filter((v): v is string => typeof v === 'string')
        : undefined
      const orgId =
        exchange.organizationId ??
        (typeof claims?.org_id === 'string' ? claims.org_id : undefined)

      return buildAuthContext({
        user: exchange.user,
        sessionId: sid,
        ...(orgId === undefined ? {} : { organizationId: orgId }),
        ...(role === undefined ? {} : { role }),
        ...(roles === undefined ? {} : { roles }),
        ...(permissions === undefined ? {} : { permissions }),
        ...(exchange.impersonator === undefined
          ? {}
          : { impersonator: exchange.impersonator }),
      })
    }

    // Fallback when accessToken does not expose `sid`: unseal the just-sealed cookie.
    const resolved = await resolveSealedCookie(sealedSession, {
      allowRefresh: false,
    })
    return resolved.context
  }

  const evictSession = (sessionId: string, userId?: string): number => {
    if (!attachedServer || !sessionId) return 0

    const candidates = userId
      ? [...attachedServer.getClientsByUserId(userId)]
      : [...attachedServer.allClients.values()]

    let count = 0
    for (const node of candidates) {
      const ctx = readWorkOSContextFromNode(node)
      if (ctx?.sessionId === sessionId) {
        node.close()
        count += 1
      }
    }
    return count
  }

  const evictUser = (userId: string): number => {
    if (!attachedServer || !userId) return 0
    return attachedServer.disconnectUser(userId)
  }

  const evictOrganizationMember = (
    userId: string,
    organizationId: string,
  ): number => {
    if (!attachedServer || !userId || !organizationId) return 0

    const candidates = [...attachedServer.getClientsByUserId(userId)]
    let count = 0

    for (const node of candidates) {
      const ctx = readWorkOSContextFromNode(node)
      if (ctx?.organizationId === organizationId) {
        node.close()
        count += 1
      }
    }

    return count
  }

  const wsOptions: WorkOSPlugin['wsOptions'] = {
    allowQueryToken: false,
    // Read-only: NEVER calls `session.refresh()` during WebSocket upgrade because
    // upgrade responses cannot persist rotated `Set-Cookie` headers safely.
    handshakeAuthenticator: async (_node, handshake) => {
      const sealedCookie = parseCookieValue(
        handshake.headers.cookie,
        cookieConfig.name,
      )
      const resolved = await resolveSealedCookie(sealedCookie, {
        allowRefresh: false,
      })
      return resolved.authenticated && resolved.context ? resolved.context : false
    },
  }

  const attach = (server: Server): void => {
    if (attachedServer !== null) {
      throw new Error('WorkOS plugin is already attached to a server')
    }
    attachedServer = server

    server.setAuth({
      async auth(this: ClientNode) {
        const cookieHeader = this.req?.headers?.cookie
        const rawCookieHeader = Array.isArray(cookieHeader)
          ? cookieHeader.join('; ')
          : cookieHeader
        const sealedCookie = parseCookieValue(rawCookieHeader, cookieConfig.name)
        const allowRefresh = autoRefreshOnHttpRpc && this.res !== undefined
        const resolved = await resolveSealedCookie(sealedCookie, {
          allowRefresh,
        })

        if (resolved.rotatedSealedSession && this.res) {
          this.res.setHeader(
            'Set-Cookie',
            serializeSessionCookieHeader(
              resolved.rotatedSealedSession,
              cookieConfig,
            ),
          )
        } else if (resolved.shouldClearCookie && sealedCookie && this.res) {
          this.res.setHeader('Set-Cookie', clearSessionCookieHeader(cookieConfig))
        }

        return resolved.authenticated && resolved.context
          ? resolved.context
          : false
      },
      async logIn() {
        throw new PublicError('Use the WorkOS login route')
      },
    })

    if (options.orgChannelAuthorization) {
      const authorizerOptions =
        options.orgChannelAuthorization === true
          ? {}
          : options.orgChannelAuthorization
      server.setChannelAuthorization(
        createOrgChannelAuthorizer(authorizerOptions),
      )
    }

    mountWorkOSRoutes(server.app, {
      workos: options.workos,
      clientId: options.clientId,
      redirectUri: options.redirectUri,
      cookiePassword: options.cookiePassword,
      routePrefix: validated.routePrefix,
      defaultReturnTo: validated.defaultReturnTo,
      allowedOrigins: validated.allowedOrigins,
      cookieConfig,
      revocationStore,
      revocationTtlMs: validated.revocationTtlMs,
      now,
      ...(options.onLogin === undefined ? {} : { onLogin: options.onLogin }),
      ...(options.resolveLoginOptions === undefined
        ? {}
        : { resolveLoginOptions: options.resolveLoginOptions }),
      ...(options.webhooks === undefined ? {} : { webhooks: options.webhooks }),
      recordMintedCookie,
      resolveHttpSession: resolveSealedCookie,
      refreshSealedSession: performSingleFlightRefresh,
      buildContextFromCodeExchange,
      evictSession,
      evictUser,
      evictOrganizationMember,
    })
  }

  return {
    wsOptions,
    attach,
    evictSession,
    evictUser,
    evictOrganizationMember,
  }
}
