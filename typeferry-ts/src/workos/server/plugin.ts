import { createHash } from 'node:crypto'

import type { ClientNode } from '../../server/client-node'
import type { Server } from '../../server/server'
import { PublicError, ServerEvents } from '../../utils'
import {
  WORKOS_AUTH_PROVIDER,
  WORKOS_DEFAULT_ROUTE_PREFIX,
  type WorkOSImpersonator,
  type WorkOSPublicSession,
  type WorkOSUser,
} from '../shared/types'
import { createOrgChannelAuthorizer } from './channels'
import {
  createWorkOSClusterRevocation,
  type WorkOSClusterRevocationHandle,
} from './cluster-revocation'
import {
  clearSessionCookieHeader,
  isSafeRelativeReturnTo,
  parseCookieValue,
  resolveCookieConfig,
  serializeSessionCookieHeader,
} from './cookies'
import { InMemoryWorkOSRevocationStore } from './revocation-store'
import { mountWorkOSRoutes, type SessionResolutionResult } from './routes'
import { InMemoryWorkOSWebSocketTicketStore } from './ticket-store'
import type {
  WorkOSAuthContext,
  WorkOSAuthenticationResult,
  WorkOSLocalUser,
  WorkOSPlugin,
  WorkOSPluginOptions,
  WorkOSRawImpersonator,
  WorkOSRawUser,
  WorkOSRequestSessionOptions,
  WorkOSResolvedRequestSession,
  WorkOSRevocationEvent,
  WorkOSWebSocketTicketStore,
} from './types'

const MIN_COOKIE_PASSWORD_LENGTH = 32
const DEFAULT_REVOCATION_TTL_MS = 15 * 60 * 1000
const DEFAULT_WS_TICKET_TTL_MS = 30 * 1000
const MIN_WS_TICKET_TTL_MS = 1_000
const MAX_WS_TICKET_TTL_MS = 120_000
const MAX_MINTED_COOKIE_ENTRIES = 10_000
const INVALID_JWT_REASON = 'invalid_jwt'
const VALID_WS_TICKET_PATTERN = /^[A-Za-z0-9_-]{16,512}$/
const FORBIDDEN_NATIVE_REDIRECT_SCHEMES = new Set([
  'javascript:',
  'data:',
  'vbscript:',
  'file:',
  'blob:',
  'about:',
])

function readSingleHeader(
  headers: Record<string, string | readonly string[] | undefined>,
  name: string,
): string | undefined {
  const lowerName = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== lowerName) continue
    if (typeof value === 'string') return value
    if (Array.isArray(value)) return value.join(', ')
  }
  return undefined
}

function hasAllowedRequestOrigin(
  headers: Record<string, string | readonly string[] | undefined>,
  allowedOrigins: ReadonlySet<string>,
  allowOriginlessNative: boolean,
): boolean {
  const rawOrigin = readSingleHeader(headers, 'origin')
  if (rawOrigin !== undefined) {
    if (!rawOrigin || rawOrigin.includes(',')) return false
    return allowedOrigins.has(rawOrigin)
  }

  if (!allowOriginlessNative) return false

  const secFetchSite = readSingleHeader(headers, 'sec-fetch-site')
  if (
    secFetchSite !== undefined &&
    secFetchSite.trim().toLowerCase() !== 'same-origin'
  ) {
    return false
  }

  const referer = readSingleHeader(headers, 'referer')
  if (referer !== undefined) {
    try {
      const parsedReferer = new URL(referer)
      if (!allowedOrigins.has(parsedReferer.origin)) return false
    } catch {
      return false
    }
  }

  return true
}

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
  const localUserId =
    context.user !== context.workosUser ? String(context.user._id) : undefined

  return {
    user: context.workosUser,
    ...(localUserId === undefined ? {} : { localUserId }),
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
  readonly user: WorkOSRawUser | WorkOSUser
  readonly sessionId: string
  readonly organizationId?: string | null
  readonly role?: string | null
  readonly roles?: readonly string[]
  readonly permissions?: readonly string[]
  readonly impersonator?: WorkOSRawImpersonator | WorkOSImpersonator
}): WorkOSAuthContext {
  const normalizedRoles = normalizeRoles(
    fields.role ?? undefined,
    fields.roles,
  )
  const primaryRole = fields.role ?? normalizedRoles[0] ?? null
  const impersonator = toImpersonator(fields.impersonator)
  const workosUser =
    '_id' in fields.user ? fields.user : toWorkOSUser(fields.user)

  return {
    provider: WORKOS_AUTH_PROVIDER,
    user: workosUser,
    workosUser,
    workosUserId: workosUser.id,
    sessionId: fields.sessionId,
    organizationId: fields.organizationId ?? null,
    role: primaryRole,
    roles: normalizedRoles,
    permissions: normalizePermissions(fields.permissions),
    ...(impersonator === undefined ? {} : { impersonator }),
  }
}

