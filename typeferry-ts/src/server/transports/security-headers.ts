import type { MiddlewareHandler } from 'hono'

const PERMISSIONS_FEATURE_PATTERN = /^[a-z][a-z0-9-]*$/u
const PERMISSIONS_FORBIDDEN_CHARS = new Set(['"', '(', ')', ';', ','])
const WHITESPACE_PATTERN = /\s/u

function hasInvalidHeaderChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)

    if (code < 0x20 || code > 0x7e) {
      return true
    }
  }

  return false
}

function hasForbiddenPermissionsTokenChar(value: string): boolean {
  if (hasInvalidHeaderChar(value)) {
    return true
  }

  for (let index = 0; index < value.length; index += 1) {
    const char = value[index]

    if (char !== undefined && PERMISSIONS_FORBIDDEN_CHARS.has(char)) {
      return true
    }
  }

  return false
}

const DEFAULT_COOP_VALUE = 'same-origin'
const DEFAULT_CORP_VALUE = 'same-origin'
const HSTS_PRELOAD_MIN_MAX_AGE_SECONDS = 31_536_000

/** Default `X-Content-Type-Options` header value. */
export const DEFAULT_X_CONTENT_TYPE_OPTIONS = 'nosniff'

/** Default `X-Frame-Options` header value. */
export const DEFAULT_X_FRAME_OPTIONS = 'DENY'

/** Default `Referrer-Policy` header value. */
export const DEFAULT_REFERRER_POLICY = 'strict-origin-when-cross-origin'

/** Default `Strict-Transport-Security` max-age in seconds (1 year). */
export const DEFAULT_HSTS_MAX_AGE_SECONDS = 31_536_000

/**
 * Default `Strict-Transport-Security` header value emitted in production.
 * Omits `includeSubDomains` and `preload` so apex deployments with mixed-TLS
 * subdomains do not break unexpectedly.
 */
export const DEFAULT_STRICT_TRANSPORT_SECURITY =
  `max-age=${DEFAULT_HSTS_MAX_AGE_SECONDS}`

/** Default disabled browser feature directives for `Permissions-Policy`. */
export const DEFAULT_PERMISSIONS_POLICY_DIRECTIVES = {
  accelerometer: [] as readonly string[],
  camera: [] as readonly string[],
  geolocation: [] as readonly string[],
  gyroscope: [] as readonly string[],
  magnetometer: [] as readonly string[],
  microphone: [] as readonly string[],
  payment: [] as readonly string[],
  usb: [] as readonly string[],
} as const

/** Default serialized `Permissions-Policy` header value. */
export const DEFAULT_PERMISSIONS_POLICY = serializePermissionsPolicy(
  DEFAULT_PERMISSIONS_POLICY_DIRECTIVES,
)

/**
 * Default Single Page Application `Content-Security-Policy` directives emitted
 * in production when no custom directives replace them.
 */
export const DEFAULT_SPA_CSP_DIRECTIVES = {
  defaultSrc: ["'self'"],
  scriptSrc: ["'self'"],
  styleSrc: ["'self'", "'unsafe-inline'"],
  imgSrc: ["'self'", 'data:'],
  fontSrc: ["'self'"],
  connectSrc: ["'self'"],
  objectSrc: ["'none'"],
  baseUri: ["'self'"],
  frameAncestors: ["'none'"],
  formAction: ["'self'"],
} as const

/**
 * CamelCase-to-kebab-case `Content-Security-Policy` directive configuration.
 * Assign `false` to omit an inherited default directive.
 */
export interface ContentSecurityPolicyDirectives {
  readonly defaultSrc?: readonly string[] | false | undefined
  readonly baseUri?: readonly string[] | false | undefined
  readonly childSrc?: readonly string[] | false | undefined
  readonly connectSrc?: readonly string[] | false | undefined
  readonly fontSrc?: readonly string[] | false | undefined
  readonly formAction?: readonly string[] | false | undefined
  readonly frameAncestors?: readonly string[] | false | undefined
  readonly frameSrc?: readonly string[] | false | undefined
  readonly imgSrc?: readonly string[] | false | undefined
  readonly manifestSrc?: readonly string[] | false | undefined
  readonly mediaSrc?: readonly string[] | false | undefined
  readonly objectSrc?: readonly string[] | false | undefined
  readonly reportTo?: string | false | undefined
  readonly reportUri?: readonly string[] | false | undefined
  readonly sandbox?: boolean | readonly string[] | undefined
  readonly scriptSrc?: readonly string[] | false | undefined
  readonly scriptSrcAttr?: readonly string[] | false | undefined
  readonly scriptSrcElem?: readonly string[] | false | undefined
  readonly styleSrc?: readonly string[] | false | undefined
  readonly styleSrcAttr?: readonly string[] | false | undefined
  readonly styleSrcElem?: readonly string[] | false | undefined
  readonly upgradeInsecureRequests?: boolean | undefined
  readonly workerSrc?: readonly string[] | false | undefined
}

