import { createPublicKey, type KeyObject, verify } from 'node:crypto'

import type { OAuthProvider, OAuthUserProfile } from './types'

const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token'
const GOOGLE_JWKS_URI = 'https://www.googleapis.com/oauth2/v3/certs'
const GOOGLE_ISSUERS = new Set([
  'accounts.google.com',
  'https://accounts.google.com',
])

const DEFAULT_REDIRECT_URI = 'postmessage'
const HTTP_TIMEOUT_MS = 10_000
const CLOCK_SKEW_SECONDS = 300
const MAX_TOKEN_LIFETIME_SECONDS = 86_400

const DEFAULT_JWKS_CACHE_TTL_MS = 3_600_000
const MIN_JWKS_CACHE_TTL_MS = 60_000
const MAX_JWKS_CACHE_TTL_MS = 86_400_000
const JWKS_REFRESH_COOLDOWN_MS = 30_000

const BASE64URL_SEGMENT_PATTERN = /^[A-Za-z0-9_-]+$/
const CACHE_CONTROL_MAX_AGE_PATTERN = /(?:^|,)\s*max-age\s*=\s*(\d+)/i
const AGE_HEADER_PATTERN = /^\s*(\d+)\s*$/

/**
 * Configuration for {@link GoogleOAuthProvider}.
 */
export interface GoogleOAuthConfig {
  clientId: string
  clientSecret: string
  /**
   * Redirect URI for the OAuth flow.
   * Defaults to `'postmessage'` for popup-based flows.
   */
  redirectUri?: string
}

interface GoogleJwkEntry {
  kty?: unknown
  alg?: unknown
  kid?: unknown
  n?: unknown
  e?: unknown
  use?: unknown
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function decodeJwtJsonSegment(segment: string): Record<string, unknown> {
  if (!BASE64URL_SEGMENT_PATTERN.test(segment)) {
    throw new Error('Malformed Google ID token segment')
  }

  const decoded = Buffer.from(segment, 'base64url')
  if (decoded.toString('base64url') !== segment) {
    throw new Error('Non-canonical Google ID token segment')
  }

  const parsed: unknown = JSON.parse(decoded.toString('utf8'))
  if (!isPlainObject(parsed)) {
    throw new Error('Google ID token segment must decode to a JSON object')
  }

  return parsed
}

function parseJwksCacheTtlMs(
  cacheControl: string | null,
  ageHeader: string | null,
): number {
  if (!cacheControl) {
    return DEFAULT_JWKS_CACHE_TTL_MS
  }

  const maxAgeMatch = CACHE_CONTROL_MAX_AGE_PATTERN.exec(cacheControl)
  if (!maxAgeMatch?.[1]) {
    return DEFAULT_JWKS_CACHE_TTL_MS
  }

  const maxAgeSeconds = Number(maxAgeMatch[1])
  if (!Number.isFinite(maxAgeSeconds)) {
    return DEFAULT_JWKS_CACHE_TTL_MS
  }

  let remainingSeconds = maxAgeSeconds
  if (ageHeader) {
    const ageMatch = AGE_HEADER_PATTERN.exec(ageHeader)
    if (ageMatch?.[1]) {
      const ageSeconds = Number(ageMatch[1])
      if (Number.isFinite(ageSeconds)) {
        remainingSeconds = Math.max(0, maxAgeSeconds - ageSeconds)
      }
    }
  }

  const ttlMs = remainingSeconds * 1000
  return Math.min(
    MAX_JWKS_CACHE_TTL_MS,
    Math.max(MIN_JWKS_CACHE_TTL_MS, ttlMs),
  )
}

function parseGoogleJwks(payload: unknown): Map<string, KeyObject> {
  if (!isPlainObject(payload) || !Array.isArray(payload.keys)) {
    throw new Error('Google JWKS response is missing a keys array')
  }

  const keys = new Map<string, KeyObject>()

  for (const entry of payload.keys as GoogleJwkEntry[]) {
    if (
      !isPlainObject(entry) ||
      entry.kty !== 'RSA' ||
      (entry.alg !== undefined && entry.alg !== 'RS256') ||
      typeof entry.kid !== 'string' ||
      entry.kid.length === 0 ||
      typeof entry.n !== 'string' ||
      entry.n.length === 0 ||
      typeof entry.e !== 'string' ||
      entry.e.length === 0 ||
      (entry.use !== undefined && entry.use !== 'sig')
    ) {
      continue
    }

    try {
      const publicKey = createPublicKey({
        key: { kty: 'RSA', n: entry.n, e: entry.e },
        format: 'jwk',
      })
      keys.set(entry.kid, publicKey)
    } catch {
      // Skip malformed JWK entries so one bad key does not invalidate valid keys.
    }
  }

  if (keys.size === 0) {
    throw new Error('Google JWKS response contained no valid RSA signing keys')
  }

  return keys
}

/**
 * Google OAuth provider that exchanges authorization codes for
 * verified user profiles via the Google Identity Platform.
 *
 * @example
 * ```ts
 * const google = new GoogleOAuthProvider({
 *   clientId: process.env.GOOGLE_CLIENT_ID,
 *   clientSecret: process.env.GOOGLE_CLIENT_SECRET,
 * })
 *
 * const profile = await google.exchangeCode(code)
 * // -> { providerId, provider: 'google', email, name, picture, ... }
 * ```
 */
export class GoogleOAuthProvider implements OAuthProvider {
  readonly name = 'google' as const
  private readonly clientId: string
  private readonly clientSecret: string
  private readonly redirectUri: string

