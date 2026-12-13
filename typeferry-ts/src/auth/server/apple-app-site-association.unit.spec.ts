import { describe, expect, it } from 'vitest'

import {
  APPLE_APP_SITE_ASSOCIATION_PATH,
  DEFAULT_AASA_CACHE_CONTROL,
  createAppleAppSiteAssociationPayload,
  createAppleAppSiteAssociationRoute,
} from './apple-app-site-association'

describe('Apple App Site Association server route', () => {
  it('serves extensionless webcredentials JSON with HTTP 200 and no redirect', async () => {
    const app = createAppleAppSiteAssociationRoute({
      webcredentialsApps: ['TEAM123456.com.example.app'],
    })

    const response = await app.request(APPLE_APP_SITE_ASSOCIATION_PATH)

    expect(response.status).toBe(200)
    expect(response.headers.get('location')).toBeNull()
    expect(response.headers.get('content-type')).toContain('application/json')
    expect(response.headers.get('cache-control')).toBe(DEFAULT_AASA_CACHE_CONTROL)
    expect(await response.json()).toEqual({
      webcredentials: { apps: ['TEAM123456.com.example.app'] },
    })
  })

  it('supports optional applinks alongside webcredentials and rejects empty configuration', () => {
    expect(
      createAppleAppSiteAssociationPayload({
        webcredentialsApps: ['TEAM123456.com.example.app'],
        applinks: { apps: [], details: [{ appIDs: ['TEAM123456.com.example.app'], components: [{ '/': '/*' }] }] },
      }),
    ).toEqual({
      webcredentials: { apps: ['TEAM123456.com.example.app'] },
      applinks: { apps: [], details: [{ appIDs: ['TEAM123456.com.example.app'], components: [{ '/': '/*' }] }] },
    })

    expect(() => createAppleAppSiteAssociationPayload({})).toThrow('at least one')
    expect(() => createAppleAppSiteAssociationPayload({ webcredentialsApps: ['   '] })).toThrow('non-empty')
  })
})
