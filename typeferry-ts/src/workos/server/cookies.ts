import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

import {
  WORKOS_DEFAULT_SESSION_COOKIE,
  WORKOS_DEFAULT_STATE_COOKIE,
} from '../shared/types'
import type { WorkOSCookieOptions } from './types'

const DEFAULT_SESSION_MAX_AGE_SECONDS = 14 * 24 * 60 * 60
const STATE_COOKIE_MAX_AGE_SECONDS = 10 * 60
const STATE_SIGNING_DOMAIN = 'typeferry-workos-login-state-v1'
const COOKIE_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const VALID_SAME_SITE = new Set<string>(['Lax', 'Strict'])

function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

/**
 * Resolved cookie configuration with explicit defaults applied symmetrically
 * to both cookie creation and cookie clearing.
 */
export interface ResolvedWorkOSCookieConfig {
  readonly name: string
  readonly stateCookieName: string
  readonly maxAgeSeconds: number
  readonly sameSite: 'Lax' | 'Strict'
  readonly secure: boolean
  readonly path: string
  readonly domain?: string
}

/**
 * Verified CSRF state payload restored from the signed login state cookie.
 */
export interface VerifiedLoginState {
  readonly state: string
  readonly returnTo: string
}

/**
 * Resolves WorkOS cookie defaults while preserving explicit caller policy.
 */
export function resolveCookieConfig(
  options: WorkOSCookieOptions = {},
): ResolvedWorkOSCookieConfig {
  const name = options.name ?? WORKOS_DEFAULT_SESSION_COOKIE
  const stateCookieName = options.stateCookieName ?? WORKOS_DEFAULT_STATE_COOKIE
  const sameSite = options.sameSite ?? 'Lax'
  const secure = options.secure ?? process.env.NODE_ENV === 'production'
  const maxAgeSeconds = options.maxAgeSeconds ?? DEFAULT_SESSION_MAX_AGE_SECONDS
  const path = options.path ?? '/'
  const domain = options.domain

  if (typeof name !== 'string' || !COOKIE_NAME_PATTERN.test(name)) {
    throw new Error('WorkOS cookie name must be a valid RFC 6265 cookie-name')
  }
  if (
    typeof stateCookieName !== 'string' ||
    !COOKIE_NAME_PATTERN.test(stateCookieName)
  ) {
    throw new Error(
      'WorkOS stateCookieName must be a valid RFC 6265 cookie-name',
    )
  }
  if (typeof sameSite !== 'string' || !VALID_SAME_SITE.has(sameSite)) {
    throw new Error('WorkOS cookie sameSite must be "Lax" or "Strict"')
  }
  if (!Number.isSafeInteger(maxAgeSeconds) || maxAgeSeconds <= 0) {
    throw new Error('WorkOS cookie maxAgeSeconds must be a positive integer')
  }
  if (
    typeof path !== 'string' ||
    !path.startsWith('/') ||
    hasControlCharacter(path) ||
    /\s/.test(path) ||
    path.includes(';')
  ) {
    throw new Error(
      'WorkOS cookie path must start with "/" and contain no control characters, whitespace, or semicolons',
    )
  }
  if (
    domain !== undefined &&
    (typeof domain !== 'string' ||
      domain.length === 0 ||
      hasControlCharacter(domain) ||
      /\s/.test(domain) ||
      domain.includes(';'))
  ) {
    throw new Error(
      'WorkOS cookie domain must be a non-empty string with no control characters, whitespace, or semicolons',
    )
  }

  return {
    name,
    stateCookieName,
    maxAgeSeconds,
    sameSite,
    secure,
    path,
    ...(domain === undefined ? {} : { domain }),
  }
}

/**
 * Validates that a `returnTo` path is a safe same-origin relative path.
 * Rejects protocol-relative URLs, backslashes, schemes, control characters,
 * and leading/trailing whitespace to prevent open redirects and header injection.
 */
export function isSafeRelativeReturnTo(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0) return false
  if (value !== value.trim()) return false
  if (hasControlCharacter(value)) return false
  if (!value.startsWith('/')) return false
  if (value.startsWith('//') || value.startsWith('/\\')) return false
  if (value.includes('\\')) return false

  return true
}

/**
 * Returns `candidate` when it is a safe relative path, otherwise `fallback`.
 */
export function sanitizeReturnTo(candidate: unknown, fallback: string): string {
  return isSafeRelativeReturnTo(candidate) ? candidate : fallback
}

function buildCookieHeader(
  name: string,
  encodedValue: string,
  attributes: {
    readonly path: string
    readonly maxAge: number
    readonly sameSite: 'Lax' | 'Strict'
    readonly secure: boolean
    readonly domain?: string
  },
): string {
  const parts = [
    `${name}=${encodedValue}`,
    'HttpOnly',
    `Path=${attributes.path}`,
    `Max-Age=${attributes.maxAge}`,
    `SameSite=${attributes.sameSite}`,
  ]

  if (attributes.secure) parts.push('Secure')
  if (attributes.domain) parts.push(`Domain=${attributes.domain}`)

  return parts.join('; ')
}

/**
 * Serializes a `Set-Cookie` header for the sealed WorkOS session cookie.
 */
export function serializeSessionCookieHeader(
  sealedSession: string,
  config: ResolvedWorkOSCookieConfig,
): string {
  return buildCookieHeader(config.name, encodeURIComponent(sealedSession), {
    path: config.path,
    maxAge: config.maxAgeSeconds,
    sameSite: config.sameSite,
    secure: config.secure,
    ...(config.domain === undefined ? {} : { domain: config.domain }),
  })
}