const CSP_DIRECTIVE_HEADER_NAMES: ReadonlyMap<
  keyof ContentSecurityPolicyDirectives,
  string
> = new Map([
  ['defaultSrc', 'default-src'],
  ['baseUri', 'base-uri'],
  ['childSrc', 'child-src'],
  ['connectSrc', 'connect-src'],
  ['fontSrc', 'font-src'],
  ['formAction', 'form-action'],
  ['frameAncestors', 'frame-ancestors'],
  ['frameSrc', 'frame-src'],
  ['imgSrc', 'img-src'],
  ['manifestSrc', 'manifest-src'],
  ['mediaSrc', 'media-src'],
  ['objectSrc', 'object-src'],
  ['reportTo', 'report-to'],
  ['reportUri', 'report-uri'],
  ['sandbox', 'sandbox'],
  ['scriptSrc', 'script-src'],
  ['scriptSrcAttr', 'script-src-attr'],
  ['scriptSrcElem', 'script-src-elem'],
  ['styleSrc', 'style-src'],
  ['styleSrcAttr', 'style-src-attr'],
  ['styleSrcElem', 'style-src-elem'],
  ['upgradeInsecureRequests', 'upgrade-insecure-requests'],
  ['workerSrc', 'worker-src'],
])

/**
 * Structured `Content-Security-Policy` configuration.
 *
 * When `enabled` is omitted, CSP stays inactive in non-production environments
 * so development tools such as Vite HMR work without weakening production CSP.
 */
export interface ContentSecurityPolicyOptions {
  readonly enabled?: boolean | undefined
  readonly reportOnly?: boolean | undefined
  readonly extend?: ContentSecurityPolicyDirectives | undefined
  readonly directives?: ContentSecurityPolicyDirectives | undefined
}

/**
 * Structured `Strict-Transport-Security` configuration.
 *
 * When `enabled` is omitted, HSTS activates only when `NODE_ENV === 'production'`.
 */
export interface StrictTransportSecurityOptions {
  readonly enabled?: boolean | undefined
  readonly maxAge?: number | undefined
  readonly includeSubDomains?: boolean | undefined
  readonly preload?: boolean | undefined
}

/**
 * Feature-permission map serialized into the `Permissions-Policy` header.
 * An empty array or `false` emits `feature=()`, `true` emits `feature=*`,
 * `'self'` and `'src'` remain unquoted keywords, and origins are quoted.
 */
export type PermissionsPolicyOptions = Readonly<
  Record<string, readonly string[] | boolean>
>

/**
 * Transport-level HTTP security response header policy for `NodeHonoTransport`.
 */
export interface SecurityHeadersOptions {
  readonly xContentTypeOptions?: boolean | string | undefined
  readonly xFrameOptions?: boolean | string | undefined
  readonly referrerPolicy?: boolean | string | undefined
  readonly permissionsPolicy?:
    | boolean
    | string
    | PermissionsPolicyOptions
    | undefined
  readonly strictTransportSecurity?:
    | boolean
    | string
    | StrictTransportSecurityOptions
    | undefined
  readonly contentSecurityPolicy?:
    | boolean
    | string
    | ContentSecurityPolicyOptions
    | undefined
  readonly crossOriginOpenerPolicy?: boolean | string | undefined
  readonly crossOriginResourcePolicy?: boolean | string | undefined
  readonly removePoweredBy?: boolean | undefined
}

/**
 * Validated, immutable response headers resolved at transport startup.
 */
export interface ResolvedSecurityHeaders {
  readonly headers: ReadonlyArray<readonly [string, string]>
  readonly removePoweredBy: boolean
}

function assertValidHeaderValue(headerName: string, value: string): string {
  if (hasInvalidHeaderChar(value)) {
    throw new Error(
      `Invalid ${headerName} header value: only printable ASCII characters are allowed`,
    )
  }

  const trimmed = value.trim()

  if (trimmed.length === 0) {
    throw new Error(`Invalid ${headerName} header value: must not be empty`)
  }

  return trimmed
}

