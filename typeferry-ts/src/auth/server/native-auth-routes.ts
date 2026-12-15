import { type Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'

import { TOKEN_HEADER_KEY } from '../../utils'
import type { CookieOptions, DeviceInfo } from '../types'
import {
  clearRefreshTokenCookie,
  getRefreshTokenFromRequest,
  setRefreshTokenCookie,
} from './cookie-utils'
import { parseDeviceInfo } from './device-info'
import { NativeAuthHandoff, type NativeAuthGrantStore } from './native-handoff'

const DEFAULT_BODY_LIMIT_BYTES = 4_096
const DEFAULT_BASE_PATH = '/api/native/auth'

/** Token payload returned by application session minting/refresh callbacks. */
export interface NativeAuthIssuedSession {
  readonly accessToken: string
  readonly refreshToken: string
  readonly exp: number
  readonly iat: number
}

/** Custom HTTP path configuration for {@link registerNativeAuthRoutes}. */
export interface NativeAuthEndpoints {
  readonly basePath?: string
  readonly authorize?: string
  readonly exchange?: string
  readonly refresh?: string
  readonly logout?: string
}

/** Configurable error responses returned by native auth HTTP endpoints. */
export interface NativeAuthErrorMessages {
  readonly invalidRequest?: string
  readonly unauthenticatedAuthorize?: string
  readonly expiredGrant?: string
  readonly unavailableSession?: string
  readonly missingRefreshCookie?: string
  readonly crossSiteDenied?: string
}

/** Configuration accepted by {@link registerNativeAuthRoutes} and {@link createNativeAuthRoutes}. */
export interface NativeAuthRoutesOptions<TGrantValue> {
  /** Durable grant store backing PKCE authorization code creation & atomic consumption. */
  readonly grantStore: NativeAuthGrantStore<TGrantValue>
  /** Registered reverse-domain redirect URIs permitted for native handoff callbacks. */
  readonly redirectUris: readonly string[]
  /** Cookie configuration for the native HttpOnly refresh token cookie. */
  readonly cookie: CookieOptions
  /** Allowed browser origins permitted on credentialed/state-changing routes. */
  readonly allowedOrigins?: readonly string[]
  /** Route paths (default: `/api/native/auth/{authorize,exchange,refresh,logout}`). */
  readonly endpoints?: NativeAuthEndpoints
  /** Custom user-facing error copy overriding built-in defaults. */
  readonly errors?: NativeAuthErrorMessages
  /** Header carrying the authenticated browser bearer token (default: `x-api-key`). */
  readonly authHeaderName?: string
  /** Max JSON payload size accepted on native auth routes (default: `4_096`). */
  readonly bodyLimitBytes?: number
  /** Deterministic clock hook forwarded to `NativeAuthHandoff`. */
  readonly now?: () => number
  /** Extracts authenticated browser identity from the authorize request header token. */
  readonly authenticateAuthorizeToken: (
    token: string,
    context: Context,
  ) => Promise<TGrantValue | null | undefined>
  /** Exchanges an atomic PKCE grant value into a fresh native session + tokens. */
  readonly createSessionFromGrant: (params: {
    readonly value: TGrantValue
    readonly deviceInfo: DeviceInfo
    readonly context: Context
  }) => Promise<NativeAuthIssuedSession | null>
  /** Rotates an incoming native refresh cookie into a fresh session + tokens. */
  readonly refreshSession: (params: {
    readonly refreshToken: string
    readonly deviceInfo: DeviceInfo
    readonly context: Context
  }) => Promise<NativeAuthIssuedSession | null>
  /** Revokes the active session family matching `refreshToken` on logout. */
  readonly revokeRefreshToken: (
    refreshToken: string,
    context: Context,
  ) => Promise<void>
}

function readDeviceInfo(c: Context): DeviceInfo {
  const userAgent = c.req.header('user-agent')
  const forwardedFor = c.req.header('x-forwarded-for')

  return parseDeviceInfo({
    headers: {
      ...(userAgent ? { 'user-agent': userAgent } : {}),
      ...(forwardedFor ? { 'x-forwarded-for': forwardedFor } : {}),
    },
  })
}

function readCookieToken(
  c: Context,
  cookieName: string,
): string | undefined {
  const cookie = c.req.header('cookie')
  if (!cookie) return undefined

  try {
    return getRefreshTokenFromRequest({ headers: { cookie } }, cookieName)
  } catch {
    return undefined
  }
}

function resolveResponseCookieAdapter(c: Context) {
  return { setHeader: (name: string, value: string) => c.header(name, value) }
}

function isJsonContentType(c: Context): boolean {
  const raw = c.req.header('content-type')
  if (!raw) return false
  const mime = raw.split(';', 1)[0]?.trim().toLowerCase()
  return mime === 'application/json'
}

function isAllowedNativeOrigin(
  c: Context,
  allowedOrigins: readonly string[] | undefined,
): boolean {
  const secFetchSite = c.req.header('sec-fetch-site')?.trim().toLowerCase()
  if (
    secFetchSite !== undefined &&
    secFetchSite !== 'same-origin' &&
    secFetchSite !== 'none'
  ) {
    return false
  }

  const origin = c.req.header('origin')
  if (origin === undefined) return true
  if (!origin || origin.includes(',')) return false

  if (allowedOrigins && allowedOrigins.length > 0) {
    return allowedOrigins.includes(origin)
  }

  try {
    return origin === new URL(c.req.url).origin
  } catch {
    return false
  }
}

/**
 * Registers TypeFerry's native PKCE handoff, token exchange, cookie refresh,
 * and logout Hono routes onto `app` with strict header, size, and CSRF guards.
 */
export function registerNativeAuthRoutes<TGrantValue>(
  app: Hono,
  options: NativeAuthRoutesOptions<TGrantValue>,
): void {
  if (options.redirectUris.length === 0) {
    throw new Error('registerNativeAuthRoutes requires at least one redirectUri')
  }

  const basePath = (options.endpoints?.basePath ?? DEFAULT_BASE_PATH).replace(
    /\/+$/u,
    '',
  )
  const endpoints = {
    authorize: options.endpoints?.authorize ?? `${basePath}/authorize`,
    exchange: options.endpoints?.exchange ?? `${basePath}/exchange`,
    refresh: options.endpoints?.refresh ?? `${basePath}/refresh`,
    logout: options.endpoints?.logout ?? `${basePath}/logout`,
  }
  const errors = {
    invalidRequest:
      options.errors?.invalidRequest ?? 'Invalid native sign-in request.',
    unauthenticatedAuthorize:
      options.errors?.unauthenticatedAuthorize ??
      'Sign in before continuing to the app.',
    expiredGrant:
      options.errors?.expiredGrant ??
      'This sign-in request has expired. Start again in the app.',
    unavailableSession:
      options.errors?.unavailableSession ??
      'This sign-in session is no longer available.',
    missingRefreshCookie:
      options.errors?.missingRefreshCookie ?? 'Sign in again to continue.',
    crossSiteDenied:
      options.errors?.crossSiteDenied ??
      'Cross-site native session request denied.',
  }

  const authHeaderName = options.authHeaderName ?? TOKEN_HEADER_KEY
  const [firstRedirectUri, ...restRedirectUris] = options.redirectUris
  const redirectUriSchema = z.enum([firstRedirectUri!, ...restRedirectUris])

  const authorizationSchema = z
    .object({
      challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
      redirectUri: redirectUriSchema,
      state: z.string().min(1).max(512),
    })
    .strict()

  const exchangeSchema = z
    .object({
      code: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
      codeVerifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/u),
      redirectUri: redirectUriSchema,
    })
    .strict()

  const handoff = new NativeAuthHandoff<TGrantValue>({
    store: options.grantStore,
    redirectUris: options.redirectUris,
    ...(options.now ? { now: options.now } : {}),
  })

  const csrfProtectedEndpoints = new Set<string>([
    endpoints.exchange,
    endpoints.refresh,
    endpoints.logout,
  ])
  const allEndpoints = new Set<string>([
    endpoints.authorize,
    endpoints.exchange,
    endpoints.refresh,
    endpoints.logout,
  ])
  const maxBodyBytes = options.bodyLimitBytes ?? DEFAULT_BODY_LIMIT_BYTES
  const sizeLimiter = bodyLimit({ maxSize: maxBodyBytes })

  for (const endpointPath of allEndpoints) {
    app.use(endpointPath, async (c, next) => {
      c.header('Cache-Control', 'no-store')
      c.header('Referrer-Policy', 'no-referrer')

      if (
        csrfProtectedEndpoints.has(endpointPath) &&
        !isAllowedNativeOrigin(c, options.allowedOrigins)
      ) {
        return c.json({ error: errors.crossSiteDenied }, 403)
      }

      await next()
    })

    app.use(endpointPath, sizeLimiter)
  }

  app.post(endpoints.authorize, async (c) => {
    if (!isJsonContentType(c)) {
      return c.json({ error: errors.invalidRequest }, 415)
    }
    const parsed = authorizationSchema.safeParse(
      await c.req.json().catch(() => null),
    )
    if (!parsed.success) {
      return c.json({ error: errors.invalidRequest }, 400)
    }

    const token = c.req.header(authHeaderName)
    const value = token
      ? await options.authenticateAuthorizeToken(token, c).catch(() => null)
      : null

    if (value === null || value === undefined) {
      return c.json({ error: errors.unauthenticatedAuthorize }, 401)
    }

    const callbackUrl = await handoff.authorize({
      ...parsed.data,
      value,
    })
    return c.json({ callbackUrl })
  })

  app.post(endpoints.exchange, async (c) => {
    if (!isJsonContentType(c)) {
      return c.json({ error: errors.invalidRequest }, 415)
    }
    const parsed = exchangeSchema.safeParse(
      await c.req.json().catch(() => null),
    )
    if (!parsed.success) {
      return c.json({ error: errors.invalidRequest }, 400)
    }

    const grantValue = await handoff
      .exchange({
        code: parsed.data.code,
        verifier: parsed.data.codeVerifier,
        redirectUri: parsed.data.redirectUri,
      })
      .catch(() => null)

    if (grantValue === null) {
      return c.json({ error: errors.expiredGrant }, 401)
    }

    const issued = await options.createSessionFromGrant({
      value: grantValue,
      deviceInfo: readDeviceInfo(c),
      context: c,
    })

    if (!issued) {
      return c.json({ error: errors.unavailableSession }, 401)
    }

    setRefreshTokenCookie(
      resolveResponseCookieAdapter(c),
      issued.refreshToken,
      options.cookie,
    )

    return c.json({
      token: issued.accessToken,
      exp: issued.exp,
      iat: issued.iat,
    })
  })

  app.post(endpoints.refresh, async (c) => {
    const refreshToken = readCookieToken(c, options.cookie.name)
    if (!refreshToken) {
      return c.json({ error: errors.missingRefreshCookie }, 401)
    }

    const issued = await options.refreshSession({
      refreshToken,
      deviceInfo: readDeviceInfo(c),
      context: c,
    })

    if (!issued) {
      clearRefreshTokenCookie(resolveResponseCookieAdapter(c), options.cookie)
      return c.json({ error: errors.missingRefreshCookie }, 401)
    }

    setRefreshTokenCookie(
      resolveResponseCookieAdapter(c),
      issued.refreshToken,
      options.cookie,
    )

    return c.json({
      token: issued.accessToken,
      exp: issued.exp,
      iat: issued.iat,
    })
  })

  app.post(endpoints.logout, async (c) => {
    const refreshToken = readCookieToken(c, options.cookie.name)
    if (refreshToken) {
      await options.revokeRefreshToken(refreshToken, c)
    }

    clearRefreshTokenCookie(resolveResponseCookieAdapter(c), options.cookie)
    return c.json({ success: true })
  })
}

/** Creates an isolated `Hono` router configured with {@link registerNativeAuthRoutes}. */
export function createNativeAuthRoutes<TGrantValue>(
  options: NativeAuthRoutesOptions<TGrantValue>,
): Hono {
  const router = new Hono()
  registerNativeAuthRoutes(router, options)
  return router
}