/**
 * Serializes a `Set-Cookie` clearing header with exact attribute symmetry.
 */
export function clearSessionCookieHeader(
  config: ResolvedWorkOSCookieConfig,
): string {
  return buildCookieHeader(config.name, '', {
    path: config.path,
    maxAge: 0,
    sameSite: config.sameSite,
    secure: config.secure,
    ...(config.domain === undefined ? {} : { domain: config.domain }),
  })
}

/**
 * Serializes a short-lived `HttpOnly` login CSRF state cookie scoped to `routePrefix`.
 * Always uses `SameSite=Lax` so top-level redirects from WorkOS AuthKit deliver it.
 */
export function serializeStateCookieHeader(
  cookieValue: string,
  config: ResolvedWorkOSCookieConfig,
  routePrefix: string,
): string {
  return buildCookieHeader(
    config.stateCookieName,
    encodeURIComponent(cookieValue),
    {
      path: routePrefix,
      maxAge: STATE_COOKIE_MAX_AGE_SECONDS,
      sameSite: 'Lax',
      secure: config.secure,
      ...(config.domain === undefined ? {} : { domain: config.domain }),
    },
  )
}

/**
 * Serializes a symmetric clearing header for the login CSRF state cookie.
 */
export function clearStateCookieHeader(
  config: ResolvedWorkOSCookieConfig,
  routePrefix: string,
): string {
  return buildCookieHeader(config.stateCookieName, '', {
    path: routePrefix,
    maxAge: 0,
    sameSite: 'Lax',
    secure: config.secure,
    ...(config.domain === undefined ? {} : { domain: config.domain }),
  })
}

/**
 * Extracts and URL-decodes a named cookie value from an HTTP `Cookie` header.
 */
export function parseCookieValue(
  cookieHeader: string | undefined,
  cookieName: string,
): string | undefined {
  if (!cookieHeader) return undefined

  const pairs = cookieHeader.split(';')
  for (const pair of pairs) {
    const trimmed = pair.trim()
    const separatorIndex = trimmed.indexOf('=')
    if (separatorIndex <= 0) continue

    const name = trimmed.slice(0, separatorIndex).trim()
    if (name !== cookieName) continue

    const rawValue = trimmed.slice(separatorIndex + 1)
    try {
      return decodeURIComponent(rawValue)
    } catch {
      return rawValue
    }
  }

  return undefined
}

function deriveStateSigningKey(cookiePassword: string): Buffer {
  return createHmac('sha256', cookiePassword)
    .update(STATE_SIGNING_DOMAIN, 'utf8')
    .digest()
}

function signStatePayload(encodedPayload: string, cookiePassword: string): string {
  return createHmac('sha256', deriveStateSigningKey(cookiePassword))
    .update(encodedPayload, 'utf8')
    .digest('base64url')
}

function constantTimeStringEqual(left: string, right: string): boolean {
  const leftBuf = Buffer.from(left, 'utf8')
  const rightBuf = Buffer.from(right, 'utf8')
  if (leftBuf.length !== rightBuf.length) return false
  return timingSafeEqual(leftBuf, rightBuf)
}

/**
 * Creates a fresh 256-bit CSPRNG login `state` and an HMAC-SHA256-authenticated
 * cookie value binding `state`, `returnTo`, and an expiration timestamp.
 */
export function createSignedStateCookieValue(options: {
  readonly returnTo: string
  readonly cookiePassword: string
  readonly nowMs?: number
}): { readonly state: string; readonly cookieValue: string } {
  const nowMs = options.nowMs ?? Date.now()
  const state = randomBytes(32).toString('base64url')
  const expMs = nowMs + STATE_COOKIE_MAX_AGE_SECONDS * 1000
  const encodedPayload = Buffer.from(
    JSON.stringify({ state, returnTo: options.returnTo, expMs }),
    'utf8',
  ).toString('base64url')
  const signature = signStatePayload(encodedPayload, options.cookiePassword)

  return {
    state,
    cookieValue: `${encodedPayload}.${signature}`,
  }
}

/**
 * Verifies the signed login state cookie signature, expiration, and
 * constant-time `state` equality. Returns `null` on any validation failure.
 */
export function verifySignedStateCookieValue(options: {
  readonly cookieValue: string | undefined
  readonly expectedState: string | undefined
  readonly cookiePassword: string
  readonly nowMs?: number
}): VerifiedLoginState | null {
  if (!options.cookieValue || !options.expectedState) return null

  const parts = options.cookieValue.split('.')
  const encodedPayload = parts[0]
  const providedSig = parts[1]

  if (parts.length !== 2 || !encodedPayload || !providedSig) return null

  const expectedSig = signStatePayload(encodedPayload, options.cookiePassword)
  if (!constantTimeStringEqual(providedSig, expectedSig)) return null

  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'))
  } catch {
    return null
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null
  }

  const record = parsed as Record<string, unknown>
  const state = record.state
  const returnTo = record.returnTo
  const expMs = record.expMs
  const nowMs = options.nowMs ?? Date.now()

  if (
    typeof state !== 'string' ||
    !isSafeRelativeReturnTo(returnTo) ||
    typeof expMs !== 'number' ||
    !Number.isFinite(expMs) ||
    expMs <= nowMs
  ) {
    return null
  }

  if (!constantTimeStringEqual(state, options.expectedState)) return null

  return { state, returnTo }
}
