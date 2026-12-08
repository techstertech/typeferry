import { createHmac } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import type { AccessTokenPayload, AuthConfig } from '../types'
import {
  decodeToken,
  JWT_CLOCK_SKEW_SECONDS,
  signAccessToken,
  verifyAccessToken,
} from './jwt-utils'

const SECRET = 'test-secret-key-for-signing'

const HMAC_DIGEST_BY_ALG = new Map<string, string>([
  ['HS256', 'sha256'],
  ['HS384', 'sha384'],
  ['HS512', 'sha512'],
])

function encodeSegment(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
}

function signRawSegment(
  signingInput: string,
  secret: string,
  alg: string,
): string {
  const digest = HMAC_DIGEST_BY_ALG.get(alg)
  if (!digest) {
    throw new Error(`Unsupported test HMAC algorithm: ${alg}`)
  }

  return createHmac(digest, secret).update(signingInput, 'utf8').digest('base64url')
}

function createRawJwt(
  header: unknown,
  payload: unknown,
  secret: string,
  alg = 'HS256',
): string {
  const encodedHeader = encodeSegment(header)
  const encodedPayload = encodeSegment(payload)
  const signingInput = `${encodedHeader}.${encodedPayload}`
  const signature = alg === 'none' ? '' : signRawSegment(signingInput, secret, alg)

  return `${signingInput}.${signature}`
}

function makeConfig(overrides: Partial<AuthConfig> = {}): AuthConfig {
  return {
    secret: SECRET,
    accessTokenExpiryMinutes: 15,
    refreshTokenExpiryDays: 14,
    ...overrides,
  }
}

function makePayload(
  overrides: Partial<AccessTokenPayload> = {},
): AccessTokenPayload {
  const now = Math.floor(Date.now() / 1000)
  return {
    userId: 'user-123',
    sessionId: 'session-456',
    iat: now,
    exp: now + 900,
    ...overrides,
  }
}

describe('signAccessToken', () => {
  it('returns a signed JWT string', () => {
    const config = makeConfig()
    const payload = makePayload()
    const token = signAccessToken(payload, config)

    expect(typeof token).toBe('string')
    expect(token.split('.')).toHaveLength(3)
  })

  it('uses HS256 by default', () => {
    const config = makeConfig()
    const payload = makePayload()
    const token = signAccessToken(payload, config)
    const header = JSON.parse(
      Buffer.from(token.split('.')[0]!, 'base64url').toString(),
    ) as { alg?: string }
    expect(header.alg).toBe('HS256')
  })

  it('respects custom algorithm', () => {
    const config = makeConfig({ algorithm: 'HS384' })
    const payload = makePayload()
    const token = signAccessToken(payload, config)
    const header = JSON.parse(
      Buffer.from(token.split('.')[0]!, 'base64url').toString(),
    ) as { alg?: string }
    expect(header.alg).toBe('HS384')
  })

  it.each(['HS256', 'HS384', 'HS512'] as const)(
    'round-trips with %s',
    algorithm => {
      const config = makeConfig({ algorithm })
      const payload = makePayload({ userId: `user-${algorithm}` })
      const token = signAccessToken(payload, config)
      const verified = verifyAccessToken(token, config)

      expect(verified).not.toBeNull()
      expect(verified?.userId).toBe(`user-${algorithm}`)
      expect(verified?.sessionId).toBe(payload.sessionId)
    },
  )

  it('throws for unsupported algorithm', () => {
    const config = makeConfig({
      algorithm: 'RS256' as NonNullable<AuthConfig['algorithm']>,
    })
    expect(() => signAccessToken(makePayload(), config)).toThrow()
  })

  it('throws for non-object payloads', () => {
    const config = makeConfig()
    expect(() =>
      signAccessToken(null as unknown as AccessTokenPayload, config),
    ).toThrow('JWT payload must be a plain object')
    expect(() =>
      signAccessToken(['not-an-object'] as unknown as AccessTokenPayload, config),
    ).toThrow('JWT payload must be a plain object')
  })

  it('embeds payload claims in the token', () => {
    const config = makeConfig()
    const payload = makePayload({ userId: 'alice', sessionId: 'sess-1' })
    const token = signAccessToken(payload, config)
    const decoded = decodeToken(token)
    expect(decoded?.userId).toBe('alice')
    expect(decoded?.sessionId).toBe('sess-1')
  })
})

