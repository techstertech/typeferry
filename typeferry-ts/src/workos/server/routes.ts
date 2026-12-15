import { createHash, randomBytes } from 'node:crypto'
import type { Context, Hono } from 'hono'
import { z } from 'zod'

import type {
  WorkOSLogoutEnvelope,
  WorkOSPublicSession,
  WorkOSSessionEnvelope,
  WorkOSWebSocketTicketEnvelope,
} from '../shared/types'
import {
  clearSessionCookieHeader,
  clearStateCookieHeader,
  createSignedStateCookieValue,
  isSafeRelativeReturnTo,
  parseCookieValue,
  sanitizeReturnTo,
  serializeSessionCookieHeader,
  serializeStateCookieHeader,
  verifySignedStateCookieValue,
  type ResolvedWorkOSCookieConfig,
} from './cookies'
import type {
  WorkOSAuthContext,
  WorkOSClientLike,
  WorkOSPluginOptions,
  WorkOSRevocationEvent,
  WorkOSRevocationStore,
  WorkOSWebSocketTicketRecord,
  WorkOSWebSocketTicketStore,
} from './types'
import { createWebhookRouteHandler, type WorkOSWebhookRouteDeps } from './webhooks'

const NO_STORE_CACHE_CONTROL = 'no-store'
const NO_CACHE_PRAGMA = 'no-cache'
const DEFAULT_AUTHKIT_PROVIDER = 'authkit'
const CODE_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43,128}$/
const CODE_VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/
const WS_TICKET_BYTES = 32

const SwitchOrganizationSchema = z.object({
  organizationId: z.string().min(1),
})

const LogoutBodySchema = z.object({
  returnTo: z.string().optional(),
})

const NativeExchangeBodySchema = z
  .object({
    code: z.string().min(1),
    codeVerifier: z.string().regex(CODE_VERIFIER_PATTERN),
    redirectUri: z.string().min(1),
  })
  .strict()

/**
 * Result of resolving or refreshing a sealed WorkOS session inside HTTP routes.
 */
export interface SessionResolutionResult {
  readonly authenticated: boolean
  readonly context: WorkOSAuthContext | null
  readonly publicSession: WorkOSPublicSession | null
  readonly rotatedSealedSession?: string
  readonly shouldClearCookie?: boolean
  readonly retryableFailure?: boolean
}

/**
 * Internal route dependencies provided by `plugin.ts`.
 */
export interface WorkOSRouteDeps {
  readonly workos: WorkOSClientLike
  readonly clientId: string
  readonly redirectUri: string
  readonly cookiePassword: string
  readonly routePrefix: string
  readonly defaultReturnTo: string
  readonly allowedOrigins: ReadonlySet<string>
  readonly cookieConfig: ResolvedWorkOSCookieConfig
  readonly revocationStore: WorkOSRevocationStore
  readonly revocationTtlMs: number
  readonly now: () => number
  readonly onLogin?: WorkOSPluginOptions['onLogin']
  readonly resolveLoginOptions?: WorkOSPluginOptions['resolveLoginOptions']
  readonly webhooks?: WorkOSPluginOptions['webhooks']
  readonly nativeRedirectUris?: ReadonlySet<string>
  readonly wsTicketStore?: WorkOSWebSocketTicketStore
  readonly wsTicketTtlMs?: number
  readonly onRevocation?: (event: WorkOSRevocationEvent) => void | Promise<void>
  readonly recordMintedCookie: (sealedSession: string) => void
  readonly resolveHttpSession: (
    sealedSession: string | undefined,
    options: { readonly allowRefresh: boolean },
  ) => Promise<SessionResolutionResult>
  readonly refreshSealedSession: (
    sealedSession: string,
    organizationId?: string,
  ) => Promise<SessionResolutionResult>
  readonly buildContextFromCodeExchange: (
    exchange: Awaited<ReturnType<WorkOSClientLike['userManagement']['authenticateWithCode']>>,
    sealedSession: string,
  ) => Promise<WorkOSAuthContext | null>
  readonly finalizeAuthContext: (
    baseContext: WorkOSAuthContext,
  ) => Promise<WorkOSAuthContext | null>
  readonly toPublicSession: (context: WorkOSAuthContext) => WorkOSPublicSession
  readonly evictSession: (sessionId: string, userId?: string) => number
  readonly evictUser: (userId: string) => number
  readonly evictOrganizationMember: (
    userId: string,
    organizationId: string,
  ) => number
}