function resolveSimpleHeader(
  headerName: string,
  option: boolean | string | undefined,
  defaultValue: string,
  enabledByDefault: boolean,
): readonly [string, string] | null {
  if (option === false) {
    return null
  }

  if (option === undefined) {
    return enabledByDefault ? [headerName, defaultValue] : null
  }

  if (option === true) {
    return [headerName, defaultValue]
  }

  return [headerName, assertValidHeaderValue(headerName, option)]
}

function serializePermissionsPolicy(policy: PermissionsPolicyOptions): string {
  const parts: string[] = []

  for (const [feature, allowlist] of Object.entries(policy)) {
    if (!PERMISSIONS_FEATURE_PATTERN.test(feature)) {
      throw new Error(
        `Invalid Permissions-Policy feature name "${feature}": expected lowercase ASCII identifier`,
      )
    }

    if (typeof allowlist === 'boolean') {
      parts.push(`${feature}=${allowlist ? '*' : '()'}`)
      continue
    }

    if (allowlist.length === 0) {
      parts.push(`${feature}=()`)
      continue
    }

    if (allowlist.length === 1 && allowlist[0] === '*') {
      parts.push(`${feature}=*`)
      continue
    }

    if (allowlist.length === 1 && allowlist[0] === 'none') {
      parts.push(`${feature}=()`)
      continue
    }

    const formattedItems = allowlist.map((item) => {
      if (hasForbiddenPermissionsTokenChar(item)) {
        throw new Error(
          `Invalid Permissions-Policy allowlist entry for "${feature}"`,
        )
      }

      const trimmed = item.trim()

      if (trimmed.length === 0) {
        throw new Error(
          `Empty Permissions-Policy allowlist entry for "${feature}"`,
        )
      }

      if (trimmed === '*' || trimmed === 'none') {
        throw new Error(
          `Invalid Permissions-Policy allowlist for "${feature}": "${trimmed}" cannot be combined with other origins`,
        )
      }

      if (WHITESPACE_PATTERN.test(trimmed)) {
        throw new Error(
          `Invalid Permissions-Policy allowlist entry for "${feature}": whitespace is not allowed`,
        )
      }

      return trimmed === 'self' || trimmed === 'src' ? trimmed : `"${trimmed}"`
    })

    parts.push(`${feature}=(${formattedItems.join(' ')})`)
  }

  return parts.join(', ')
}

function resolvePermissionsPolicyHeader(
  option: boolean | string | PermissionsPolicyOptions | undefined,
): readonly [string, string] | null {
  if (option === false) {
    return null
  }

  if (option === undefined || option === true) {
    return ['Permissions-Policy', DEFAULT_PERMISSIONS_POLICY]
  }

  if (typeof option === 'string') {
    return [
      'Permissions-Policy',
      assertValidHeaderValue('Permissions-Policy', option),
    ]
  }

  const serialized = serializePermissionsPolicy(option)

  return serialized.length > 0 ? ['Permissions-Policy', serialized] : null
}

function resolveStrictTransportSecurityHeader(
  option: boolean | string | StrictTransportSecurityOptions | undefined,
  isProduction: boolean,
): readonly [string, string] | null {
  if (option === false) {
    return null
  }

  if (option === undefined) {
    return isProduction
      ? ['Strict-Transport-Security', DEFAULT_STRICT_TRANSPORT_SECURITY]
      : null
  }

  if (option === true) {
    return ['Strict-Transport-Security', DEFAULT_STRICT_TRANSPORT_SECURITY]
  }

  if (typeof option === 'string') {
    return [
      'Strict-Transport-Security',
      assertValidHeaderValue('Strict-Transport-Security', option),
    ]
  }

  const maxAge = option.maxAge ?? DEFAULT_HSTS_MAX_AGE_SECONDS

  if (!Number.isSafeInteger(maxAge) || maxAge < 0) {
    throw new Error(
      'Invalid Strict-Transport-Security maxAge: must be a non-negative safe integer',
    )
  }

  const includeSubDomains = option.includeSubDomains === true
  const preload = option.preload === true

  if (preload && (!includeSubDomains || maxAge < HSTS_PRELOAD_MIN_MAX_AGE_SECONDS)) {
    throw new Error(
      'Invalid Strict-Transport-Security preload configuration: preload requires includeSubDomains: true and maxAge >= 31536000',
    )
  }

  if (!(option.enabled ?? isProduction)) {
    return null
  }

  const segments = [`max-age=${maxAge}`]

  if (includeSubDomains) {
    segments.push('includeSubDomains')
  }

  if (preload) {
    segments.push('preload')
  }

  return ['Strict-Transport-Security', segments.join('; ')]
}

