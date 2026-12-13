import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  registerPluginCalls: [] as string[],
  startAuthentication: vi.fn(),
  startRegistration: vi.fn(),
  passkeyPlugin: {
    isAvailable: vi.fn(),
    authenticate: vi.fn(),
    register: vi.fn(),
  },
}))

vi.mock('@capacitor/core', () => ({
  registerPlugin: (name: string) => {
    mocks.registerPluginCalls.push(name)
    // Mirror Capacitor's Proxy trap: `.then` invokes a rejecting native method.
    return new Proxy(
      {},
      {
        get(_target, prop) {
          if (prop === 'isAvailable') return mocks.passkeyPlugin.isAvailable
          if (prop === 'authenticate') return mocks.passkeyPlugin.authenticate
          if (prop === 'register') return mocks.passkeyPlugin.register
          return () => Promise.reject(new Error(`"${name}.${String(prop)}()" is not implemented`))
        },
      },
    )
  },
}))

vi.mock('@simplewebauthn/browser', () => ({
  startAuthentication: mocks.startAuthentication,
  startRegistration: mocks.startRegistration,
}))

import { resetLazyNativePluginsForTesting } from './bridge'
import {
  PASSKEY_CANCELLED_ERROR_MESSAGE,
  authenticatePasskey,
  isNativePasskeyAvailable,
  isPasskeyCancellationError,
  isPasskeySupported,
  registerPasskey,
} from './passkey'

describe('unified native and web passkey client', () => {
  beforeEach(() => {
    resetLazyNativePluginsForTesting()
    mocks.registerPluginCalls.length = 0
    vi.clearAllMocks()
    vi.stubGlobal('__TYPEFERRY_RUNTIME__', { target: 'ios', backendOrigin: 'https://example.com' })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('safely resolves TypeFerryPasskey without invoking Proxy .then traps', async () => {
    mocks.passkeyPlugin.isAvailable.mockResolvedValueOnce({ available: true })
    expect(await isNativePasskeyAvailable()).toBe(true)
    expect(mocks.registerPluginCalls).toEqual(['TypeFerryPasskey'])

    mocks.passkeyPlugin.isAvailable.mockRejectedValueOnce(new Error('bridge error'))
    expect(await isNativePasskeyAvailable()).toBe(false)
  })

  it('routes iOS authentication and registration through TypeFerryPasskey and maps cancellation', async () => {
    const authCredential = {
      id: 'cred-1',
      rawId: 'cred-1',
      type: 'public-key' as const,
      response: { clientDataJSON: 'Y2xpZW50', authenticatorData: 'YXV0aA', signature: 'c2ln' },
      clientExtensionResults: {},
    }
    mocks.passkeyPlugin.authenticate.mockResolvedValueOnce({
      status: 'authenticated',
      credential: authCredential,
    })

    const authResult = await authenticatePasskey({
      challenge: 'challenge-b64url',
      rpId: 'example.com',
      allowCredentials: [{ id: 'allowed-1', type: 'public-key' }],
      userVerification: 'required',
    })

    expect(authResult).toEqual(authCredential)
    expect(mocks.startAuthentication).not.toHaveBeenCalled()
    expect(mocks.passkeyPlugin.authenticate).toHaveBeenCalledWith({
      challenge: 'challenge-b64url',
      rpId: 'example.com',
      allowCredentials: ['allowed-1'],
      userVerification: 'required',
    })

    mocks.passkeyPlugin.authenticate.mockResolvedValueOnce({ status: 'cancelled' })
    await expect(authenticatePasskey({ challenge: 'c', rpId: 'example.com' })).rejects.toThrow(
      PASSKEY_CANCELLED_ERROR_MESSAGE,
    )

    const regCredential = {
      id: 'new-cred-1',
      rawId: 'new-cred-1',
      type: 'public-key' as const,
      response: { clientDataJSON: 'Y2xpZW50', attestationObject: 'YXR0ZXN0' },
      clientExtensionResults: {},
    }
    mocks.passkeyPlugin.register.mockResolvedValueOnce({
      status: 'registered',
      credential: regCredential,
    })

    const regResult = await registerPasskey({
      challenge: 'reg-challenge',
      rp: { id: 'example.com', name: 'Example' },
      user: { id: 'dXNlci0x', name: 'learner@example.com', displayName: 'Learner' },
      excludeCredentials: [{ id: 'existing-1', type: 'public-key' }],
      authenticatorSelection: { userVerification: 'preferred' },
      pubKeyCredParams: [{ alg: -7, type: 'public-key' }],
    })

    expect(regResult).toEqual(regCredential)
    expect(mocks.startRegistration).not.toHaveBeenCalled()

    await expect(
      authenticatePasskey({ challenge: 'c', rpId: '' }),
    ).rejects.toThrow('relying party identifier')
  })

  it('routes web target ceremonies through @simplewebauthn/browser without loading Capacitor', async () => {
    vi.stubGlobal('__TYPEFERRY_RUNTIME__', { target: 'web' })
    vi.stubGlobal('window', { PublicKeyCredential: function PublicKeyCredential() {} })

    mocks.startAuthentication.mockResolvedValueOnce({ id: 'web-auth-1' })
    mocks.startRegistration.mockResolvedValueOnce({ id: 'web-reg-1' })

    expect(await isPasskeySupported()).toBe(true)
    expect(await authenticatePasskey({ challenge: 'c', rpId: 'example.com' })).toEqual({ id: 'web-auth-1' })
    expect(
      await registerPasskey({
        challenge: 'c',
        rp: { id: 'example.com', name: 'Example' },
        user: { id: 'dXNlcg', name: 'a@example.com', displayName: 'A' },
        pubKeyCredParams: [{ alg: -7, type: 'public-key' }],
      }),
    ).toEqual({ id: 'web-reg-1' })

    expect(mocks.registerPluginCalls).toEqual([])
    expect(isPasskeyCancellationError(new Error('NotAllowedError: dismissed'))).toBe(true)
    expect(isPasskeyCancellationError(new Error('Network timeout'))).toBe(false)
  })
})
