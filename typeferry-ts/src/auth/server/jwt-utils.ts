import { createHmac, timingSafeEqual } from 'node:crypto'

import type { AccessTokenPayload, AuthConfig } from '../types'

/**
 * Maximum clock skew tolerated for token `iat` claims in seconds.
 */
export const JWT_CLOCK_SKEW_SECONDS = 5

type JwtAlgorithm = NonNullable<AuthConfig['algorithm']>

const DEFAULT_ALGORITHM: JwtAlgorithm = 'HS256'
const DEFAULT_ACCESS_TOKEN_EXPIRY_MINUTES = 15
const SECONDS_PER_MINUTE = 60

const BEARER_PREFIX_PATTERN = /^Bearer\s+/i
const BASE64URL_SEGMENT_PATTERN = /^[A-Za-z0-9_-]+$/

const HMAC_ALGORITHMS = new Map<JwtAlgorithm, string>([
  ['HS256', 'sha256'],
  ['HS384', 'sha384'],
  ['HS512', 'sha512'],
])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function encodeJsonBase64Url(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
}

function decodeJsonBase64Url(segment: string): Record<string, unknown> | null {
  if (!BASE64URL_SEGMENT_PATTERN.test(segment)) {
    return null
  }

  const decodedBytes = Buffer.from(segment, 'base64url')
  if (decodedBytes.toString('base64url') !== segment) {
    return null
  }

  const parsed: unknown = JSON.parse(decodedBytes.toString('utf8'))
  return isPlainObject(parsed) ? parsed : null
}

function splitJwtSegments(
  token: string,
): readonly [string, string, string] | null {
  const cleanToken = token.replace(BEARER_PREFIX_PATTERN, '')
  const segments = cleanToken.split('.')

  if (segments.length !== 3) {
    return null
  }

  const [headerSegment, payloadSegment, signatureSegment] = segments
  if (
    !headerSegment ||
    !payloadSegment ||
    !signatureSegment ||
    !BASE64URL_SEGMENT_PATTERN.test(headerSegment) ||
    !BASE64URL_SEGMENT_PATTERN.test(payloadSegment) ||
    !BASE64URL_SEGMENT_PATTERN.test(signatureSegment)
  ) {
    return null
  }

  return [headerSegment, payloadSegment, signatureSegment]
}

function resolveDigestAlgorithm(algorithm: AuthConfig['algorithm']): string {
  const resolved = algorithm ?? DEFAULT_ALGORITHM
  const digest = HMAC_ALGORITHMS.get(resolved)

  if (!digest) {
    throw new Error(`Unsupported JWT algorithm: ${String(resolved)}`)
  }

  return digest
}

/**
 * Sign an access token with the configured HMAC algorithm.
 * Always embeds an explicit `alg` header and rejects unsupported algorithms.
 *
 * @param payload - Token payload to sign
 * @param config - Auth configuration with secret and algorithm
 * @returns Signed compact JWT string
 */
export function signAccessToken(
  payload: AccessTokenPayload,
  config: AuthConfig,
): string {
  if (!isPlainObject(payload)) {
    throw new Error('JWT payload must be a plain object')
  }

  if (typeof config.secret !== 'string' || config.secret.length === 0) {
    throw new Error('JWT secret must not be empty')
  }

  const algorithm = config.algorithm ?? DEFAULT_ALGORITHM
  const digestAlgorithm = resolveDigestAlgorithm(algorithm)

  const headerSegment = encodeJsonBase64Url({ alg: algorithm, typ: 'JWT' })
  const normalizedPayload =
    payload.iat === undefined
      ? { ...payload, iat: Math.floor(Date.now() / 1000) }
      : payload
  const payloadSegment = encodeJsonBase64Url(normalizedPayload)

  const signingInput = `${headerSegment}.${payloadSegment}`
  const signatureSegment = createHmac(digestAlgorithm, config.secret)
    .update(signingInput, 'utf8')
    .digest('base64url')

  return `${signingInput}.${signatureSegment}`
}