describe('verifyAccessToken', () => {
  it('verifies and returns payload for a valid token', () => {
    const config = makeConfig()
    const payload = makePayload()
    const token = signAccessToken(payload, config)

    const result = verifyAccessToken(token, config)
    expect(result).not.toBeNull()
    expect(result!.userId).toBe(payload.userId)
    expect(result!.sessionId).toBe(payload.sessionId)
  })

  it('strips Bearer prefix before verifying', () => {
    const config = makeConfig()
    const payload = makePayload()
    const token = signAccessToken(payload, config)

    const result = verifyAccessToken(`Bearer ${token}`, config)
    expect(result).not.toBeNull()
    expect(result!.userId).toBe(payload.userId)
  })

  it('strips bearer prefix case-insensitively', () => {
    const config = makeConfig()
    const payload = makePayload()
    const token = signAccessToken(payload, config)

    const result = verifyAccessToken(`bearer ${token}`, config)
    expect(result).not.toBeNull()
    expect(result!.userId).toBe(payload.userId)
  })

  it('returns null for expired tokens', () => {
    const config = makeConfig({ accessTokenExpiryMinutes: 1 })
    const pastTime = Math.floor(Date.now() / 1000) - 3600
    const payload = makePayload({ iat: pastTime, exp: pastTime + 60 })
    const token = createRawJwt({ alg: 'HS256', typ: 'JWT' }, payload, config.secret)

    const result = verifyAccessToken(token, config)
    expect(result).toBeNull()
  })

  it('returns null for token signed with wrong secret', () => {
    const config = makeConfig()
    const payload = makePayload()
    const token = createRawJwt({ alg: 'HS256', typ: 'JWT' }, payload, 'wrong-secret')

    const result = verifyAccessToken(token, config)
    expect(result).toBeNull()
  })

  it('returns null for algorithm mismatch', () => {
    const config = makeConfig({ algorithm: 'HS256' })
    const payload = makePayload()
    const token = createRawJwt(
      { alg: 'HS384', typ: 'JWT' },
      payload,
      config.secret,
      'HS384',
    )

    const result = verifyAccessToken(token, config)
    expect(result).toBeNull()
  })

  it('returns null for unsupported algorithm in config', () => {
    const config = makeConfig({
      algorithm: 'RS256' as NonNullable<AuthConfig['algorithm']>,
    })
    const token = createRawJwt({ alg: 'HS256', typ: 'JWT' }, makePayload(), SECRET)
    expect(verifyAccessToken(token, config)).toBeNull()
  })

  it('rejects alg "none" tokens with empty or non-empty signatures', () => {
    const config = makeConfig()
    const payload = makePayload()
    const emptySigNone = createRawJwt({ alg: 'none', typ: 'JWT' }, payload, '', 'none')
    const [h, p] = emptySigNone.split('.')
    const forgedSigNone = `${h}.${p}.${signRawSegment(`${h}.${p}`, config.secret, 'HS256')}`

    expect(verifyAccessToken(emptySigNone, config)).toBeNull()
    expect(verifyAccessToken(forgedSigNone, config)).toBeNull()
  })

  it('rejects tampered header, payload, or signature', () => {
    const config = makeConfig()
    const token = signAccessToken(makePayload(), config)
    const [h, p, s] = token.split('.') as [string, string, string]

    const flippedHeader = encodeSegment({ alg: 'HS256', typ: 'JWS' })
    const flippedPayload = encodeSegment(makePayload({ userId: 'attacker' }))
    const flippedSig = (s[0] === 'a' ? 'b' : 'a') + s.slice(1)

    expect(verifyAccessToken(`${flippedHeader}.${p}.${s}`, config)).toBeNull()
    expect(verifyAccessToken(`${h}.${flippedPayload}.${s}`, config)).toBeNull()
    expect(verifyAccessToken(`${h}.${p}.${flippedSig}`, config)).toBeNull()
  })

  it('rejects non-canonical base64url segments and wrong segment counts', () => {
    const config = makeConfig()
    const token = signAccessToken(makePayload(), config)
    const [h, p, s] = token.split('.') as [string, string, string]

    expect(verifyAccessToken('not-a-jwt', config)).toBeNull()
    expect(verifyAccessToken('', config)).toBeNull()
    expect(verifyAccessToken('a.b.c', config)).toBeNull()
    expect(verifyAccessToken(`${h}.${p}`, config)).toBeNull()
    expect(verifyAccessToken(`${h}.${p}.${s}.extra`, config)).toBeNull()
    expect(verifyAccessToken(`${h}.${p}=${s ? `.${s}` : ''}`, config)).toBeNull()
    expect(verifyAccessToken(`${h}.${p}.${s}=`, config)).toBeNull()
    expect(verifyAccessToken(`${h}.${p}.${s}+`, config)).toBeNull()
    expect(verifyAccessToken(`${h}.${p}.${s.slice(0, -1)}B`, config)).toBeNull()
  })

  it('rejects non-object JSON header or payload', () => {
    const config = makeConfig()
    const validPayload = makePayload()

    const arrayHeader = createRawJwt(['HS256'], validPayload, config.secret)
    const stringPayload = createRawJwt({ alg: 'HS256' }, 'user-123', config.secret)
    const nullPayload = createRawJwt({ alg: 'HS256' }, null, config.secret)
    const arrayPayload = createRawJwt({ alg: 'HS256' }, [1, 2, 3], config.secret)

    expect(verifyAccessToken(arrayHeader, config)).toBeNull()
    expect(verifyAccessToken(stringPayload, config)).toBeNull()
    expect(verifyAccessToken(nullPayload, config)).toBeNull()
    expect(verifyAccessToken(arrayPayload, config)).toBeNull()
  })

  it('rejects missing or non-finite exp and iat claims', () => {
    const config = makeConfig()
    const now = Math.floor(Date.now() / 1000)

    const missingExp = createRawJwt(
      { alg: 'HS256' },
      { userId: 'u', sessionId: 's', iat: now },
      config.secret,
    )
    const missingIat = createRawJwt(
      { alg: 'HS256' },
      { userId: 'u', sessionId: 's', exp: now + 900 },
      config.secret,
    )
    const stringExp = createRawJwt(
      { alg: 'HS256' },
      { userId: 'u', sessionId: 's', iat: now, exp: String(now + 900) },
      config.secret,
    )

    expect(verifyAccessToken(missingExp, config)).toBeNull()
    expect(verifyAccessToken(missingIat, config)).toBeNull()
    expect(verifyAccessToken(stringExp, config)).toBeNull()
  })

  it('enforces nbf when present', () => {
    const config = makeConfig()
    const now = Math.floor(Date.now() / 1000)

    const futureNbf = createRawJwt(
      { alg: 'HS256' },
      { ...makePayload(), nbf: now + 60 },
      config.secret,
    )
    const validNbf = createRawJwt(
      { alg: 'HS256' },
      { ...makePayload(), nbf: now - 1 },
      config.secret,
    )

    expect(verifyAccessToken(futureNbf, config)).toBeNull()
    expect(verifyAccessToken(validNbf, config)).not.toBeNull()
  })

  it('rejects tokens whose iat exceeds maxAge even when exp is still in the future', () => {
    const config = makeConfig({ accessTokenExpiryMinutes: 1 })
    const now = Math.floor(Date.now() / 1000)
    const token = createRawJwt(
      { alg: 'HS256', typ: 'JWT' },
      makePayload({ iat: now - 120, exp: now + 600 }),
      config.secret,
    )

    expect(verifyAccessToken(token, config)).toBeNull()
  })

  it('rejects empty signing secrets on sign and verify', () => {
    const emptyConfig = makeConfig({ secret: '' })
    expect(() => signAccessToken(makePayload(), emptyConfig)).toThrow()

    const validToken = signAccessToken(makePayload(), makeConfig())
    expect(verifyAccessToken(validToken, emptyConfig)).toBeNull()
  })

  it('accepts iat within allowed future clock skew and rejects beyond it', () => {
    const config = makeConfig()
    const now = Math.floor(Date.now() / 1000)
    const withinSkewToken = createRawJwt(
      { alg: 'HS256', typ: 'JWT' },
      makePayload({ iat: now + JWT_CLOCK_SKEW_SECONDS, exp: now + 900 }),
      config.secret,
    )
    const beyondSkewToken = createRawJwt(
      { alg: 'HS256', typ: 'JWT' },
      makePayload({ iat: now + JWT_CLOCK_SKEW_SECONDS + 1, exp: now + 900 }),
      config.secret,
    )

    expect(verifyAccessToken(withinSkewToken, config)).not.toBeNull()
    expect(verifyAccessToken(beyondSkewToken, config)).toBeNull()
  })

  it('uses default 15 minute maxAge when accessTokenExpiryMinutes is not set', () => {
    const config = makeConfig()
    delete (config as { accessTokenExpiryMinutes?: number }).accessTokenExpiryMinutes
    const payload = makePayload()
    const token = signAccessToken(payload, config)

    const result = verifyAccessToken(token, config)
    expect(result).not.toBeNull()
  })

  it('round-trips with sign and verify', () => {
    const config = makeConfig()
    const payload = makePayload({
      userId: 'round-trip-user',
      sessionId: 'rt-session',
    })
    const token = signAccessToken(payload, config)
    const verified = verifyAccessToken(token, config)

    expect(verified).not.toBeNull()
    expect(verified!.userId).toBe('round-trip-user')
    expect(verified!.sessionId).toBe('rt-session')
    expect(verified!.iat).toBe(payload.iat)
    expect(verified!.exp).toBe(payload.exp)
  })
})