function validateCspTokens(
  directiveName: string,
  tokens: readonly string[],
): string[] {
  if (tokens.length === 0) {
    throw new Error(
      `Invalid Content-Security-Policy directive "${directiveName}": source list must be non-empty (use false to omit a directive)`,
    )
  }

  const validated: string[] = []
  const seen = new Set<string>()

  for (const rawToken of tokens) {
    if (hasInvalidHeaderChar(rawToken)) {
      throw new Error(
        `Invalid Content-Security-Policy token in "${directiveName}": only printable ASCII characters are allowed`,
      )
    }

    if (rawToken.includes(';')) {
      throw new Error(
        `Invalid Content-Security-Policy token in "${directiveName}": semicolons are not allowed inside tokens`,
      )
    }

    const trimmed = rawToken.trim()

    if (trimmed.length === 0) {
      throw new Error(
        `Invalid Content-Security-Policy token in "${directiveName}": token must not be empty`,
      )
    }

    if (!seen.has(trimmed)) {
      seen.add(trimmed)
      validated.push(trimmed)
    }
  }

  return validated
}

function applyCspDirectiveMap(
  target: Map<string, string[]>,
  source: ContentSecurityPolicyDirectives,
  mode: 'replace' | 'extend',
): void {
  for (const [key, rawValue] of Object.entries(source)) {
    const directiveName = CSP_DIRECTIVE_HEADER_NAMES.get(
      key as keyof ContentSecurityPolicyDirectives,
    )

    if (!directiveName) {
      throw new Error(`Unknown Content-Security-Policy directive "${key}"`)
    }

    if (rawValue === undefined) {
      continue
    }

    if (rawValue === false) {
      target.delete(directiveName)
      continue
    }

    if (rawValue === true) {
      if (
        directiveName !== 'upgrade-insecure-requests' &&
        directiveName !== 'sandbox'
      ) {
        throw new Error(
          `Invalid Content-Security-Policy directive "${directiveName}": boolean true is only supported for upgradeInsecureRequests and sandbox`,
        )
      }

      target.set(directiveName, [])
      continue
    }

    if (directiveName === 'report-to') {
      if (typeof rawValue !== 'string') {
        throw new Error(
          'Invalid Content-Security-Policy directive "reportTo": expected a reporting group name string or false',
        )
      }

      const [groupToken] = validateCspTokens(directiveName, [rawValue])

      if (!groupToken || WHITESPACE_PATTERN.test(groupToken)) {
        throw new Error(
          'Invalid Content-Security-Policy directive "reportTo": whitespace is not allowed in group name',
        )
      }

      target.set(directiveName, [groupToken])
      continue
    }

    if (!Array.isArray(rawValue)) {
      throw new Error(
        `Invalid Content-Security-Policy directive "${directiveName}": expected a non-empty source token array or false`,
      )
    }

    const tokens = validateCspTokens(
      directiveName,
      rawValue as readonly string[],
    )

    if (mode === 'replace') {
      target.set(directiveName, tokens)
      continue
    }

    const existing = target.get(directiveName) ?? []
    const merged = [...existing]
    const seen = new Set(existing)

    for (const token of tokens) {
      if (!seen.has(token)) {
        seen.add(token)
        merged.push(token)
      }
    }

    target.set(directiveName, merged)
  }
}

function resolveContentSecurityPolicyHeader(
  option: boolean | string | ContentSecurityPolicyOptions | undefined,
  isProduction: boolean,
): readonly [string, string] | null {
  if (option === false) {
    return null
  }

  if (option === undefined) {
    return isProduction
      ? [
          'Content-Security-Policy',
          serializeCspDirectiveMap(buildDefaultSpaCspMap()),
        ]
      : null
  }

  if (option === true) {
    return [
      'Content-Security-Policy',
      serializeCspDirectiveMap(buildDefaultSpaCspMap()),
    ]
  }

  if (typeof option === 'string') {
    return [
      'Content-Security-Policy',
      assertValidHeaderValue('Content-Security-Policy', option),
    ]
  }

  const directiveMap = buildDefaultSpaCspMap()

  // Validate overrides eagerly even outside production so misconfigurations
  // fail closed during dev/test startup rather than only in production.
  if (option.directives) {
    applyCspDirectiveMap(directiveMap, option.directives, 'replace')
  }

  if (option.extend) {
    applyCspDirectiveMap(directiveMap, option.extend, 'extend')
  }

  if (!(option.enabled ?? isProduction)) {
    return null
  }

  const serialized = serializeCspDirectiveMap(directiveMap)

  if (serialized.length === 0) {
    return null
  }

  const headerName = option.reportOnly
    ? 'Content-Security-Policy-Report-Only'
    : 'Content-Security-Policy'

  return [headerName, serialized]
}

