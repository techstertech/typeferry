import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

import type {
  WorkOSAuthenticateWithCodeOptions,
  WorkOSAuthenticationResult,
  WorkOSAuthorizationUrlOptions,
  WorkOSClientLike,
  WorkOSCookieSessionLike,
  WorkOSRawUser,
  WorkOSSessionAuthenticateResult,
  WorkOSSessionRefreshResult,
  WorkOSWebhookEvent,
} from '../server/types'
import type { WorkOSUser } from '../shared/types'

const DEFAULT_ACCESS_TOKEN_TTL_MS = 5 * 60 * 1000
const DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 180
const FAKE_AUTHKIT_BASE_URL = 'https://api.workos.test/user_management/authorize'
const FAKE_LOGOUT_BASE_URL = 'https://api.workos.test/user_management/sessions/logout'

/**
 * Configuration for `createFakeWorkOS`.
 */
export interface FakeWorkOSOptions {
  /** Initial simulated clock in ms. Default: `Date.now()`. */
  readonly nowMs?: number
  /** Access token lifetime in ms. Default: `5 * 60 * 1000`. */
  readonly accessTokenTtlMs?: number
}

/**
 * Deferred gate returned by `FakeWorkOSController.pauseNextRefresh()`.
 */
export interface DeferredRefreshHandle {
  /** Resolves when a `session.refresh()` call has entered the paused gate. */
  readonly entered: Promise<void>
  /** Resumes the paused refresh attempt (optionally failing with an error). */
  resume(error?: Error): void
}

/**
 * Membership record seeded inside `createFakeWorkOS`.
 */
export interface FakeWorkOSMembershipInput {
  readonly userId: string
  readonly organizationId: string
  readonly role: string
  readonly roles?: readonly string[]
  readonly permissions?: readonly string[]
  readonly status?: 'active' | 'inactive' | 'pending'
}

/**
 * Stateful, deterministic WorkOS test double compatible with `WorkOSClientLike`.
 * Requires no `@workos-inc/node` dependency and performs no network I/O.
 */
export interface FakeWorkOSController {
  /** Pass directly into `createWorkOSPlugin({ workos: fake.workos, ... })`. */
  readonly workos: WorkOSClientLike
  /** Total number of `session.refresh()` invocations since creation or `reset()`. */
  readonly refreshCallCount: number
  /** Total number of `session.authenticate()` invocations since creation or `reset()`. */
  readonly authenticateCallCount: number
  seedUser(
    input: Partial<WorkOSUser> & { readonly id: string; readonly email: string },
  ): WorkOSUser
  seedOrganization(input: { readonly id: string; readonly name?: string }): void
  setMembership(input: FakeWorkOSMembershipInput): void
  issueAuthCode(input: {
    readonly userId: string
    readonly organizationId?: string
    readonly codeChallenge?: string
  }): string
  expireAccessToken(sessionId: string): void
  revokeSession(sessionId: string): void
  /** Pauses the next `session.refresh()` call to deterministically verify single-flight deduplication. */
  pauseNextRefresh(): DeferredRefreshHandle
  /** Generates a raw JSON body and valid `workos-signature` header for webhook tests. */
  signWebhookPayload(
    event: {
      readonly id?: string
      readonly event: string
      readonly data: Record<string, unknown>
    },
    secret: string,
  ): { readonly body: string; readonly signature: string }
  advanceTime(ms: number): void
  setNow(ms: number): void
  getNow(): number
  reset(): void
}

interface StoredMembership {
  readonly userId: string
  readonly organizationId: string
  readonly role: string
  readonly roles: readonly string[]
  readonly permissions: readonly string[]
  readonly status: 'active' | 'inactive' | 'pending'
}

interface StoredAuthCode {
  readonly userId: string
  readonly organizationId?: string
  readonly codeChallenge?: string
  used: boolean
}

interface StoredSession {
  readonly sessionId: string
  readonly userId: string
  organizationId: string | undefined
  currentRefreshToken: string
  currentAccessToken: string
  accessTokenExpMs: number
  accessTokenIatSec: number
  revoked: boolean
}