describe('decodeToken', () => {
  it('decodes a valid token without verification', () => {
    const config = makeConfig()
    const payload = makePayload({ userId: 'decode-test' })
    const token = signAccessToken(payload, config)

    const decoded = decodeToken(token)
    expect(decoded).not.toBeNull()
    expect(decoded!.userId).toBe('decode-test')
  })

  it('strips Bearer prefix before decoding', () => {
    const config = makeConfig()
    const payload = makePayload()
    const token = signAccessToken(payload, config)

    const decoded = decodeToken(`Bearer ${token}`)
    expect(decoded).not.toBeNull()
    expect(decoded!.userId).toBe(payload.userId)
  })

  it('decodes expired tokens without error', () => {
    const pastTime = Math.floor(Date.now() / 1000) - 7200
    const payload = makePayload({ iat: pastTime, exp: pastTime + 60 })
    const token = createRawJwt({ alg: 'HS256', typ: 'JWT' }, payload, SECRET)

    const decoded = decodeToken(token)
    expect(decoded).not.toBeNull()
    expect(decoded!.userId).toBe(payload.userId)
    expect(decoded!.exp).toBeLessThan(Date.now() / 1000)
  })

  it('decodes tokens signed with a different secret', () => {
    const payload = makePayload({ userId: 'other-secret-user' })
    const token = createRawJwt(
      { alg: 'HS256', typ: 'JWT' },
      payload,
      'completely-different-secret',
    )

    const decoded = decodeToken(token)
    expect(decoded).not.toBeNull()
    expect(decoded!.userId).toBe('other-secret-user')
  })

  it('returns null for malformed input or non-object JSON', () => {
    const nonObjectPayload = createRawJwt({ alg: 'HS256' }, ['not-an-object'], SECRET)
    const badJson = `${encodeSegment({ alg: 'HS256' })}.${Buffer.from('{bad', 'utf8').toString('base64url')}.sig`

    expect(decodeToken('not-a-jwt')).toBeNull()
    expect(decodeToken('')).toBeNull()
    expect(decodeToken(nonObjectPayload)).toBeNull()
    expect(decodeToken(badJson)).toBeNull()
  })
})
