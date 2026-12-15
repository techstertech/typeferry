import type { CookieOptions } from '../types'

/**
 * Response-like object that can set headers.
 */
interface ResponseLike {
  setHeader: (name: string, value: string) => void
}

/**
 * Request-like object that may contain cookies.
 */
interface RequestLike {
  cookies?: Record<string, string>
  headers?: { cookie?: string }
}

const COOKIE_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const UNSAFE_ATTRIBUTE_CHARS = /[\r\n\0;]/
const ALLOWED_SAME_SITE = new Map<string, string>([
  ['strict', 'Strict'],
  ['lax', 'Lax'],
  ['none', 'None'],
])

function validateAndBuildCookieAttributes(
  options: Pick<CookieOptions, 'name' | 'secure' | 'sameSite' | 'path'>,
): {
  readonly name: string
  readonly secure: boolean
  readonly sameSite: string
  readonly path: string
} {
  if (!options.name || !COOKIE_NAME_PATTERN.test(options.name)) {
    throw new Error(`Invalid cookie name: ${options.name}`)
  }

  const path = options.path ?? '/'
  if (!path.startsWith('/') || UNSAFE_ATTRIBUTE_CHARS.test(path)) {
    throw new Error(`Invalid cookie path: ${path}`)
  }

  const rawSameSite = options.sameSite ?? 'Lax'
  const sameSite = ALLOWED_SAME_SITE.get(rawSameSite.toLowerCase())
  if (!sameSite) {
    throw new Error(`Invalid SameSite cookie attribute: ${rawSameSite}`)
  }

  const secure = options.secure ?? process.env.NODE_ENV === 'production'
  if (sameSite === 'None' && !secure) {
    throw new Error('SameSite=None cookies require Secure=true')
  }

  return { name: options.name, secure, sameSite, path }
}

/**
 * Set an HttpOnly refresh token cookie.
 *
 * @param res - Response object with setHeader method
 * @param token - Refresh token value
 * @param options - Cookie configuration
 */
export function setRefreshTokenCookie(
  res: ResponseLike,
  token: string,
  options: CookieOptions,
): void {
  const maxAge = options.maxAgeDays * 24 * 60 * 60
  if (!Number.isFinite(maxAge) || maxAge < 0) {
    throw new RangeError('Cookie maxAgeDays must be a non-negative finite number')
  }
  const { name, secure, sameSite, path } = validateAndBuildCookieAttributes(options)

  // URL-encode token to handle special characters (;, =, etc.)
  const encodedToken = encodeURIComponent(token)

  const parts = [
    `${name}=${encodedToken}`,
    'HttpOnly',
    `Path=${path}`,
    `Max-Age=${Math.floor(maxAge)}`,
    `SameSite=${sameSite}`,
  ]

  if (secure) {
    parts.push('Secure')
  }

  res.setHeader('Set-Cookie', parts.join('; '))
}

/**
 * Clear a refresh token cookie by setting it to expire immediately.
 *
 * @param res - Response object with setHeader method
 * @param options - Cookie configuration (name, secure, path)
 */
export function clearRefreshTokenCookie(
  res: ResponseLike,
  options: Pick<CookieOptions, 'name' | 'secure' | 'sameSite' | 'path'>,
): void {
  const { name, secure, sameSite, path } = validateAndBuildCookieAttributes(options)

  const parts = [
    `${name}=`,
    'HttpOnly',
    `Path=${path}`,
    'Max-Age=0',
    `SameSite=${sameSite}`,
  ]

  if (secure) {
    parts.push('Secure')
  }

  res.setHeader('Set-Cookie', parts.join('; '))
}

/**
 * Extract refresh token from a request.
 * Checks parsed cookies first, then falls back to manual cookie header parsing.
 * Automatically URL-decodes the cookie value.
 *
 * @param req - Request object with optional cookies or cookie header
 * @param cookieName - Name of the cookie to extract
 * @returns Cookie value if found, undefined otherwise
 */
export function getRefreshTokenFromRequest(
  req: RequestLike,
  cookieName: string,
): string | undefined {
  if (!cookieName) return undefined
  // Check parsed cookies first (if cookie-parser middleware was used)
  // cookie-parser auto-decodes, so no need to decode again
  if (req.cookies?.[cookieName]) {
    return req.cookies[cookieName]
  }

  // Fall back to manual parsing from cookie header
  const cookieHeader = req.headers?.cookie
  if (!cookieHeader) {
    return undefined
  }

  // Escape regex special characters in cookie name to prevent injection
  const escapedName = cookieName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = cookieHeader.match(
    // eslint-disable-next-line security/detect-non-literal-regexp -- pattern is escaped above
    new RegExp(`(?:^|;\\s*)${escapedName}=([^;]*)`),
  )

  const value = match?.[1]

  if (value === undefined) {
    return undefined
  }

  // URL-decode the cookie value (matches our encoding in setRefreshTokenCookie)
  try {
    return decodeURIComponent(value)
  } catch {
    // If decode fails, return raw value (backwards compatibility)
    return value
  }
}