interface SealedEnvelope {
  readonly sessionId: string
  readonly userId: string
  readonly organizationId?: string
  readonly accessToken: string
  readonly refreshToken: string
  readonly role?: string
  readonly roles?: readonly string[]
  readonly permissions?: readonly string[]
}

function base64UrlEncode(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64url')
}

function base64UrlDecode(value: string): string {
  return Buffer.from(value, 'base64url').toString('utf8')
}

function normalizeRoles(
  role: string | undefined,
  roles: readonly string[] | undefined,
): readonly string[] {
  const unique = new Set<string>()

  if (role) unique.add(role)
  if (roles) {
    for (const entry of roles) {
      if (entry.length > 0) unique.add(entry)
    }
  }

  return [...unique]
}

function buildFakeJwt(claims: Record<string, unknown>): string {
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
  const payload = base64UrlEncode(JSON.stringify(claims))
  const signature = createHmac('sha256', 'fake-workos-jwt-key')
    .update(`${header}.${payload}`)
    .digest('base64url')

  return `${header}.${payload}.${signature}`
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split('.')
  const payloadPart = parts[1]
  if (parts.length !== 3 || !payloadPart) return null

  try {
    const parsed: unknown = JSON.parse(base64UrlDecode(payloadPart))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return null
    }
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

function sealEnvelope(envelope: SealedEnvelope, cookiePassword: string): string {
  const encoded = base64UrlEncode(JSON.stringify(envelope))
  const mac = createHmac('sha256', cookiePassword)
    .update(`fake-wos-seal:${encoded}`)
    .digest('base64url')

  return `${encoded}.${mac}`
}

function unsealEnvelope(
  sessionData: string,
  cookiePassword: string,
): SealedEnvelope | null {
  const parts = sessionData.split('.')
  const encoded = parts[0]
  const providedMac = parts[1]

  if (parts.length !== 2 || !encoded || !providedMac) return null

  const expectedMac = createHmac('sha256', cookiePassword)
    .update(`fake-wos-seal:${encoded}`)
    .digest('base64url')

  const providedBuffer = Buffer.from(providedMac, 'utf8')
  const expectedBuffer = Buffer.from(expectedMac, 'utf8')

  if (
    providedBuffer.length !== expectedBuffer.length ||
    !timingSafeEqual(providedBuffer, expectedBuffer)
  ) {
    return null
  }

  try {
    const parsed: unknown = JSON.parse(base64UrlDecode(encoded))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return null
    }
    return parsed as SealedEnvelope
  } catch {
    return null
  }
}

function computeWebhookHmac(
  timestamp: string,
  payload: string,
  secret: string,
): string {
  return createHmac('sha256', secret)
    .update(`${timestamp}.${payload}`)
    .digest('hex')
}

function parseSignatureHeader(
  sigHeader: string,
): { readonly timestamp: string; readonly signatureHash: string } | null {
  const parts = sigHeader.split(',').map(part => part.trim())
  let timestamp: string | undefined
  let signatureHash: string | undefined

  for (const part of parts) {
    const [key, value] = part.split('=')
    if (key === 't' && value) timestamp = value
    if (key === 'v1' && value) signatureHash = value
  }

  if (!timestamp || !signatureHash) return null
  return { timestamp, signatureHash }
}

/**
 * Creates a deterministic, stateful in-process fake WorkOS server and SDK
 * adapter for unit and real-transport integration tests.
 */
