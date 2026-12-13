import { Hono } from 'hono'

export const APPLE_APP_SITE_ASSOCIATION_PATH = '/.well-known/apple-app-site-association'
export const DEFAULT_AASA_CACHE_CONTROL = 'public, max-age=3600'

export interface AppleAppSiteAssociationAppLinks {
  readonly apps?: readonly string[]
  readonly details?: ReadonlyArray<Record<string, unknown>>
}

export interface AppleAppSiteAssociationOptions {
  readonly path?: string
  readonly cacheControl?: string
  readonly webcredentialsApps?: readonly string[]
  readonly applinks?: AppleAppSiteAssociationAppLinks
}

export interface AppleAppSiteAssociationPayload {
  readonly webcredentials?: {
    readonly apps: readonly string[]
  }
  readonly applinks?: AppleAppSiteAssociationAppLinks
}

function assertNonEmptyIdentifiers(values: readonly string[], label: string): string[] {
  return values.map(value => {
    const trimmed = value.trim()
    if (!trimmed) {
      throw new Error(`Apple App Site Association ${label} entries must be non-empty strings.`)
    }
    return trimmed
  })
}

/**
 * Validates and builds an extensionless JSON Apple App Site Association document.
 */
export function createAppleAppSiteAssociationPayload(
  options: AppleAppSiteAssociationOptions,
): AppleAppSiteAssociationPayload {
  const webcredentialsApps = options.webcredentialsApps
    ? assertNonEmptyIdentifiers(options.webcredentialsApps, 'webcredentialsApps')
    : undefined
  const hasWebcredentials = (webcredentialsApps?.length ?? 0) > 0
  const hasApplinks = options.applinks !== undefined

  if (!hasWebcredentials && !hasApplinks) {
    throw new Error('Apple App Site Association requires at least one webcredentialsApps entry or applinks configuration.')
  }

  return {
    ...(hasWebcredentials ? { webcredentials: { apps: webcredentialsApps! } } : {}),
    ...(hasApplinks ? { applinks: options.applinks } : {}),
  }
}

/**
 * Serves the Apple App Site Association document with explicit JSON content type
 * and cache headers so iOS Associated Domains can verify native passkey ownership.
 */
export function registerAppleAppSiteAssociationRoute(app: Hono, options: AppleAppSiteAssociationOptions): void {
  const routePath = options.path ?? APPLE_APP_SITE_ASSOCIATION_PATH
  const cacheControl = options.cacheControl ?? DEFAULT_AASA_CACHE_CONTROL
  const payload = createAppleAppSiteAssociationPayload(options)

  app.get(routePath, c => {
    c.header('Cache-Control', cacheControl)
    return c.json(payload, 200)
  })
}

export function createAppleAppSiteAssociationRoute(options: AppleAppSiteAssociationOptions): Hono {
  const app = new Hono()
  registerAppleAppSiteAssociationRoute(app, options)
  return app
}