function isValidLocalUser(value: unknown): value is WorkOSLocalUser {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const id = (value as Record<string, unknown>)._id
  return typeof id === 'string' && id.trim().length > 0
}

function mergeEnrichedContext(
  base: WorkOSAuthContext,
  enriched: Record<string, unknown>,
): WorkOSAuthContext {
  // Core WorkOS identity, resolved local principal, and RBAC fields cannot be overwritten by `enrichContext`.
  return {
    ...enriched,
    provider: base.provider,
    user: base.user,
    workosUser: base.workosUser,
    workosUserId: base.workosUserId,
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

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function validateNativeRedirectUri(uri: unknown): uri is string {
  if (typeof uri !== 'string' || uri.length === 0) return false
  if (uri !== uri.trim() || hasControlChar(uri) || /\s/.test(uri)) return false

  try {
    const parsed = new URL(uri)
    if (parsed.protocol.length <= 1) return false
    if (FORBIDDEN_NATIVE_REDIRECT_SCHEMES.has(parsed.protocol.toLowerCase())) {
      return false
    }
    if (parsed.username.length > 0 || parsed.password.length > 0) return false
    if (parsed.search.length > 0 || parsed.hash.length > 0) return false
    return true
  } catch {
    return false
  }
}

function validatePluginOptions(options: WorkOSPluginOptions): {
  readonly routePrefix: string
  readonly defaultReturnTo: string
  readonly allowedOrigins: ReadonlySet<string>
  readonly revocationTtlMs: number
  readonly nativeRedirectUris?: ReadonlySet<string>
  readonly wsTicketTtlMs: number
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
    routePrefix.endsWith('/') ||
    hasControlChar(routePrefix) ||
    /\s/.test(routePrefix) ||
    routePrefix.includes(';')
  ) {
    throw new Error(
      'WorkOS routePrefix must start with "/", must not end with "/", and must not contain whitespace, control characters, or semicolons',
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

  let nativeRedirectUris: ReadonlySet<string> | undefined
  let wsTicketTtlMs = DEFAULT_WS_TICKET_TTL_MS

  if (options.native !== undefined) {
    if (
      !Array.isArray(options.native.redirectUris) ||
      options.native.redirectUris.length === 0
    ) {
      throw new Error(
        'WorkOS native.redirectUris must be a non-empty allowlist of callback URIs',
      )
    }

    const validatedRedirects = new Set<string>()
    for (const uri of options.native.redirectUris) {
      if (!validateNativeRedirectUri(uri)) {
        throw new Error(`Invalid WorkOS native redirectUri: ${String(uri)}`)
      }
      validatedRedirects.add(uri)
    }
    nativeRedirectUris = validatedRedirects

    if (options.native.wsTicketTtlMs !== undefined) {
      wsTicketTtlMs = options.native.wsTicketTtlMs
      if (
        !Number.isFinite(wsTicketTtlMs) ||
        wsTicketTtlMs < MIN_WS_TICKET_TTL_MS ||
        wsTicketTtlMs > MAX_WS_TICKET_TTL_MS
      ) {
        throw new Error(
          `WorkOS native.wsTicketTtlMs must be between ${MIN_WS_TICKET_TTL_MS} and ${MAX_WS_TICKET_TTL_MS} ms`,
        )
      }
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
    ...(nativeRedirectUris === undefined ? {} : { nativeRedirectUris }),
    wsTicketTtlMs,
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
  const wsTicketStore: WorkOSWebSocketTicketStore | undefined =
    validated.nativeRedirectUris
      ? (options.native?.wsTicketStore ??
        new InMemoryWorkOSWebSocketTicketStore({ now }))
      : undefined

  let attachedServer: Server | null = null
  let clusterRevocation: WorkOSClusterRevocationHandle | null = null

  /**
   * Tracks authenticated WorkOS sockets by `workosUserId` so webhook eviction
   * stays O(1) even when `resolveLocalUser` maps `ClientNode.userId` to a local ID.
   */
  const nodesByWorkosUserId = new Map<string, Set<ClientNode>>()
  const nodeWorkosUserIds = new WeakMap<ClientNode, string>()
  const nodesWithDisconnectCleanup = new WeakSet<ClientNode>()

  const removeNodeFromWorkosIndex = (node: ClientNode): void => {
    const existingWorkosUserId = nodeWorkosUserIds.get(node)
    if (!existingWorkosUserId) return

    const bucket = nodesByWorkosUserId.get(existingWorkosUserId)
    if (bucket) {
      bucket.delete(node)
      if (bucket.size === 0) {
        nodesByWorkosUserId.delete(existingWorkosUserId)
      }
    }
    nodeWorkosUserIds.delete(node)
  }

  const indexNodeByWorkosUser = (node: ClientNode): void => {
    removeNodeFromWorkosIndex(node)

    const ctx = readWorkOSContextFromNode(node)
    if (!ctx?.workosUserId) return

    let bucket = nodesByWorkosUserId.get(ctx.workosUserId)
    if (!bucket) {
      bucket = new Set()
      nodesByWorkosUserId.set(ctx.workosUserId, bucket)
    }
    bucket.add(node)
    nodeWorkosUserIds.set(node, ctx.workosUserId)

    if (!nodesWithDisconnectCleanup.has(node)) {
      nodesWithDisconnectCleanup.add(node)
      node.once(ServerEvents.DISCONNECT, () => {
        removeNodeFromWorkosIndex(node)
      })
    }
  }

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

    let resolvedContext: WorkOSAuthContext = baseContext
    if (options.resolveLocalUser) {
      try {
        const localUser = await options.resolveLocalUser(baseContext)
        if (!isValidLocalUser(localUser)) return null
        resolvedContext = {
          ...baseContext,
          user: localUser,
        }
      } catch {
        return null
      }
    }

    if (!options.enrichContext) return resolvedContext

    try {
      const enriched = await options.enrichContext(resolvedContext)
      if (enriched === false) return null
      return mergeEnrichedContext(resolvedContext, enriched)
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
        context.workosUserId,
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
        const refreshStartedAt = now()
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

        let minFreshMs: number | undefined
        if (baseContext.organizationId) {
          const invalidatedAt = await revocationStore.getOrgMemberInvalidatedAt(
            baseContext.workosUserId,
            baseContext.organizationId,
          )
          if (invalidatedAt !== null) {
            // An org invalidation recorded after refresh started may predate WorkOS's
            // upstream response; reject rather than advancing the rotated cookie timestamp past it.
            if (invalidatedAt > refreshStartedAt) {
              return {
                authenticated: false,
                context: null,
                publicSession: null,
                shouldClearCookie: true,
              }
            }
            minFreshMs = invalidatedAt + 1
          }
        }

        if (rotatedCookie) {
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

    // Fallback when accessToken does not expose `sid`: unseal the just-sealed cookie directly.
    try {
      const cookieSession = options.workos.userManagement.loadSealedSession({
        sessionData: sealedSession,
        cookiePassword: options.cookiePassword,
      })
      const authResult = await cookieSession.authenticate()
      if (!authResult.authenticated) return null

      return buildAuthContext({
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
    } catch {
      return null
    }
  }

  const collectCandidatesByUserId = (userId: string): ClientNode[] => {
    if (!attachedServer) return []

    const combined = new Set<ClientNode>()
    const workosBucket = nodesByWorkosUserId.get(userId)
    if (workosBucket) {
      for (const node of workosBucket) combined.add(node)
    }
    for (const node of attachedServer.getClientsByUserId(userId)) {
      combined.add(node)
    }
    return [...combined]
  }

  const evictSession = (sessionId: string, userId?: string): number => {
    if (!attachedServer || !sessionId) return 0

    const candidates = userId
      ? collectCandidatesByUserId(userId)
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

    const workosBucket = nodesByWorkosUserId.get(userId)
    const closedNodes = new Set<ClientNode>()
    let count = 0

    if (workosBucket) {
      for (const node of [...workosBucket]) {
        closedNodes.add(node)
        node.close()
        count += 1
      }
    }

    for (const node of [...attachedServer.getClientsByUserId(userId)]) {
      if (closedNodes.has(node)) continue
      node.close()
      count += 1
    }

    return count
  }

  const evictOrganizationMember = (
    userId: string,
    organizationId: string,
  ): number => {
    if (!attachedServer || !userId || !organizationId) return 0

    const candidates = collectCandidatesByUserId(userId)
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

  const resolveWsTicket = async (
    ticket: string,
  ): Promise<WorkOSAuthContext | false> => {
    if (
      !wsTicketStore ||
      !VALID_WS_TICKET_PATTERN.test(ticket)
    ) {
      return false
    }

    let record: Awaited<ReturnType<WorkOSWebSocketTicketStore['consume']>>
    try {
      record = await wsTicketStore.consume(sha256Hex(ticket))
    } catch {
      return false
    }

    if (!record) return false

    const baseContext = buildAuthContext({
      user: record.workosUser,
      sessionId: record.sessionId,
      organizationId: record.organizationId,
      role: record.role,
      roles: record.roles,
      permissions: record.permissions,
      ...(record.impersonator === undefined
        ? {}
        : { impersonator: record.impersonator }),
    })

    if (await isSessionInDenylist(baseContext.sessionId)) {
      return false
    }

    if (await isOrgMembershipStale(baseContext, record.issuedAtMs)) {
      return false
    }

    const finalContext = await applyEnrichmentAndLiveRevocation(baseContext)
    return finalContext ?? false
  }

  const allowOriginlessNative = Boolean(
    validated.nativeRedirectUris && validated.nativeRedirectUris.size > 0,
  )

  const wsOptions: WorkOSPlugin['wsOptions'] = {
    allowQueryToken: false,
    // Read-only: NEVER calls `session.refresh()` during WebSocket upgrade because
    // upgrade responses cannot persist rotated `Set-Cookie` headers safely.
    handshakeAuthenticator: async (_node, handshake) => {
      const sealedCookie = parseCookieValue(
        handshake.headers.cookie,
        cookieConfig.name,
      )
      const ticket = handshake.query.ticket

      // Never accept or arbitrate between conflicting credential transports.
      if (sealedCookie && ticket !== undefined) {
        return false
      }

      if (ticket !== undefined) {
        return resolveWsTicket(ticket)
      }

      if (
        sealedCookie &&
        !hasAllowedRequestOrigin(
          handshake.headers,
          validated.allowedOrigins,
          allowOriginlessNative,
        )
      ) {
        return false
      }

      const resolved = await resolveSealedCookie(sealedCookie, {
        allowRefresh: false,
      })
      return resolved.authenticated && resolved.context ? resolved.context : false
    },
  }

  const resolveRequestSession = async (
    req: { readonly headers: { readonly cookie?: string | readonly string[] } },
    res?: { setHeader(name: string, value: string): void },
    requestOptions?: WorkOSRequestSessionOptions,
  ): Promise<WorkOSResolvedRequestSession> => {
    const cookieHeader = req.headers.cookie
    const rawCookieHeader =
      typeof cookieHeader === 'string'
        ? cookieHeader
        : cookieHeader?.join('; ')
    const sealedCookie = parseCookieValue(rawCookieHeader, cookieConfig.name)
    const allowRefresh = requestOptions?.allowRefresh ?? false
    const resolved = await resolveSealedCookie(sealedCookie, { allowRefresh })

    let setCookieHeader: string | undefined
    if (resolved.rotatedSealedSession) {
      setCookieHeader = serializeSessionCookieHeader(
        resolved.rotatedSealedSession,
        cookieConfig,
      )
    } else if (resolved.shouldClearCookie && sealedCookie) {
      setCookieHeader = clearSessionCookieHeader(cookieConfig)
    }

    if (setCookieHeader && res) {
      res.setHeader('Set-Cookie', setCookieHeader)
    }

    return {
      authenticated: resolved.authenticated && resolved.context !== null,
      context: resolved.context,
      publicSession: resolved.publicSession,
      ...(setCookieHeader === undefined ? {} : { setCookieHeader }),
    }
  }

  const attach = (server: Server): void => {
    if (attachedServer !== null) {
      throw new Error('WorkOS plugin is already attached to a server')
    }
    attachedServer = server

    server.on(ServerEvents.AUTHENTICATION, (node: ClientNode) => {
      indexNodeByWorkosUser(node)
    })

    server.on(ServerEvents.LOGOUT, (node: ClientNode) => {
      removeNodeFromWorkosIndex(node)
    })

    if (options.clusterRevocation) {
      clusterRevocation = createWorkOSClusterRevocation(
        options.clusterRevocation,
        {
          evictSession,
          evictUser,
          evictOrganizationMember,
        },
      )
      void clusterRevocation.start().catch(error => {
        console.error(
          '[TypeFerry/WorkOS] Cluster revocation subscription failed:',
          error,
        )
      })
      server.once(ServerEvents.CLOSED, () => {
        void clusterRevocation?.stop().catch(() => undefined)
      })
    }

    const notifyRevocation = async (
      event: WorkOSRevocationEvent,
    ): Promise<void> => {
      await clusterRevocation?.publish(event)
      await options.webhooks?.onRevocation?.(event)
    }

    server.setAuth({
      async auth(this: ClientNode) {
        const cookieHeader = this.req?.headers?.cookie
        const rawCookieHeader = Array.isArray(cookieHeader)
          ? cookieHeader.join('; ')
          : cookieHeader
        const sealedCookie = parseCookieValue(rawCookieHeader, cookieConfig.name)
        if (
          sealedCookie &&
          !hasAllowedRequestOrigin(
            this.req?.headers ?? {},
            validated.allowedOrigins,
            allowOriginlessNative,
          )
        ) {
          return false
        }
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
      ...(validated.nativeRedirectUris === undefined ||
      wsTicketStore === undefined
        ? {}
        : {
            nativeRedirectUris: validated.nativeRedirectUris,
            wsTicketStore,
            wsTicketTtlMs: validated.wsTicketTtlMs,
          }),
      ...(options.onLogin === undefined ? {} : { onLogin: options.onLogin }),
      ...(options.resolveLoginOptions === undefined
        ? {}
        : { resolveLoginOptions: options.resolveLoginOptions }),
      ...(options.webhooks === undefined ? {} : { webhooks: options.webhooks }),
      ...(options.webhooks?.onRevocation || options.clusterRevocation
        ? { onRevocation: notifyRevocation }
        : {}),
      recordMintedCookie,
      resolveHttpSession: resolveSealedCookie,
      refreshSealedSession: performSingleFlightRefresh,
      buildContextFromCodeExchange,
      finalizeAuthContext: applyEnrichmentAndLiveRevocation,
      toPublicSession,
      evictSession,
      evictUser,
      evictOrganizationMember,
    })
  }

  return {
    wsOptions,
    attach,
    resolveRequestSession,
    isSessionRevoked: isSessionInDenylist,
    evictSession,
    evictUser,
    evictOrganizationMember,
  }
}