function buildDefaultSpaCspMap(): Map<string, string[]> {
  const map = new Map<string, string[]>()

  for (const [key, tokens] of Object.entries(DEFAULT_SPA_CSP_DIRECTIVES)) {
    const directiveName = CSP_DIRECTIVE_HEADER_NAMES.get(
      key as keyof ContentSecurityPolicyDirectives,
    )

    if (directiveName) {
      map.set(directiveName, [...tokens])
    }
  }

  return map
}

function serializeCspDirectiveMap(directiveMap: Map<string, string[]>): string {
  const serialized: string[] = []

  for (const [name, tokens] of directiveMap.entries()) {
    serialized.push(tokens.length === 0 ? name : `${name} ${tokens.join(' ')}`)
  }

  return serialized.join('; ')
}

/**
 * Resolves and validates HTTP security headers for a server instance.
 *
 * Baseline defensive headers (`X-Content-Type-Options`, `X-Frame-Options`,
 * `Referrer-Policy`, `Permissions-Policy`) default to enabled in every
 * environment, while `Strict-Transport-Security` and `Content-Security-Policy`
 * activate automatically when `isProduction` is `true` unless explicitly forced
 * or disabled.
 */
export function resolveSecurityHeaders(
  option: boolean | SecurityHeadersOptions | undefined,
  isProduction: boolean,
): ResolvedSecurityHeaders {
  if (option === false) {
    return {
      headers: [],
      removePoweredBy: false,
    }
  }

  const config: SecurityHeadersOptions = option === true || option === undefined
    ? {}
    : option

  const candidates: Array<readonly [string, string] | null> = [
    resolveSimpleHeader(
      'X-Content-Type-Options',
      config.xContentTypeOptions,
      DEFAULT_X_CONTENT_TYPE_OPTIONS,
      true,
    ),
    resolveSimpleHeader(
      'X-Frame-Options',
      config.xFrameOptions,
      DEFAULT_X_FRAME_OPTIONS,
      true,
    ),
    resolveSimpleHeader(
      'Referrer-Policy',
      config.referrerPolicy,
      DEFAULT_REFERRER_POLICY,
      true,
    ),
    resolvePermissionsPolicyHeader(config.permissionsPolicy),
    resolveStrictTransportSecurityHeader(
      config.strictTransportSecurity,
      isProduction,
    ),
    resolveContentSecurityPolicyHeader(
      config.contentSecurityPolicy,
      isProduction,
    ),
    resolveSimpleHeader(
      'Cross-Origin-Opener-Policy',
      config.crossOriginOpenerPolicy,
      DEFAULT_COOP_VALUE,
      false,
    ),
    resolveSimpleHeader(
      'Cross-Origin-Resource-Policy',
      config.crossOriginResourcePolicy,
      DEFAULT_CORP_VALUE,
      false,
    ),
  ]

  const headers: Array<readonly [string, string]> = []

  for (const entry of candidates) {
    if (entry !== null) {
      headers.push(entry)
    }
  }

  return {
    headers,
    removePoweredBy: config.removePoweredBy !== false,
  }
}

/**
 * Creates a Hono middleware that appends missing resolved security headers
 * without overwriting headers explicitly set by route handlers.
 */
export function createSecurityHeadersMiddleware(
  resolved: ResolvedSecurityHeaders,
): MiddlewareHandler {
  return async (c, next) => {
    await next()

    if (!c.res) {
      return
    }

    for (const [name, value] of resolved.headers) {
      // Use c.header() instead of c.res.headers.set() so finalized immutable
      // responses such as Response.redirect() are safely cloned by Hono.
      if (!c.res.headers.has(name)) {
        c.header(name, value)
      }
    }

    if (resolved.removePoweredBy && c.res.headers.has('X-Powered-By')) {
      c.header('X-Powered-By', undefined)
    }
  }
}