export function createFakeWorkOS(
  options: FakeWorkOSOptions = {},
): FakeWorkOSController {
  const accessTokenTtlMs = options.accessTokenTtlMs ?? DEFAULT_ACCESS_TOKEN_TTL_MS
  let nowMs = options.nowMs ?? Date.now()
  let sequence = 0
  let refreshCalls = 0
  let authenticateCalls = 0

  const users = new Map<string, WorkOSUser>()
  const organizations = new Map<string, { readonly id: string; readonly name?: string }>()
  const memberships = new Map<string, StoredMembership>()
  const authCodes = new Map<string, StoredAuthCode>()
  const sessions = new Map<string, StoredSession>()

  const refreshGates: Array<{
    readonly markEntered: () => void
    readonly waitForResume: Promise<void>
  }> = []

  const nextId = (prefix: string): string => {
    sequence += 1
    return `${prefix}_${sequence}_${randomBytes(4).toString('hex')}`
  }

  const membershipKey = (userId: string, organizationId: string): string =>
    `${userId}::${organizationId}`

  const toRawUser = (user: WorkOSUser): WorkOSRawUser => ({
    id: user.id,
    email: user.email,
    emailVerified: user.emailVerified,
    firstName: user.firstName,
    lastName: user.lastName,
    profilePictureUrl: user.profilePictureUrl,
  })

  const mintAccessToken = (
    sessionId: string,
    userId: string,
    membership: StoredMembership | undefined,
  ): { readonly accessToken: string; readonly iatSec: number; readonly expMs: number } => {
    const iatSec = Math.floor(nowMs / 1000)
    const expMs = nowMs + accessTokenTtlMs
    const expSec = Math.floor(expMs / 1000)

    const claims: Record<string, unknown> = {
      sub: userId,
      sid: sessionId,
      iat: iatSec,
      exp: expSec,
      ...(membership
        ? {
            org_id: membership.organizationId,
            role: membership.role,
            roles: [...membership.roles],
            permissions: [...membership.permissions],
          }
        : {}),
    }

    return {
      accessToken: buildFakeJwt(claims),
      iatSec,
      expMs,
    }
  }

  const resolveActiveMembership = (
    userId: string,
    organizationId: string | undefined,
  ): StoredMembership | undefined => {
    if (!organizationId) return undefined
    const entry = memberships.get(membershipKey(userId, organizationId))
    if (!entry || entry.status !== 'active') return undefined
    return entry
  }

  const workos: WorkOSClientLike = {
    userManagement: {
      getAuthorizationUrl(authOptions: WorkOSAuthorizationUrlOptions): string {
        const url = new URL(FAKE_AUTHKIT_BASE_URL)

        if (authOptions.clientId) {
          url.searchParams.set('client_id', authOptions.clientId)
        }
        url.searchParams.set('redirect_uri', authOptions.redirectUri)
        if (authOptions.provider) {
          url.searchParams.set('provider', authOptions.provider)
        }
        if (authOptions.state) {
          url.searchParams.set('state', authOptions.state)
        }
        if (authOptions.organizationId) {
          url.searchParams.set('organization_id', authOptions.organizationId)
        }
        if (authOptions.connectionId) {
          url.searchParams.set('connection_id', authOptions.connectionId)
        }
        if (authOptions.screenHint) {
          url.searchParams.set('screen_hint', authOptions.screenHint)
        }
        if (authOptions.codeChallenge) {
          url.searchParams.set('code_challenge', authOptions.codeChallenge)
        }
        if (authOptions.codeChallengeMethod) {
          url.searchParams.set(
            'code_challenge_method',
            authOptions.codeChallengeMethod,
          )
        }

        return url.toString()
      },

      async authenticateWithCode(
        authOptions: WorkOSAuthenticateWithCodeOptions,
      ): Promise<WorkOSAuthenticationResult> {
        const record = authCodes.get(authOptions.code)

        if (!record || record.used) {
          throw new Error('Invalid or already-used authorization code')
        }
        if (record.codeChallenge) {
          if (!authOptions.codeVerifier) {
            throw new Error('Missing PKCE codeVerifier')
          }
          const computedChallenge = createHash('sha256')
            .update(authOptions.codeVerifier, 'utf8')
            .digest('base64url')
          if (computedChallenge !== record.codeChallenge) {
            throw new Error('Invalid PKCE codeVerifier')
          }
        }
        record.used = true

        const user = users.get(record.userId)
        if (!user) {
          throw new Error(`Unknown WorkOS user: ${record.userId}`)
        }

        if (
          record.organizationId &&
          !resolveActiveMembership(record.userId, record.organizationId)
        ) {
          throw new Error(
            `User ${record.userId} has no active membership in ${record.organizationId}`,
          )
        }

        const membership = resolveActiveMembership(
          record.userId,
          record.organizationId,
        )
        const sessionId = nextId('session')
        const refreshToken = nextId('rt')
        const { accessToken, iatSec, expMs } = mintAccessToken(
          sessionId,
          user.id,
          membership,
        )

        sessions.set(sessionId, {
          sessionId,
          userId: user.id,
          organizationId: membership?.organizationId,
          currentRefreshToken: refreshToken,
          currentAccessToken: accessToken,
          accessTokenExpMs: expMs,
          accessTokenIatSec: iatSec,
          revoked: false,
        })

        let sealedSession: string | undefined
        if (authOptions.session?.sealSession) {
          const password = authOptions.session.cookiePassword
          if (!password || password.length < 32) {
            throw new Error('cookiePassword must be at least 32 characters')
          }

          sealedSession = sealEnvelope(
            {
              sessionId,
              userId: user.id,
              ...(membership
                ? {
                    organizationId: membership.organizationId,
                    role: membership.role,
                    roles: membership.roles,
                    permissions: membership.permissions,
                  }
                : {}),
              accessToken,
              refreshToken,
            },
            password,
          )
        }

        return {
          user: toRawUser(user),
          ...(membership ? { organizationId: membership.organizationId } : {}),
          accessToken,
          refreshToken,
          ...(sealedSession === undefined ? {} : { sealedSession }),
        }
      },

      loadSealedSession({ sessionData, cookiePassword }): WorkOSCookieSessionLike {
        return {
          async authenticate(): Promise<WorkOSSessionAuthenticateResult> {
            authenticateCalls += 1

            if (!sessionData) {
              return {
                authenticated: false,
                reason: 'no_session_cookie_provided',
              }
            }

            const envelope = unsealEnvelope(sessionData, cookiePassword)
            if (!envelope) {
              return {
                authenticated: false,
                reason: 'invalid_session_cookie',
              }
            }

            const payload = decodeJwtPayload(envelope.accessToken)
            const expSec =
              typeof payload?.exp === 'number' ? payload.exp : undefined

            if (expSec === undefined) {
              return { authenticated: false, reason: 'invalid_jwt' }
            }

            const stored = sessions.get(envelope.sessionId)
            const effectiveExpMs =
              stored && stored.currentAccessToken === envelope.accessToken
                ? Math.min(expSec * 1000, stored.accessTokenExpMs)
                : expSec * 1000

            // Mirrors real WorkOS local JWKS check: checks JWT expiry locally without
            // consulting remote revocation status.
            if (effectiveExpMs <= nowMs) {
              return { authenticated: false, reason: 'invalid_jwt' }
            }

            const user = users.get(envelope.userId)
            if (!user) {
              return { authenticated: false, reason: 'invalid_session_cookie' }
            }

            return {
              authenticated: true,
              accessToken: envelope.accessToken,
              sessionId: envelope.sessionId,
              ...(envelope.organizationId === undefined
                ? {}
                : { organizationId: envelope.organizationId }),
              ...(envelope.role === undefined ? {} : { role: envelope.role }),
              ...(envelope.roles === undefined
                ? {}
                : { roles: [...envelope.roles] }),
              ...(envelope.permissions === undefined
                ? {}
                : { permissions: [...envelope.permissions] }),
              user: toRawUser(user),
            }
          },

          async refresh(refreshOptions): Promise<WorkOSSessionRefreshResult> {
            refreshCalls += 1

            const gate = refreshGates.shift()
            if (gate) {
              gate.markEntered()
              await gate.waitForResume
            }

            if (!sessionData) {
              return {
                authenticated: false,
                reason: 'no_session_cookie_provided',
                retryable: false,
              }
            }

            const targetPassword = refreshOptions?.cookiePassword ?? cookiePassword
            const envelope = unsealEnvelope(sessionData, cookiePassword)

            if (!envelope) {
              return {
                authenticated: false,
                reason: 'invalid_session_cookie',
                retryable: false,
              }
            }

            const stored = sessions.get(envelope.sessionId)
            if (
              !stored ||
              stored.revoked ||
              stored.currentRefreshToken !== envelope.refreshToken
            ) {
              return {
                authenticated: false,
                reason: 'invalid_grant',
                retryable: false,
              }
            }

            const user = users.get(stored.userId)
            if (!user) {
              return {
                authenticated: false,
                reason: 'invalid_grant',
                retryable: false,
              }
            }

            const requestedOrgId =
              refreshOptions?.organizationId ?? stored.organizationId
            let activeMembership: StoredMembership | undefined

            if (requestedOrgId !== undefined) {
              activeMembership = resolveActiveMembership(
                user.id,
                requestedOrgId,
              )
              if (!activeMembership) {
                // Org switch to unauthorized org fails without consuming the
                // current refresh token when switching explicitly; membership
                // deletion during normal refresh fails terminally.
                return {
                  authenticated: false,
                  reason: 'invalid_grant',
                  retryable: false,
                }
              }
            }

            // Single-use refresh rotation: replace stored refresh token immediately.
            const nextRefreshToken = nextId('rt')
            const { accessToken, iatSec, expMs } = mintAccessToken(
              stored.sessionId,
              user.id,
              activeMembership,
            )

            stored.organizationId = activeMembership?.organizationId
            stored.currentRefreshToken = nextRefreshToken
            stored.currentAccessToken = accessToken
            stored.accessTokenExpMs = expMs
            stored.accessTokenIatSec = iatSec

            const nextSealed = sealEnvelope(
              {
                sessionId: stored.sessionId,
                userId: user.id,
                ...(activeMembership
                  ? {
                      organizationId: activeMembership.organizationId,
                      role: activeMembership.role,
                      roles: activeMembership.roles,
                      permissions: activeMembership.permissions,
                    }
                  : {}),
                accessToken,
                refreshToken: nextRefreshToken,
              },
              targetPassword,
            )

            return {
              authenticated: true,
              sessionId: stored.sessionId,
              ...(activeMembership
                ? {
                    organizationId: activeMembership.organizationId,
                    role: activeMembership.role,
                    roles: [...activeMembership.roles],
                    permissions: [...activeMembership.permissions],
                  }
                : {}),
              user: toRawUser(user),
              sealedSession: nextSealed,
              session: {
                user: toRawUser(user),
                ...(activeMembership
                  ? { organizationId: activeMembership.organizationId }
                  : {}),
                accessToken,
                refreshToken: nextRefreshToken,
                sealedSession: nextSealed,
              },
            }
          },

          async getLogoutUrl(logoutOptions): Promise<string> {
            const envelope = unsealEnvelope(sessionData, cookiePassword)
            if (!envelope) {
              throw new Error('Cannot build logout URL from invalid session cookie')
            }

            const url = new URL(FAKE_LOGOUT_BASE_URL)
            url.searchParams.set('session_id', envelope.sessionId)
            if (logoutOptions?.returnTo) {
              url.searchParams.set('return_to', logoutOptions.returnTo)
            }

            return url.toString()
          },
        }
      },
    },

    webhooks: {
      async constructEvent({
        payload,
        sigHeader,
        secret,
        tolerance = DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
      }): Promise<WorkOSWebhookEvent> {
        const parsedHeader = parseSignatureHeader(sigHeader)
        if (!parsedHeader) {
          throw new Error('Invalid WorkOS-Signature header')
        }

        const timestampMs = Number(parsedHeader.timestamp)
        if (!Number.isFinite(timestampMs)) {
          throw new Error('Invalid webhook timestamp')
        }

        const ageSeconds = Math.abs(nowMs - timestampMs) / 1000
        if (ageSeconds > tolerance) {
          throw new Error('Webhook timestamp outside tolerance window')
        }

        const expectedHash = computeWebhookHmac(
          parsedHeader.timestamp,
          payload,
          secret,
        )
        const providedBuf = Buffer.from(parsedHeader.signatureHash, 'utf8')
        const expectedBuf = Buffer.from(expectedHash, 'utf8')

        if (
          providedBuf.length !== expectedBuf.length ||
          !timingSafeEqual(providedBuf, expectedBuf)
        ) {
          throw new Error('Invalid webhook signature')
        }

        const decoded: unknown = JSON.parse(payload)
        if (
          typeof decoded !== 'object' ||
          decoded === null ||
          Array.isArray(decoded)
        ) {
          throw new Error('Invalid webhook payload')
        }

        const record = decoded as Record<string, unknown>
        if (typeof record.id !== 'string' || typeof record.event !== 'string') {
          throw new Error('Webhook event missing id or event type')
        }

        return {
          id: record.id,
          event: record.event,
          data: record.data,
          ...(typeof record.createdAt === 'string'
            ? { createdAt: record.createdAt }
            : typeof record.created_at === 'string'
              ? { createdAt: record.created_at }
              : {}),
        }
      },
    },
  }

  return {
    workos,

    get refreshCallCount(): number {
      return refreshCalls
    },

    get authenticateCallCount(): number {
      return authenticateCalls
    },

    seedUser(input): WorkOSUser {
      const user: WorkOSUser = {
        _id: input.id,
        id: input.id,
        email: input.email,
        emailVerified: input.emailVerified ?? true,
        firstName: input.firstName ?? null,
        lastName: input.lastName ?? null,
        profilePictureUrl: input.profilePictureUrl ?? null,
      }
      users.set(user.id, user)
      return user
    },

    seedOrganization(input): void {
      organizations.set(input.id, {
        id: input.id,
        ...(input.name === undefined ? {} : { name: input.name }),
      })
    },

    setMembership(input): void {
      if (!organizations.has(input.organizationId)) {
        organizations.set(input.organizationId, { id: input.organizationId })
      }
      memberships.set(membershipKey(input.userId, input.organizationId), {
        userId: input.userId,
        organizationId: input.organizationId,
        role: input.role,
        roles: normalizeRoles(input.role, input.roles),
        permissions: [...(input.permissions ?? [])],
        status: input.status ?? 'active',
      })
    },

    issueAuthCode(input): string {
      const code = nextId('code')
      authCodes.set(code, {
        userId: input.userId,
        ...(input.organizationId === undefined
          ? {}
          : { organizationId: input.organizationId }),
        ...(input.codeChallenge === undefined
          ? {}
          : { codeChallenge: input.codeChallenge }),
        used: false,
      })
      return code
    },

    expireAccessToken(sessionId: string): void {
      const stored = sessions.get(sessionId)
      if (!stored) {
        throw new Error(`Unknown fake WorkOS session: ${sessionId}`)
      }
      stored.accessTokenExpMs = nowMs - 1000
    },

    revokeSession(sessionId: string): void {
      const stored = sessions.get(sessionId)
      if (stored) {
        stored.revoked = true
      }
    },

    pauseNextRefresh(): DeferredRefreshHandle {
      let markEntered!: () => void
      let resolveResume!: () => void
      let rejectResume!: (error: Error) => void

      const entered = new Promise<void>(resolve => {
        markEntered = resolve
      })
      const waitForResume = new Promise<void>((resolve, reject) => {
        resolveResume = resolve
        rejectResume = reject
      })

      refreshGates.push({ markEntered, waitForResume })

      return {
        entered,
        resume(error?: Error): void {
          if (error) {
            rejectResume(error)
          } else {
            resolveResume()
          }
        },
      }
    },

    signWebhookPayload(event, secret) {
      const body = JSON.stringify({
        id: event.id ?? nextId('evt'),
        event: event.event,
        data: event.data,
        created_at: new Date(nowMs).toISOString(),
      })
      const timestamp = String(nowMs)
      const signatureHash = computeWebhookHmac(timestamp, body, secret)

      return {
        body,
        signature: `t=${timestamp}, v1=${signatureHash}`,
      }
    },

    advanceTime(ms: number): void {
      nowMs += ms
    },

    setNow(ms: number): void {
      nowMs = ms
    },

    getNow(): number {
      return nowMs
    },

    reset(): void {
      users.clear()
      organizations.clear()
      memberships.clear()
      authCodes.clear()
      sessions.clear()
      refreshGates.length = 0
      refreshCalls = 0
      authenticateCalls = 0
      sequence = 0
    },
  }
}
