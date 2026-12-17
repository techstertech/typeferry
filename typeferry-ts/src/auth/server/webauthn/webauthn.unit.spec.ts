import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  generateRegistrationOptions: vi.fn(),
  verifyRegistrationResponse: vi.fn(),
  generateAuthenticationOptions: vi.fn(),
  verifyAuthenticationResponse: vi.fn(),
}))

vi.mock('@simplewebauthn/server', () => ({
  generateRegistrationOptions: mocks.generateRegistrationOptions,
  verifyRegistrationResponse: mocks.verifyRegistrationResponse,
  generateAuthenticationOptions: mocks.generateAuthenticationOptions,
  verifyAuthenticationResponse: mocks.verifyAuthenticationResponse,
}))

import { PublicError } from '../../../utils/errors'
import {
  createWebAuthnHandlers,
  resolveWebAuthnConfig,
  webAuthnAuthenticationCredentialSchema,
  webAuthnRegistrationCredentialSchema,
} from './index'

describe('server WebAuthn handlers', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('derives RP config from HOST and fails closed when absent without fallback', () => {
    expect(resolveWebAuthnConfig({ host: 'https://app.example.com:8443/prefix' })).toEqual({
      rpId: 'app.example.com',
      rpName: 'TypeFerry App',
      origin: 'https://app.example.com:8443',
    })

    expect(
      resolveWebAuthnConfig({ allowFallbackHost: true, defaultRpName: 'Example App' }),
    ).toEqual({
      rpId: 'localhost',
      rpName: 'Example App',
      origin: 'http://localhost:8000',
    })

    expect(() => resolveWebAuthnConfig({ allowFallbackHost: false })).toThrow('HOST URL is required')
  })

  it('validates registration and authentication credential shapes with Zod', () => {
    expect(
      webAuthnRegistrationCredentialSchema.safeParse({
        id: 'cred-1',
        rawId: 'cred-1',
        type: 'public-key',
        response: { clientDataJSON: 'c', attestationObject: 'a', transports: ['internal'] },
      }).success,
    ).toBe(true)

    expect(
      webAuthnAuthenticationCredentialSchema.safeParse({
        id: 'cred-1',
        rawId: 'cred-1',
        type: 'public-key',
        response: { clientDataJSON: 'c', authenticatorData: 'd', signature: 's' },
      }).success,
    ).toBe(true)

    expect(
      webAuthnAuthenticationCredentialSchema.safeParse({ id: 'x', type: 'other' }).success,
    ).toBe(false)
  })

  it('handles atomic challenges, credential persistence, and counter replay rejection', async () => {
    const challenges = new Map<string, { id: string; challenge: string; type: 'registration' | 'authentication'; userId?: string }>()
    const saved: Array<{ userId: string; credentialId: string; publicKey: string; counter: number }> = []
    let counterResult = true
    let nextId = 0

    const handlers = createWebAuthnHandlers({
      getConfig: () => ({ rpId: 'example.com', rpName: 'Example', origin: 'https://example.com' }),
      challenges: {
        create: async input => {
          const id = `ch-${++nextId}`
          challenges.set(id, { id, ...input })
          return { id }
        },
        consume: async id => {
          const existing = challenges.get(id) ?? null
          challenges.delete(id)
          return existing
        },
      },
      credentials: {
        listForUser: async userId => (userId === 'user-1' ? [] : null),
        saveCredential: async (userId, credential) => {
          saved.push({
            userId,
            credentialId: credential.credentialId,
            publicKey: credential.publicKey,
            counter: credential.counter,
          })
        },
        findByCredentialId: async credentialId => {
          const match = saved.find(entry => entry.credentialId === credentialId)
          return match ?? null
        },
        updateCounter: async input => {
          if (!counterResult) return false
          const match = saved.find(entry => entry.credentialId === input.credentialId)
          if (match) match.counter = input.newCounter
          return true
        },
      },
      messages: {
        userNotFound: 'errors:userNotFound',
        challengeExpired: 'errors:challengeExpired',
        invalidChallenge: 'errors:invalidChallenge',
        replayDetected: 'errors:authenticationFailed',
      },
    })

    await expect(
      handlers.createRegistrationOptions({ userId: 'missing', userName: 'missing@example.com' }),
    ).rejects.toThrow(new PublicError('errors:userNotFound'))

    mocks.generateRegistrationOptions.mockResolvedValueOnce({
      challenge: 'reg-challenge',
      rp: { id: 'example.com', name: 'Example' },
      user: { id: 'dTE', name: 'user@example.com', displayName: 'User' },
      pubKeyCredParams: [{ alg: -7, type: 'public-key' }],
    })
    const regOpts = await handlers.createRegistrationOptions({
      userId: 'user-1',
      userName: 'user@example.com',
    })
    expect(regOpts.challengeId).toBe('ch-1')

    mocks.verifyRegistrationResponse.mockResolvedValueOnce({
      verified: true,
      registrationInfo: {
        credential: {
          id: 'cred-1',
          publicKey: new Uint8Array([1, 2, 3, 4]),
          counter: 0,
          transports: ['internal'],
        },
      },
    })
    const regCred = {
      id: 'cred-1',
      rawId: 'cred-1',
      type: 'public-key' as const,
      response: { clientDataJSON: 'c', attestationObject: 'a' },
      clientExtensionResults: {},
    }
    const verifiedReg = await handlers.verifyRegistration({
      userId: 'user-1',
      challengeId: regOpts.challengeId,
      credential: regCred,
      name: 'Face ID',
    })
    expect(verifiedReg.verified).toBe(true)
    expect(saved[0]?.publicKey).toBe('AQIDBA')

    await expect(
      handlers.verifyRegistration({
        userId: 'user-1',
        challengeId: regOpts.challengeId,
        credential: regCred,
        name: 'Replay',
      }),
    ).rejects.toThrow('errors:challengeExpired')

    mocks.generateAuthenticationOptions.mockResolvedValueOnce({
      challenge: 'auth-challenge',
      rpId: 'example.com',
    })
    const authOpts = await handlers.createAuthenticationOptions()

    mocks.verifyAuthenticationResponse.mockResolvedValueOnce({
      verified: true,
      authenticationInfo: { newCounter: 5 },
    })
    const verifiedAuth = await handlers.verifyAuthentication({
      challengeId: authOpts.challengeId,
      credential: {
        id: 'cred-1',
        rawId: 'cred-1',
        type: 'public-key',
        response: { clientDataJSON: 'c', authenticatorData: 'd', signature: 's' },
        clientExtensionResults: {},
      },
    })
    expect(verifiedAuth).toEqual({
      verified: true,
      userId: 'user-1',
      credentialId: 'cred-1',
      newCounter: 5,
    })

    counterResult = false
    mocks.generateAuthenticationOptions.mockResolvedValueOnce({ challenge: 'auth-challenge-2' })
    const replayOpts = await handlers.createAuthenticationOptions()
    mocks.verifyAuthenticationResponse.mockResolvedValueOnce({
      verified: true,
      authenticationInfo: { newCounter: 6 },
    })
    await expect(
      handlers.verifyAuthentication({
        challengeId: replayOpts.challengeId,
        credential: {
          id: 'cred-1',
          rawId: 'cred-1',
          type: 'public-key',
          response: { clientDataJSON: 'c', authenticatorData: 'd', signature: 's' },
          clientExtensionResults: {},
        },
      }),
    ).rejects.toThrow('errors:authenticationFailed')
  })

  it('requires HTTPS for non-loopback origins and rejects empty credential IDs', () => {
    expect(() =>
      resolveWebAuthnConfig({ host: 'http://app.example.com' }),
    ).toThrow(/HTTPS/)
    expect(() =>
      resolveWebAuthnConfig({ host: 'http://127.0.0.1:3000' }),
    ).not.toThrow()
    expect(
      webAuthnRegistrationCredentialSchema.safeParse({
        id: '',
        rawId: 'cred-1',
        type: 'public-key',
        response: { clientDataJSON: 'c', attestationObject: 'a' },
      }).success,
    ).toBe(false)
  })

  it('retains known WebAuthn transports and filters unknown future transports during registration', async () => {
    const challenges = new Map<string, { id: string; challenge: string; type: 'registration' | 'authentication'; userId?: string }>()
    const savedTransports: Array<readonly string[] | undefined> = []

    const handlers = createWebAuthnHandlers({
      getConfig: () => ({ rpId: 'example.com', rpName: 'Example', origin: 'https://example.com' }),
      challenges: {
        create: async input => {
          const id = `ch-${challenges.size + 1}`
          challenges.set(id, { id, ...input })
          return { id }
        },
        consume: async id => {
          const existing = challenges.get(id) ?? null
          challenges.delete(id)
          return existing
        },
      },
      credentials: {
        listForUser: async () => [],
        saveCredential: async (_userId, credential) => {
          savedTransports.push(credential.transports)
        },
        findByCredentialId: async () => null,
        updateCounter: async () => true,
      },
    })

    mocks.generateRegistrationOptions.mockResolvedValueOnce({ challenge: 'reg-challenge-transports' })
    const regOpts = await handlers.createRegistrationOptions({
      userId: 'user-1',
      userName: 'user@example.com',
    })

    mocks.verifyRegistrationResponse.mockResolvedValueOnce({
      verified: true,
      registrationInfo: {
        credential: {
          id: 'cred-transports',
          publicKey: new Uint8Array([1, 2, 3]),
          counter: 0,
          transports: ['internal', 'future-transport', 'hybrid', 'unknown'],
        },
      },
    })

    const verified = await handlers.verifyRegistration({
      userId: 'user-1',
      challengeId: regOpts.challengeId,
      credential: {
        id: 'cred-transports',
        rawId: 'cred-transports',
        type: 'public-key',
        response: { clientDataJSON: 'c', attestationObject: 'a' },
        clientExtensionResults: {},
      },
      name: 'Device',
    })

    expect(verified.credential.transports).toEqual(['internal', 'hybrid'])
    expect(savedTransports).toEqual([['internal', 'hybrid']])
  })
})
