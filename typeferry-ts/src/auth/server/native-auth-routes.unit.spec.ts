import { createHash, randomBytes } from 'node:crypto'

import { describe, expect, it, vi } from 'vitest'

import type { NativeAuthGrant } from './native-handoff'
import { createNativeAuthRoutes } from './native-auth-routes'

function createGrantStore() {
  const grants = new Map<string, NativeAuthGrant<{ userId: string }>>()
  return {
    async create(grant: NativeAuthGrant<{ userId: string }>) {
      grants.set(grant.codeHash, grant)
    },
    async consume(request: {
      codeHash: string
      challenge: string
      redirectUri: string
      now: number
    }) {
      const entry = grants.get(request.codeHash)
      if (
        !entry ||
        entry.challenge !== request.challenge ||
        entry.redirectUri !== request.redirectUri ||
        entry.expiresAt <= request.now
      ) {
        return null
      }
      grants.delete(request.codeHash)
      return entry.value
    },
  }
}

describe('createNativeAuthRoutes', () => {
  const redirectUri = 'com.example.app://auth/callback'

  function createRouter() {
    const revokedTokens: string[] = []
    let activeRefreshToken: string | null = 'refresh-1'

    const router = createNativeAuthRoutes<{ userId: string }>({
      grantStore: createGrantStore(),
      redirectUris: [redirectUri],
      cookie: {
        name: 'native_refresh',
        maxAgeDays: 7,
        secure: false,
      },
      authenticateAuthorizeToken: async (token) =>
        token === 'valid-browser-jwt' ? { userId: 'user-1' } : null,
      createSessionFromGrant: async ({ value }) =>
        value.userId === 'user-1'
          ? {
              accessToken: 'native-jwt-1',
              refreshToken: activeRefreshToken ?? 'refresh-1',
              exp: 2_000,
              iat: 1_000,
            }
          : null,
      refreshSession: async ({ refreshToken }) => {
        if (refreshToken !== activeRefreshToken) return null
        activeRefreshToken = 'refresh-2'
        return {
          accessToken: 'native-jwt-2',
          refreshToken: activeRefreshToken,
          exp: 3_000,
          iat: 2_000,
        }
      },
      revokeRefreshToken: vi.fn(async (token) => {
        revokedTokens.push(token)
        activeRefreshToken = null
      }),
    })

    return { router, revokedTokens }
  }

  it('executes full PKCE authorize -> exchange -> refresh -> logout lifecycle', async () => {
    const { router, revokedTokens } = createRouter()
    const verifier = randomBytes(32).toString('base64url')
    const challenge = createHash('sha256').update(verifier).digest('base64url')

    const authorizeResponse = await router.request('/api/native/auth/authorize', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': 'valid-browser-jwt',
      },
      body: JSON.stringify({
        challenge,
        redirectUri,
        state: 'state-123',
      }),
    })
    expect(authorizeResponse.status).toBe(200)
    expect(authorizeResponse.headers.get('cache-control')).toBe('no-store')
    expect(authorizeResponse.headers.get('referrer-policy')).toBe('no-referrer')

    const { callbackUrl } = (await authorizeResponse.json()) as {
      callbackUrl: string
    }
    const code = new URL(callbackUrl).searchParams.get('code') ?? ''

    const exchangeResponse = await router.request('/api/native/auth/exchange', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        code,
        codeVerifier: verifier,
        redirectUri,
      }),
    })
    expect(exchangeResponse.status).toBe(200)
    const exchangeCookie = exchangeResponse.headers.get('set-cookie') ?? ''
    expect(exchangeCookie).toContain('native_refresh=refresh-1')

    const refreshResponse = await router.request('/api/native/auth/refresh', {
      method: 'POST',
      headers: {
        cookie: 'native_refresh=refresh-1',
      },
    })
    expect(refreshResponse.status).toBe(200)
    await expect(refreshResponse.json()).resolves.toMatchObject({
      token: 'native-jwt-2',
    })
    expect(refreshResponse.headers.get('set-cookie')).toContain(
      'native_refresh=refresh-2',
    )

    const logoutResponse = await router.request('/api/native/auth/logout', {
      method: 'POST',
      headers: {
        cookie: 'native_refresh=refresh-2',
      },
    })
    expect(logoutResponse.status).toBe(200)
    expect(revokedTokens).toEqual(['refresh-2'])
    expect(logoutResponse.headers.get('set-cookie')).toContain('Max-Age=0')
  })

  it('rejects cross-site refresh and logout requests with 403 and unauthenticated authorize with 401', async () => {
    const { router } = createRouter()

    const unauth = await router.request('/api/native/auth/authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        challenge: 'a'.repeat(43),
        redirectUri,
        state: 's',
      }),
    })
    expect(unauth.status).toBe(401)

    const crossSite = await router.request('/api/native/auth/refresh', {
      method: 'POST',
      headers: {
        'sec-fetch-site': 'cross-site',
        cookie: 'native_refresh=refresh-1',
      },
    })
    expect(crossSite.status).toBe(403)

    const mismatchOrigin = await router.request('http://app.example/api/native/auth/logout', {
      method: 'POST',
      headers: {
        origin: 'https://evil.example',
        cookie: 'native_refresh=refresh-1',
      },
    })
    expect(mismatchOrigin.status).toBe(403)

    // /exchange enforces CSRF checks and application/json Content-Type.
    const exchangeCrossSite = await router.request('http://app.example/api/native/auth/exchange', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'sec-fetch-site': 'cross-site',
      },
      body: JSON.stringify({
        code: 'a'.repeat(43),
        codeVerifier: 'v'.repeat(43),
        redirectUri,
      }),
    })
    expect(exchangeCrossSite.status).toBe(403)

    const exchangeBadMime = await router.request('http://app.example/api/native/auth/exchange', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: '{}',
    })
    expect(exchangeBadMime.status).toBe(415)

    const authorizeBadMime = await router.request('http://app.example/api/native/auth/authorize', {
      method: 'POST',
      headers: { 'content-type': 'text/plain', 'x-api-key': 'valid-browser-jwt' },
      body: '{}',
    })
    expect(authorizeBadMime.status).toBe(415)
  })
})
