import {
  createHmac,
  generateKeyPairSync,
  type KeyObject,
  sign,
} from 'node:crypto'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { GoogleOAuthProvider } from './google'

const CLIENT_ID = 'client-123.apps.googleusercontent.com'
const CLIENT_SECRET = 'secret-456'
const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token'
const JWKS_URI = 'https://www.googleapis.com/oauth2/v3/certs'

interface TestRsaKey {
  kid: string
  privateKey: KeyObject
  jwk: Record<string, unknown>
}

function createRsaKey(kid: string): TestRsaKey {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
  })
  const exported = publicKey.export({ format: 'jwk' }) as Record<
    string,
    unknown
  >

  return {
    kid,
    privateKey,
    jwk: {
      ...exported,
      kid,
      use: 'sig',
      alg: 'RS256',
    },
  }
}

function encodeSegment(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
}

function signRs256Token(
  payload: Record<string, unknown>,
  key: TestRsaKey,
  headerOverrides: Record<string, unknown> = {},
): string {
  const header = {
    alg: 'RS256',
    typ: 'JWT',
    kid: key.kid,
    ...headerOverrides,
  }
  const signingInput = `${encodeSegment(header)}.${encodeSegment(payload)}`
  const signature = sign(
    'RSA-SHA256',
    Buffer.from(signingInput, 'utf8'),
    key.privateKey,
  ).toString('base64url')

  return `${signingInput}.${signature}`
}

function validClaims(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const now = Math.floor(Date.now() / 1000)
  return {
    iss: 'https://accounts.google.com',
    aud: CLIENT_ID,
    sub: 'google-user-1',
    email: 'user@example.com',
    email_verified: true,
    name: 'Test User',
    picture: 'https://example.com/avatar.png',
    iat: now,
    exp: now + 3600,
    ...overrides,
  }
}

interface MockFetchOptions {
  idToken?: string | null
  tokenStatus?: number
  jwksKeys?: Record<string, unknown>[]
  jwksStatus?: number
  jwksCacheControl?: string
  jwksAge?: string
  tokenError?: Error
}