  private jwksKeys = new Map<string, KeyObject>()
  private jwksExpiresAtMs = 0
  private lastForcedRefreshMs = Number.NEGATIVE_INFINITY
  private inFlightJwksFetch: Promise<Map<string, KeyObject>> | null = null

  constructor(config: GoogleOAuthConfig) {
    this.clientId = config.clientId
    this.clientSecret = config.clientSecret
    this.redirectUri = config.redirectUri ?? DEFAULT_REDIRECT_URI
  }

  /**
   * Exchange an authorization code with Google's token endpoint and verify
   * the returned RS256 ID token against Google's published JWKS keys.
   */
  async exchangeCode(code: string): Promise<OAuthUserProfile> {
    const idToken = await this.fetchIdToken(code)
    const payload = await this.verifyIdToken(idToken)
    const sub = payload.sub

    if (typeof sub !== 'string' || sub.length === 0) {
      throw new Error('Google ID token has no subject')
    }

    return {
      providerId: sub,
      provider: this.name,
      ...(typeof payload.email === 'string' ? { email: payload.email } : {}),
      ...(typeof payload.email_verified === 'boolean'
        ? { emailVerified: payload.email_verified }
        : {}),
      ...(typeof payload.name === 'string' ? { name: payload.name } : {}),
      ...(typeof payload.picture === 'string'
        ? { picture: payload.picture }
        : {}),
      raw: payload,
    }
  }

  private async fetchIdToken(code: string): Promise<string> {
    const body = new URLSearchParams({
      code,
      client_id: this.clientId,
      client_secret: this.clientSecret,
      redirect_uri: this.redirectUri,
      grant_type: 'authorization_code',
    })

    const response = await fetch(GOOGLE_TOKEN_ENDPOINT, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    })

    if (!response.ok) {
      throw new Error(`Google token exchange failed with status ${response.status}`)
    }

    const data: unknown = await response.json()
    if (
      !isPlainObject(data) ||
      typeof data.id_token !== 'string' ||
      data.id_token.length === 0
    ) {
      throw new Error('Google did not return an ID token')
    }

    return data.id_token
  }

  private async verifyIdToken(
    idToken: string,
  ): Promise<Record<string, unknown>> {
    const segments = idToken.split('.')
    if (segments.length !== 3) {
      throw new Error('Invalid Google ID token format')
    }

    const [headerSegment, payloadSegment, signatureSegment] = segments
    if (!headerSegment || !payloadSegment || !signatureSegment) {
      throw new Error('Invalid Google ID token format')
    }

    const header = decodeJwtJsonSegment(headerSegment)
    if (header.alg !== 'RS256') {
      throw new Error('Unsupported Google ID token algorithm')
    }

    if (typeof header.kid !== 'string' || header.kid.length === 0) {
      throw new Error('Google ID token missing key identifier')
    }

    if (!BASE64URL_SEGMENT_PATTERN.test(signatureSegment)) {
      throw new Error('Malformed Google ID token signature')
    }

    const signatureBytes = Buffer.from(signatureSegment, 'base64url')
    if (signatureBytes.toString('base64url') !== signatureSegment) {
      throw new Error('Non-canonical Google ID token signature')
    }

    const publicKey = await this.getSigningKey(header.kid)
    const signatureValid = verify(
      'RSA-SHA256',
      Buffer.from(`${headerSegment}.${payloadSegment}`, 'utf8'),
      publicKey,
      signatureBytes,
    )

    if (!signatureValid) {
      throw new Error('Invalid Google ID token signature')
    }

    const payload = decodeJwtJsonSegment(payloadSegment)
    this.validateClaims(payload)

    return payload
  }