/**
 * Verify and decode an HMAC access token.
 * Enforces an explicit algorithm match to prevent algorithm confusion attacks
 * and checks signature bytes in constant time.
 *
 * @param token - JWT to verify (may include a case-insensitive `'Bearer '` prefix)
 * @param config - Auth configuration with secret, algorithm, and expiry policy
 * @returns Decoded payload if valid, null otherwise
 */
export function verifyAccessToken(
  token: string,
  config: AuthConfig,
): AccessTokenPayload | null {
  try {
    if (
      typeof token !== 'string' ||
      typeof config.secret !== 'string' ||
      config.secret.length === 0
    ) {
      return null
    }

    const algorithm = config.algorithm ?? DEFAULT_ALGORITHM
    const digestAlgorithm = HMAC_ALGORITHMS.get(algorithm)
    if (!digestAlgorithm) {
      return null
    }

    const segments = splitJwtSegments(token)
    if (!segments) {
      return null
    }

    const [headerSegment, payloadSegment, signatureSegment] = segments
    const header = decodeJsonBase64Url(headerSegment)
    if (!header || header.alg !== algorithm) {
      return null
    }

    const providedSignature = Buffer.from(signatureSegment, 'base64url')
    if (providedSignature.toString('base64url') !== signatureSegment) {
      return null
    }

    const expectedSignature = createHmac(digestAlgorithm, config.secret)
      .update(`${headerSegment}.${payloadSegment}`, 'utf8')
      .digest()

    if (
      providedSignature.length !== expectedSignature.length ||
      !timingSafeEqual(providedSignature, expectedSignature)
    ) {
      return null
    }

    const payload = decodeJsonBase64Url(payloadSegment)
    if (!payload) {
      return null
    }

    const nowSeconds = Math.floor(Date.now() / 1000)
    const exp = payload.exp
    const iat = payload.iat
    const nbf = payload.nbf

    if (
      typeof exp !== 'number' ||
      !Number.isFinite(exp) ||
      nowSeconds >= exp
    ) {
      return null
    }

    if (
      nbf !== undefined &&
      (typeof nbf !== 'number' || !Number.isFinite(nbf) || nowSeconds < nbf)
    ) {
      return null
    }

    const expiryMinutes =
      config.accessTokenExpiryMinutes ?? DEFAULT_ACCESS_TOKEN_EXPIRY_MINUTES
    if (
      typeof expiryMinutes !== 'number' ||
      !Number.isFinite(expiryMinutes) ||
      expiryMinutes <= 0
    ) {
      return null
    }

    if (typeof iat !== 'number' || !Number.isFinite(iat)) {
      return null
    }

    if (nowSeconds >= iat + expiryMinutes * SECONDS_PER_MINUTE) {
      return null
    }

    if (iat > nowSeconds + JWT_CLOCK_SKEW_SECONDS) {
      return null
    }

    return payload as unknown as AccessTokenPayload
  } catch {
    return null
  }
}

/**
 * Decode a token without verifying its signature or claims.
 * Useful for reading claims from expired tokens or tokens signed by other parties.
 *
 * WARNING: Do not trust the contents without verification.
 *
 * @param token - JWT to decode (may include a case-insensitive `'Bearer '` prefix)
 * @returns Decoded payload if parseable, null otherwise
 */
export function decodeToken(token: string): AccessTokenPayload | null {
  try {
    if (typeof token !== 'string') {
      return null
    }

    const segments = splitJwtSegments(token)
    if (!segments) {
      return null
    }

    const [headerSegment, payloadSegment] = segments
    const header = decodeJsonBase64Url(headerSegment)
    const payload = decodeJsonBase64Url(payloadSegment)

    if (!header || !payload) {
      return null
    }

    return payload as unknown as AccessTokenPayload
  } catch {
    return null
  }
}