function installFetchMock(options: MockFetchOptions = {}) {
  const calls: Array<{ url: string; init?: RequestInit }> = []

  const fetchMock = vi.fn(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      calls.push(init === undefined ? { url } : { url, init })

      if (url === TOKEN_ENDPOINT) {
        if (options.tokenError) {
          throw options.tokenError
        }

        const status = options.tokenStatus ?? 200
        const body =
          options.idToken === null ? {} : { id_token: options.idToken ?? '' }

        return new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json' },
        })
      }

      if (url === JWKS_URI) {
        const status = options.jwksStatus ?? 200
        return new Response(JSON.stringify({ keys: options.jwksKeys ?? [] }), {
          status,
          headers: {
            'content-type': 'application/json',
            ...(options.jwksCacheControl
              ? { 'cache-control': options.jwksCacheControl }
              : {}),
            ...(options.jwksAge ? { age: options.jwksAge } : {}),
          },
        })
      }

      throw new Error(`Unexpected fetch URL: ${url}`)
    },
  )

  vi.stubGlobal('fetch', fetchMock)
  return { fetchMock, calls }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('GoogleOAuthProvider', () => {
  it('exchanges code, verifies RS256 ID token against JWKS, and returns profile', async () => {
    const key = createRsaKey('kid-1')
    const idToken = signRs256Token(validClaims(), key)
    const { calls } = installFetchMock({
      idToken,
      jwksKeys: [key.jwk],
    })

    const provider = new GoogleOAuthProvider({
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      redirectUri: 'https://app.example.com/callback',
    })

    const profile = await provider.exchangeCode('auth-code-1')

    expect(profile).toEqual({
      providerId: 'google-user-1',
      provider: 'google',
      email: 'user@example.com',
      emailVerified: true,
      name: 'Test User',
      picture: 'https://example.com/avatar.png',
      raw: expect.objectContaining({ sub: 'google-user-1' }),
    })

    const tokenCall = calls.find(call => call.url === TOKEN_ENDPOINT)
    expect(tokenCall).toBeDefined()
    expect(tokenCall?.init?.method).toBe('POST')
    expect(tokenCall?.init?.redirect).toBe('error')

    const params = tokenCall?.init?.body as URLSearchParams
    expect(params.get('code')).toBe('auth-code-1')
    expect(params.get('client_id')).toBe(CLIENT_ID)
    expect(params.get('client_secret')).toBe(CLIENT_SECRET)
    expect(params.get('redirect_uri')).toBe('https://app.example.com/callback')
    expect(params.get('grant_type')).toBe('authorization_code')

    const jwksCall = calls.find(call => call.url === JWKS_URI)
    expect(jwksCall?.init?.redirect).toBe('error')
  })

  it('defaults redirectUri to postmessage when omitted', async () => {
    const key = createRsaKey('kid-default-redirect')
    const idToken = signRs256Token(validClaims(), key)
    const { calls } = installFetchMock({ idToken, jwksKeys: [key.jwk] })

    const provider = new GoogleOAuthProvider({
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
    })

    await provider.exchangeCode('popup-code')
    const tokenCall = calls.find(call => call.url === TOKEN_ENDPOINT)
    const params = tokenCall?.init?.body as URLSearchParams
    expect(params.get('redirect_uri')).toBe('postmessage')
  })

  it('accepts accounts.google.com issuer and array audience with matching azp', async () => {
    const key = createRsaKey('kid-issuer')
    const idToken = signRs256Token(
      validClaims({
        iss: 'accounts.google.com',
        aud: ['other-client', CLIENT_ID],
        azp: CLIENT_ID,
      }),
      key,
    )
    installFetchMock({ idToken, jwksKeys: [key.jwk] })

    const provider = new GoogleOAuthProvider({
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
    })

    const profile = await provider.exchangeCode('code-2')
    expect(profile.providerId).toBe('google-user-1')
  })

  it('rejects array audience when azp does not match clientId', async () => {
    const key = createRsaKey('kid-azp')
    const idToken = signRs256Token(
      validClaims({
        aud: [CLIENT_ID, 'other-client'],
        azp: 'wrong-azp',
      }),
      key,
    )
    installFetchMock({ idToken, jwksKeys: [key.jwk] })

    const provider = new GoogleOAuthProvider({
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
    })

    await expect(provider.exchangeCode('code-bad-azp')).rejects.toThrow(
      'Invalid Google ID token audience',
    )
  })

  it('reuses cached JWKS within Cache-Control max-age', async () => {
    const key = createRsaKey('kid-cached')
    const idToken = signRs256Token(validClaims(), key)
    const { calls } = installFetchMock({
      idToken,
      jwksKeys: [key.jwk],
      jwksCacheControl: 'public, max-age=600',
    })

    const provider = new GoogleOAuthProvider({
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
    })

    await provider.exchangeCode('code-a')
    await provider.exchangeCode('code-b')

    const jwksFetches = calls.filter(call => call.url === JWKS_URI)
    expect(jwksFetches).toHaveLength(1)
  })

  it('refreshes JWKS once on unknown kid and enforces cooldown against key churn', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-07T12:00:00Z'))

    const key1 = createRsaKey('kid-1')
    const key2 = createRsaKey('kid-2')
    const key3 = createRsaKey('kid-3')

    const token1 = signRs256Token(validClaims(), key1)
    const token2 = signRs256Token(validClaims(), key2)
    const token3 = signRs256Token(validClaims(), key3)

    let activeToken = token1
    let activeJwks = [key1.jwk]
    let jwksFetchCount = 0

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input.toString()
        if (url === TOKEN_ENDPOINT) {
          return new Response(JSON.stringify({ id_token: activeToken }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }

        jwksFetchCount += 1
        return new Response(JSON.stringify({ keys: activeJwks }), {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'cache-control': 'max-age=600',
          },
        })
      }),
    )

    const provider = new GoogleOAuthProvider({
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
    })

    await provider.exchangeCode('first')
    expect(jwksFetchCount).toBe(1)

    // Key rotates to kid-2 while cache is still fresh -> single forced refresh succeeds.
    activeToken = token2
    activeJwks = [key1.jwk, key2.jwk]
    await provider.exchangeCode('rotated')
    expect(jwksFetchCount).toBe(2)

    // Unknown kid-3 immediately within 30s cooldown does NOT trigger another JWKS fetch.
    activeToken = token3
    activeJwks = [key2.jwk, key3.jwk]
    await expect(provider.exchangeCode('cooldown-blocked')).rejects.toThrow(
      'Unknown Google ID token signing key',
    )
    expect(jwksFetchCount).toBe(2)

    // After 30s cooldown elapses, forced refresh succeeds.
    vi.advanceTimersByTime(30_000)
    const profile = await provider.exchangeCode('after-cooldown')
    expect(profile.providerId).toBe('google-user-1')
    expect(jwksFetchCount).toBe(3)
  })

  it.each(['constructor', '__proto__', 'toString'])(
    'safely rejects prototype property kid %s',
    async kid => {
      const key = createRsaKey('kid-safe')
      const idToken = signRs256Token(validClaims(), key, { kid })
      installFetchMock({ idToken, jwksKeys: [key.jwk] })

      const provider = new GoogleOAuthProvider({
        clientId: CLIENT_ID,
        clientSecret: CLIENT_SECRET,
      })

      await expect(provider.exchangeCode('proto-kid')).rejects.toThrow(
        'Unknown Google ID token signing key',
      )
    },
  )

  it('rejects non-2xx token response, missing id_token, and redirect errors', async () => {
    const provider = new GoogleOAuthProvider({
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
    })

    installFetchMock({ tokenStatus: 400 })
    await expect(provider.exchangeCode('bad-code')).rejects.toThrow(
      'Google token exchange failed with status 400',
    )

    installFetchMock({ idToken: null })
    await expect(provider.exchangeCode('no-id-token')).rejects.toThrow(
      'Google did not return an ID token',
    )

    installFetchMock({ tokenError: new TypeError('unexpected redirect') })
    await expect(provider.exchangeCode('redirect-code')).rejects.toThrow(
      'unexpected redirect',
    )
  })

  it('rejects HS256, alg=none, missing kid, and invalid RSA signatures', async () => {
    const key = createRsaKey('kid-sig')
    const otherKey = createRsaKey('kid-sig')
    const provider = new GoogleOAuthProvider({
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
    })

    const headerHs = encodeSegment({ alg: 'HS256', typ: 'JWT', kid: key.kid })
    const payloadSeg = encodeSegment(validClaims())
    const hsSig = createHmac('sha256', CLIENT_SECRET)
      .update(`${headerHs}.${payloadSeg}`)
      .digest('base64url')
    installFetchMock({
      idToken: `${headerHs}.${payloadSeg}.${hsSig}`,
      jwksKeys: [key.jwk],
    })
    await expect(provider.exchangeCode('hs256')).rejects.toThrow(
      'Unsupported Google ID token algorithm',
    )

    const noneToken = `${encodeSegment({ alg: 'none', typ: 'JWT', kid: key.kid })}.${payloadSeg}.`
    installFetchMock({ idToken: noneToken, jwksKeys: [key.jwk] })
    await expect(provider.exchangeCode('none')).rejects.toThrow(
      'Invalid Google ID token format',
    )

    const missingKidToken = signRs256Token(validClaims(), key, { kid: '' })
    installFetchMock({ idToken: missingKidToken, jwksKeys: [key.jwk] })
    await expect(provider.exchangeCode('no-kid')).rejects.toThrow(
      'Google ID token missing key identifier',
    )

    const wrongKeySigToken = signRs256Token(validClaims(), otherKey)
    installFetchMock({ idToken: wrongKeySigToken, jwksKeys: [key.jwk] })
    await expect(provider.exchangeCode('bad-sig')).rejects.toThrow(
      'Invalid Google ID token signature',
    )
  })

  it('rejects invalid issuer, audience, expired exp, future nbf, future iat, excessive lifetime, and missing sub', async () => {
    const key = createRsaKey('kid-claims')
    const now = Math.floor(Date.now() / 1000)

    const cases: Array<{ name: string; claims: Record<string, unknown>; msg: string }> = [
      {
        name: 'wrong iss',
        claims: validClaims({ iss: 'https://evil.example.com' }),
        msg: 'Invalid Google ID token issuer',
      },
      {
        name: 'wrong aud',
        claims: validClaims({ aud: 'different-client.apps.googleusercontent.com' }),
        msg: 'Invalid Google ID token audience',
      },
      {
        name: 'expired exp beyond skew',
        claims: validClaims({ iat: now - 4000, exp: now - 301 }),
        msg: 'Google ID token has expired',
      },
      {
        name: 'future nbf beyond skew',
        claims: validClaims({ nbf: now + 301 }),
        msg: 'Google ID token is not yet valid',
      },
      {
        name: 'future iat beyond skew',
        claims: validClaims({ iat: now + 301, exp: now + 600 }),
        msg: 'Google ID token issued-at claim is invalid',
      },
      {
        name: 'lifetime exceeds 24h',
        claims: validClaims({ iat: now, exp: now + 86_401 }),
        msg: 'Google ID token lifetime exceeds maximum allowed',
      },
      {
        name: 'missing sub',
        claims: validClaims({ sub: '' }),
        msg: 'Google ID token has no subject',
      },
    ]

    for (const testCase of cases) {
      const provider = new GoogleOAuthProvider({
        clientId: CLIENT_ID,
        clientSecret: CLIENT_SECRET,
      })
      const token = signRs256Token(testCase.claims, key)
      installFetchMock({ idToken: token, jwksKeys: [key.jwk] })
      await expect(
        provider.exchangeCode(testCase.name),
      ).rejects.toThrow(testCase.msg)
    }
  })

  it('deduplicates concurrent JWKS fetches on cold cache', async () => {
    const key = createRsaKey('kid-concurrent')
    const idToken = signRs256Token(validClaims(), key)
    const { calls } = installFetchMock({
      idToken,
      jwksKeys: [key.jwk],
      jwksCacheControl: 'max-age=600',
    })

    const provider = new GoogleOAuthProvider({
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
    })

    const [p1, p2] = await Promise.all([
      provider.exchangeCode('code-1'),
      provider.exchangeCode('code-2'),
    ])

    expect(p1.providerId).toBe('google-user-1')
    expect(p2.providerId).toBe('google-user-1')
    expect(calls.filter(call => call.url === JWKS_URI)).toHaveLength(1)
  })

  it('accounts for Age header and clamps JWKS TTL to minimum 60s floor', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-07T12:00:00Z'))

    const key = createRsaKey('kid-age')
    const idToken = signRs256Token(validClaims(), key)
    const { calls } = installFetchMock({
      idToken,
      jwksKeys: [key.jwk],
      jwksCacheControl: 'public, max-age=600',
      jwksAge: '500',
    })

    const provider = new GoogleOAuthProvider({
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
    })

    await provider.exchangeCode('initial')
    vi.advanceTimersByTime(99_000)
    await provider.exchangeCode('still-fresh')
    expect(calls.filter(call => call.url === JWKS_URI)).toHaveLength(1)

    vi.advanceTimersByTime(1_000)
    await provider.exchangeCode('expired-after-100s')
    expect(calls.filter(call => call.url === JWKS_URI)).toHaveLength(2)

    const clampedProvider = new GoogleOAuthProvider({
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
    })
    const { calls: clampedCalls } = installFetchMock({
      idToken,
      jwksKeys: [key.jwk],
      jwksCacheControl: 'max-age=600',
      jwksAge: '700',
    })

    await clampedProvider.exchangeCode('clamped-initial')
    vi.advanceTimersByTime(59_000)
    await clampedProvider.exchangeCode('clamped-still-fresh')
    expect(clampedCalls.filter(call => call.url === JWKS_URI)).toHaveLength(1)

    vi.advanceTimersByTime(1_000)
    await clampedProvider.exchangeCode('clamped-expired')
    expect(clampedCalls.filter(call => call.url === JWKS_URI)).toHaveLength(2)
  })

  it('filters malformed and non-RS256 JWKs while rejecting empty or failed JWKS responses', async () => {
    const validKey = createRsaKey('kid-valid')
    const nonRs256Key = createRsaKey('kid-rs384')
    const idTokenValid = signRs256Token(validClaims(), validKey)
    const idTokenRs384Kid = signRs256Token(validClaims(), nonRs256Key)

    installFetchMock({
      idToken: idTokenValid,
      jwksKeys: [
        { kty: 'EC', kid: 'ec-key' },
        { ...nonRs256Key.jwk, alg: 'RS384' },
        validKey.jwk,
      ],
    })

    const provider = new GoogleOAuthProvider({
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
    })
    const profile = await provider.exchangeCode('valid')
    expect(profile.providerId).toBe('google-user-1')

    installFetchMock({
      idToken: idTokenRs384Kid,
      jwksKeys: [{ ...nonRs256Key.jwk, alg: 'RS384' }, validKey.jwk],
    })
    const strictProvider = new GoogleOAuthProvider({
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
    })
    await expect(strictProvider.exchangeCode('filtered-alg')).rejects.toThrow(
      'Unknown Google ID token signing key',
    )

    installFetchMock({ idToken: idTokenValid, jwksKeys: [] })
    const emptyProvider = new GoogleOAuthProvider({
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
    })
    await expect(emptyProvider.exchangeCode('empty-jwks')).rejects.toThrow(
      'Google JWKS response contained no valid RSA signing keys',
    )

    installFetchMock({ idToken: idTokenValid, jwksStatus: 503 })
    const failedProvider = new GoogleOAuthProvider({
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
    })
    await expect(failedProvider.exchangeCode('jwks-503')).rejects.toThrow(
      'Failed to fetch Google JWKS: 503',
    )
  })

  it('rejects empty clientId, missing exp, and non-canonical base64url signature', async () => {
    const key = createRsaKey('kid-guards')

    const emptyClientProvider = new GoogleOAuthProvider({
      clientId: '',
      clientSecret: CLIENT_SECRET,
    })
    const emptyAudToken = signRs256Token(validClaims({ aud: '' }), key)
    installFetchMock({ idToken: emptyAudToken, jwksKeys: [key.jwk] })
    await expect(emptyClientProvider.exchangeCode('empty-aud')).rejects.toThrow(
      'Invalid Google ID token audience',
    )

    const provider = new GoogleOAuthProvider({
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
    })
    const claimsWithoutExp = validClaims()
    delete claimsWithoutExp.exp
    const missingExpToken = signRs256Token(claimsWithoutExp, key)
    installFetchMock({ idToken: missingExpToken, jwksKeys: [key.jwk] })
    await expect(provider.exchangeCode('no-exp')).rejects.toThrow(
      'Google ID token missing expiration',
    )

    const goodToken = signRs256Token(validClaims(), key)
    const [h, p, s] = goodToken.split('.') as [string, string, string]
    const nonCanonicalToken = `${h}.${p}.${s}=`
    installFetchMock({ idToken: nonCanonicalToken, jwksKeys: [key.jwk] })
    await expect(provider.exchangeCode('padded-sig')).rejects.toThrow(
      'Malformed Google ID token signature',
    )
  })
})