  private validateClaims(payload: Record<string, unknown>): void {
    if (typeof payload.iss !== 'string' || !GOOGLE_ISSUERS.has(payload.iss)) {
      throw new Error('Invalid Google ID token issuer')
    }

    if (!this.matchesAudience(payload)) {
      throw new Error('Invalid Google ID token audience')
    }

    const nowSeconds = Math.floor(Date.now() / 1000)
    const exp = payload.exp

    if (typeof exp !== 'number' || !Number.isFinite(exp)) {
      throw new Error('Google ID token missing expiration')
    }

    if (nowSeconds >= exp + CLOCK_SKEW_SECONDS) {
      throw new Error('Google ID token has expired')
    }

    if (exp > nowSeconds + MAX_TOKEN_LIFETIME_SECONDS + CLOCK_SKEW_SECONDS) {
      throw new Error('Google ID token expiration exceeds maximum lifetime')
    }

    if (payload.nbf !== undefined) {
      if (
        typeof payload.nbf !== 'number' ||
        !Number.isFinite(payload.nbf) ||
        nowSeconds + CLOCK_SKEW_SECONDS < payload.nbf
      ) {
        throw new Error('Google ID token is not yet valid')
      }
    }

    if (payload.iat !== undefined) {
      if (
        typeof payload.iat !== 'number' ||
        !Number.isFinite(payload.iat) ||
        payload.iat > nowSeconds + CLOCK_SKEW_SECONDS
      ) {
        throw new Error('Google ID token issued-at claim is invalid')
      }

      if (exp - payload.iat > MAX_TOKEN_LIFETIME_SECONDS) {
        throw new Error('Google ID token lifetime exceeds maximum allowed')
      }
    }

    if (typeof payload.sub !== 'string' || payload.sub.length === 0) {
      throw new Error('Google ID token has no subject')
    }
  }

  private matchesAudience(payload: Record<string, unknown>): boolean {
    if (typeof this.clientId !== 'string' || this.clientId.length === 0) {
      return false
    }

    if (typeof payload.aud === 'string') {
      return payload.aud === this.clientId
    }

    if (Array.isArray(payload.aud)) {
      return (
        payload.aud.includes(this.clientId) && payload.azp === this.clientId
      )
    }

    return false
  }

  private async getSigningKey(kid: string): Promise<KeyObject> {
    const now = Date.now()

    if (now < this.jwksExpiresAtMs) {
      const cachedKey = this.jwksKeys.get(kid)
      if (cachedKey) {
        return cachedKey
      }

      // Allow one cooldown-bounded refresh on unknown kid to pick up key rotation.
      if (now - this.lastForcedRefreshMs >= JWKS_REFRESH_COOLDOWN_MS) {
        this.lastForcedRefreshMs = now
        await this.refreshJwks()
        const refreshedKey = this.jwksKeys.get(kid)
        if (refreshedKey) {
          return refreshedKey
        }
      }

      throw new Error('Unknown Google ID token signing key')
    }

    await this.refreshJwks()
    const key = this.jwksKeys.get(kid)
    if (!key) {
      throw new Error('Unknown Google ID token signing key')
    }

    return key
  }

  private async refreshJwks(): Promise<Map<string, KeyObject>> {
    if (this.inFlightJwksFetch) {
      return this.inFlightJwksFetch
    }

    const fetchPromise = (async (): Promise<Map<string, KeyObject>> => {
      const response = await fetch(GOOGLE_JWKS_URI, {
        method: 'GET',
        headers: { accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      })

      if (!response.ok) {
        throw new Error(`Failed to fetch Google JWKS: ${response.status}`)
      }

      const payload: unknown = await response.json()
      const keys = parseGoogleJwks(payload)
      const ttlMs = parseJwksCacheTtlMs(
        response.headers.get('cache-control'),
        response.headers.get('age'),
      )

      this.jwksKeys = keys
      this.jwksExpiresAtMs = Date.now() + ttlMs
      return keys
    })()

    this.inFlightJwksFetch = fetchPromise
    try {
      return await fetchPromise
    } finally {
      this.inFlightJwksFetch = null
    }
  }
}