function applyNoStoreHeaders(c: Context): void {
  c.header('Cache-Control', NO_STORE_CACHE_CONTROL)
  c.header('Pragma', NO_CACHE_PRAGMA)
}

function appendSetCookie(c: Context, value: string): void {
  c.header('Set-Cookie', value, { append: true })
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function hasAllowedOrigin(
  c: Context,
  allowedOrigins: ReadonlySet<string>,
  allowOriginlessNative: boolean,
): boolean {
  const rawOrigin = c.req.header('origin')
  if (rawOrigin !== undefined) {
    if (!rawOrigin || rawOrigin.includes(',')) return false
    return allowedOrigins.has(rawOrigin)
  }

  if (!allowOriginlessNative) return false

  const secFetchSite = c.req.header('sec-fetch-site')
  if (
    secFetchSite !== undefined &&
    secFetchSite.trim().toLowerCase() !== 'same-origin'
  ) {
    return false
  }

  const referer = c.req.header('referer')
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

function normalizeScreenHint(
  value: string | undefined,
): 'sign-in' | 'sign-up' | undefined {
  if (value === 'sign-in' || value === 'sign-up') return value
  return undefined
}

/**
 * Mounts all WorkOS BFF HTTP routes under `deps.routePrefix` on `app`.
 */
export function mountWorkOSRoutes(app: Hono, deps: WorkOSRouteDeps): void {
  const prefix = deps.routePrefix
  const allowOriginlessNative = Boolean(
    deps.nativeRedirectUris && deps.nativeRedirectUris.size > 0,
  )

  const resolveLoginParams = (c: Context) => {
    const requestedOrgId = c.req.query('organizationId')
    const requestedScreenHint = normalizeScreenHint(c.req.query('screenHint'))

    const resolvedLogin = deps.resolveLoginOptions
      ? deps.resolveLoginOptions({
          ...(requestedOrgId ? { organizationId: requestedOrgId } : {}),
          ...(requestedScreenHint ? { screenHint: requestedScreenHint } : {}),
        })
      : {
          ...(requestedOrgId ? { organizationId: requestedOrgId } : {}),
          ...(requestedScreenHint ? { screenHint: requestedScreenHint } : {}),
        }

    const provider =
      resolvedLogin.provider ??
      (resolvedLogin.connectionId ? undefined : DEFAULT_AUTHKIT_PROVIDER)

    return { resolvedLogin, provider }
  }

  app.get(`${prefix}/login`, c => {
    applyNoStoreHeaders(c)

    const returnTo = sanitizeReturnTo(
      c.req.query('returnTo'),
      deps.defaultReturnTo,
    )
    const { state, cookieValue } = createSignedStateCookieValue({
      returnTo,
      cookiePassword: deps.cookiePassword,
      nowMs: deps.now(),
    })

    appendSetCookie(
      c,
      serializeStateCookieHeader(cookieValue, deps.cookieConfig, prefix),
    )

    const { resolvedLogin, provider } = resolveLoginParams(c)

    const authUrl = deps.workos.userManagement.getAuthorizationUrl({
      clientId: deps.clientId,
      redirectUri: deps.redirectUri,
      state,
      ...(provider === undefined ? {} : { provider }),
      ...(resolvedLogin.organizationId === undefined
        ? {}
        : { organizationId: resolvedLogin.organizationId }),
      ...(resolvedLogin.connectionId === undefined
        ? {}
        : { connectionId: resolvedLogin.connectionId }),
      ...(resolvedLogin.screenHint === undefined
        ? {}
        : { screenHint: resolvedLogin.screenHint }),
    })

    return c.redirect(authUrl, 302)
  })

  app.get(`${prefix}/callback`, async c => {
    applyNoStoreHeaders(c)
    // Always clear the login CSRF state cookie immediately regardless of outcome.
    appendSetCookie(c, clearStateCookieHeader(deps.cookieConfig, prefix))

    const errorParam = c.req.query('error')
    const code = c.req.query('code')
    const stateParam = c.req.query('state')

    if (errorParam || !code) {
      return c.json({ error: 'Authentication failed' }, 400)
    }

    const stateCookieValue = parseCookieValue(
      c.req.header('cookie'),
      deps.cookieConfig.stateCookieName,
    )
    const verifiedState = verifySignedStateCookieValue({
      cookieValue: stateCookieValue,
      expectedState: stateParam,
      cookiePassword: deps.cookiePassword,
      nowMs: deps.now(),
    })

    if (!verifiedState) {
      return c.json({ error: 'Invalid or expired authentication state' }, 400)
    }

    let exchange: Awaited<
      ReturnType<WorkOSClientLike['userManagement']['authenticateWithCode']>
    >
    try {
      const userAgent = c.req.header('user-agent')
      exchange = await deps.workos.userManagement.authenticateWithCode({
        clientId: deps.clientId,
        code,
        ...(userAgent ? { userAgent } : {}),
        session: {
          sealSession: true,
          cookiePassword: deps.cookiePassword,
        },
      })
    } catch {
      return c.json({ error: 'Authentication failed' }, 401)
    }

    if (!exchange.sealedSession) {
      return c.json({ error: 'Authentication failed' }, 500)
    }

    const context = await deps.buildContextFromCodeExchange(
      exchange,
      exchange.sealedSession,
    )
    if (!context) {
      return c.json({ error: 'Authentication failed' }, 401)
    }

    if (deps.onLogin) {
      try {
        const loginOutcome = await deps.onLogin(context)
        if (loginOutcome === false) {
          return c.json({ error: 'Login forbidden' }, 403)
        }
      } catch {
        return c.json({ error: 'Login forbidden' }, 403)
      }
    }

    deps.recordMintedCookie(exchange.sealedSession)
    appendSetCookie(
      c,
      serializeSessionCookieHeader(exchange.sealedSession, deps.cookieConfig),
    )

    return c.redirect(verifiedState.returnTo, 302)
  })

  app.get(`${prefix}/session`, async c => {
    applyNoStoreHeaders(c)

    const sealedCookie = parseCookieValue(
      c.req.header('cookie'),
      deps.cookieConfig.name,
    )
    const resolved = await deps.resolveHttpSession(sealedCookie, {
      allowRefresh: true,
    })

    if (resolved.rotatedSealedSession) {
      appendSetCookie(
        c,
        serializeSessionCookieHeader(
          resolved.rotatedSealedSession,
          deps.cookieConfig,
        ),
      )
    } else if (resolved.shouldClearCookie && sealedCookie) {
      appendSetCookie(c, clearSessionCookieHeader(deps.cookieConfig))
    }

    const body: WorkOSSessionEnvelope =
      resolved.authenticated && resolved.publicSession
        ? { authenticated: true, session: resolved.publicSession }
        : { authenticated: false, session: null }

    return c.json(body, 200)
  })

  app.post(`${prefix}/refresh`, async c => {
    applyNoStoreHeaders(c)

    if (!hasAllowedOrigin(c, deps.allowedOrigins, allowOriginlessNative)) {
      return c.json({ error: 'Forbidden origin' }, 403)
    }

    const sealedCookie = parseCookieValue(
      c.req.header('cookie'),
      deps.cookieConfig.name,
    )
    if (!sealedCookie) {
      const body: WorkOSSessionEnvelope = {
        authenticated: false,
        session: null,
      }
      return c.json(body, 401)
    }

    const refreshed = await deps.refreshSealedSession(sealedCookie)

    if (refreshed.authenticated && refreshed.publicSession) {
      if (refreshed.rotatedSealedSession) {
        appendSetCookie(
          c,
          serializeSessionCookieHeader(
            refreshed.rotatedSealedSession,
            deps.cookieConfig,
          ),
        )
      }
      const body: WorkOSSessionEnvelope = {
        authenticated: true,
        session: refreshed.publicSession,
      }
      return c.json(body, 200)
    }

    if (refreshed.retryableFailure) {
      return c.json({ error: 'Temporary authentication refresh failure' }, 503)
    }

    if (refreshed.shouldClearCookie) {
      appendSetCookie(c, clearSessionCookieHeader(deps.cookieConfig))
    }

    const body: WorkOSSessionEnvelope = {
      authenticated: false,
      session: null,
    }
    return c.json(body, 401)
  })

  app.post(`${prefix}/switch-organization`, async c => {
    applyNoStoreHeaders(c)

    if (!hasAllowedOrigin(c, deps.allowedOrigins, allowOriginlessNative)) {
      return c.json({ error: 'Forbidden origin' }, 403)
    }

    const sealedCookie = parseCookieValue(
      c.req.header('cookie'),
      deps.cookieConfig.name,
    )
    if (!sealedCookie) {
      return c.json({ error: 'Unauthenticated' }, 401)
    }

    let rawJson: unknown
    try {
      rawJson = await c.req.json()
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400)
    }

    const parsedBody = SwitchOrganizationSchema.safeParse(rawJson)
    if (!parsedBody.success) {
      return c.json({ error: 'Invalid organizationId' }, 400)
    }

    const refreshed = await deps.refreshSealedSession(
      sealedCookie,
      parsedBody.data.organizationId,
    )

    if (refreshed.authenticated && refreshed.publicSession) {
      if (refreshed.rotatedSealedSession) {
        appendSetCookie(
          c,
          serializeSessionCookieHeader(
            refreshed.rotatedSealedSession,
            deps.cookieConfig,
          ),
        )
      }
      const body: WorkOSSessionEnvelope = {
        authenticated: true,
        session: refreshed.publicSession,
      }
      return c.json(body, 200)
    }

    if (refreshed.retryableFailure) {
      return c.json({ error: 'Temporary organization switch failure' }, 503)
    }

    // Do NOT clear an otherwise valid session when switching to a disallowed org.
    const currentCheck = await deps.resolveHttpSession(sealedCookie, {
      allowRefresh: false,
    })
    if (currentCheck.authenticated) {
      return c.json({ error: 'Organization switch forbidden' }, 403)
    }

    if (refreshed.shouldClearCookie) {
      appendSetCookie(c, clearSessionCookieHeader(deps.cookieConfig))
    }

    return c.json({ error: 'Unauthenticated' }, 401)
  })

  app.post(`${prefix}/logout`, async c => {
    applyNoStoreHeaders(c)

    if (!hasAllowedOrigin(c, deps.allowedOrigins, allowOriginlessNative)) {
      return c.json({ error: 'Forbidden origin' }, 403)
    }

    let returnToPath: string | undefined
    const rawBody = await c.req.text()

    if (rawBody.trim().length > 0) {
      let decoded: unknown
      try {
        decoded = JSON.parse(rawBody)
      } catch {
        return c.json({ error: 'Invalid JSON body' }, 400)
      }

      const parsed = LogoutBodySchema.safeParse(decoded)
      if (!parsed.success) {
        return c.json({ error: 'Invalid logout request' }, 400)
      }

      if (parsed.data.returnTo !== undefined) {
        if (!isSafeRelativeReturnTo(parsed.data.returnTo)) {
          return c.json({ error: 'Invalid returnTo path' }, 400)
        }
        returnToPath = parsed.data.returnTo
      }
    }

    const sealedCookie = parseCookieValue(
      c.req.header('cookie'),
      deps.cookieConfig.name,
    )

    let logoutUrl: string | null = null
    let sessionId: string | undefined
    let userId: string | undefined
    let organizationId: string | undefined

    try {
      if (sealedCookie) {
        const resolved = await deps.resolveHttpSession(sealedCookie, {
          allowRefresh: false,
        })

        if (resolved.context) {
          sessionId = resolved.context.sessionId
          userId = resolved.context.workosUserId
          organizationId = resolved.context.organizationId ?? undefined
        }

        try {
          const cookieSession = deps.workos.userManagement.loadSealedSession({
            sessionData: sealedCookie,
            cookiePassword: deps.cookiePassword,
          })
          const absoluteReturnTo = returnToPath
            ? new URL(returnToPath, new URL(deps.redirectUri).origin).toString()
            : undefined
          logoutUrl = await cookieSession.getLogoutUrl(
            absoluteReturnTo === undefined
              ? undefined
              : { returnTo: absoluteReturnTo },
          )
        } catch {
          logoutUrl = null
        }

        if (sessionId === undefined && logoutUrl !== null) {
          try {
            const fallbackSessionId = new URL(logoutUrl).searchParams.get(
              'session_id',
            )
            if (fallbackSessionId && fallbackSessionId.length > 0) {
              sessionId = fallbackSessionId
            }
          } catch {
            // Ignore malformed logout URLs when extracting fallback session_id.
          }
        }

        if (sessionId && deps.workos.userManagement.revokeSession) {
          try {
            await deps.workos.userManagement.revokeSession({ sessionId })
          } catch (error) {
            console.error(
              '[TypeFerry/WorkOS] Remote WorkOS session revocation failed:',
              error,
            )
          }
        }
      }
    } finally {
      if (sessionId) {
        try {
          await deps.revocationStore.markSessionRevoked(
            sessionId,
            deps.revocationTtlMs,
          )
        } catch (error) {
          console.error(
            '[TypeFerry/WorkOS] Session revocation store write failed:',
            error,
          )
        }
        deps.evictSession(sessionId, userId)

        if (deps.onRevocation) {
          const event: WorkOSRevocationEvent = {
            type: 'logout',
            sessionId,
            ...(userId === undefined ? {} : { userId }),
            ...(organizationId === undefined ? {} : { organizationId }),
          }
          try {
            await deps.onRevocation(event)
          } catch (error) {
            console.error(
              '[TypeFerry/WorkOS] Logout revocation listener failed:',
              error,
            )
          }
        }
      }

      appendSetCookie(c, clearSessionCookieHeader(deps.cookieConfig))
    }

    const body: WorkOSLogoutEnvelope = { logoutUrl }
    return c.json(body, 200)
  })

  if (
    deps.nativeRedirectUris &&
    deps.nativeRedirectUris.size > 0 &&
    deps.wsTicketStore &&
    deps.wsTicketTtlMs !== undefined
  ) {
    const nativeRedirects = deps.nativeRedirectUris
    const wsTicketStore = deps.wsTicketStore
    const wsTicketTtlMs = deps.wsTicketTtlMs

    app.get(`${prefix}/native/login`, c => {
      applyNoStoreHeaders(c)

      const redirectUri = c.req.query('redirectUri')
      const codeChallenge = c.req.query('codeChallenge')
      const codeChallengeMethod = c.req.query('codeChallengeMethod')
      const state = c.req.query('state')

      if (!redirectUri || !nativeRedirects.has(redirectUri)) {
        return c.json({ error: 'Invalid redirectUri' }, 400)
      }
      if (
        !codeChallenge ||
        !CODE_CHALLENGE_PATTERN.test(codeChallenge) ||
        codeChallengeMethod !== 'S256'
      ) {
        return c.json({ error: 'Invalid PKCE code challenge' }, 400)
      }
      if (
        !state ||
        state.length > 512 ||
        hasControlChar(state)
      ) {
        return c.json({ error: 'Invalid state' }, 400)
      }

      const { resolvedLogin, provider } = resolveLoginParams(c)

      const authUrl = deps.workos.userManagement.getAuthorizationUrl({
        clientId: deps.clientId,
        redirectUri,
        state,
        codeChallenge,
        codeChallengeMethod: 'S256',
        ...(provider === undefined ? {} : { provider }),
        ...(resolvedLogin.organizationId === undefined
          ? {}
          : { organizationId: resolvedLogin.organizationId }),
        ...(resolvedLogin.connectionId === undefined
          ? {}
          : { connectionId: resolvedLogin.connectionId }),
        ...(resolvedLogin.screenHint === undefined
          ? {}
          : { screenHint: resolvedLogin.screenHint }),
      })

      return c.redirect(authUrl, 302)
    })

    app.post(`${prefix}/native/exchange`, async c => {
      applyNoStoreHeaders(c)

      if (!hasAllowedOrigin(c, deps.allowedOrigins, true)) {
        return c.json({ error: 'Forbidden origin' }, 403)
      }

      let rawJson: unknown
      try {
        rawJson = await c.req.json()
      } catch {
        return c.json({ error: 'Invalid JSON body' }, 400)
      }

      const parsed = NativeExchangeBodySchema.safeParse(rawJson)
      if (
        !parsed.success ||
        !nativeRedirects.has(parsed.data.redirectUri)
      ) {
        return c.json({ error: 'Invalid native exchange request' }, 400)
      }

      let exchange: Awaited<
        ReturnType<WorkOSClientLike['userManagement']['authenticateWithCode']>
      >
      try {
        const userAgent = c.req.header('user-agent')
        exchange = await deps.workos.userManagement.authenticateWithCode({
          clientId: deps.clientId,
          code: parsed.data.code,
          codeVerifier: parsed.data.codeVerifier,
          ...(userAgent ? { userAgent } : {}),
          session: {
            sealSession: true,
            cookiePassword: deps.cookiePassword,
          },
        })
      } catch {
        return c.json({ error: 'Authentication failed' }, 401)
      }

      if (!exchange.sealedSession) {
        return c.json({ error: 'Authentication failed' }, 500)
      }

      const baseContext = await deps.buildContextFromCodeExchange(
        exchange,
        exchange.sealedSession,
      )
      if (!baseContext) {
        return c.json({ error: 'Authentication failed' }, 401)
      }

      if (deps.onLogin) {
        try {
          const loginOutcome = await deps.onLogin(baseContext)
          if (loginOutcome === false) {
            return c.json({ error: 'Login forbidden' }, 403)
          }
        } catch {
          return c.json({ error: 'Login forbidden' }, 403)
        }
      }

      const finalContext = await deps.finalizeAuthContext(baseContext)
      if (!finalContext) {
        return c.json({ error: 'Login forbidden' }, 403)
      }

      deps.recordMintedCookie(exchange.sealedSession)
      appendSetCookie(
        c,
        serializeSessionCookieHeader(exchange.sealedSession, deps.cookieConfig),
      )

      const body: WorkOSSessionEnvelope = {
        authenticated: true,
        session: deps.toPublicSession(finalContext),
      }
      return c.json(body, 200)
    })

    app.post(`${prefix}/ws-ticket`, async c => {
      applyNoStoreHeaders(c)

      if (!hasAllowedOrigin(c, deps.allowedOrigins, true)) {
        return c.json({ error: 'Forbidden origin' }, 403)
      }

      const sealedCookie = parseCookieValue(
        c.req.header('cookie'),
        deps.cookieConfig.name,
      )
      const resolved = await deps.resolveHttpSession(sealedCookie, {
        allowRefresh: true,
      })

      if (resolved.rotatedSealedSession) {
        appendSetCookie(
          c,
          serializeSessionCookieHeader(
            resolved.rotatedSealedSession,
            deps.cookieConfig,
          ),
        )
      } else if (resolved.shouldClearCookie && sealedCookie) {
        appendSetCookie(c, clearSessionCookieHeader(deps.cookieConfig))
      }

      if (resolved.retryableFailure) {
        return c.json({ error: 'Temporary authentication refresh failure' }, 503)
      }

      if (!resolved.authenticated || !resolved.context) {
        return c.json({ error: 'Unauthenticated' }, 401)
      }

      const ticket = randomBytes(WS_TICKET_BYTES).toString('base64url')
      const nowMs = deps.now()
      const record: WorkOSWebSocketTicketRecord = {
        workosUser: resolved.context.workosUser,
        sessionId: resolved.context.sessionId,
        organizationId: resolved.context.organizationId,
        role: resolved.context.role,
        roles: resolved.context.roles,
        permissions: resolved.context.permissions,
        ...(resolved.context.impersonator === undefined
          ? {}
          : { impersonator: resolved.context.impersonator }),
        issuedAtMs: nowMs,
      }

      try {
        await wsTicketStore.issue(sha256Hex(ticket), record, wsTicketTtlMs)
      } catch {
        return c.json({ error: 'Ticket issuance unavailable' }, 503)
      }

      const body: WorkOSWebSocketTicketEnvelope = {
        ticket,
        expiresAt: nowMs + wsTicketTtlMs,
      }
      return c.json(body, 200)
    })
  }

  if (deps.webhooks) {
    const webhookDeps: WorkOSWebhookRouteDeps = {
      workos: deps.workos,
      webhooks: deps.onRevocation
        ? {
            ...deps.webhooks,
            onRevocation: deps.onRevocation,
          }
        : deps.webhooks,
      revocationStore: deps.revocationStore,
      revocationTtlMs: deps.revocationTtlMs,
      now: deps.now,
      evictSession: deps.evictSession,
      evictUser: deps.evictUser,
      evictOrganizationMember: deps.evictOrganizationMember,
    }
    app.post(`${prefix}/webhook`, createWebhookRouteHandler(webhookDeps))
  }
}
