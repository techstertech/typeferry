// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { usePasskeyAuthentication, usePasskeyRegistration, usePasskeySupport } from './use-passkey'

describe('React passkey hooks', () => {
  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
  })

  it('resolves web support synchronously and iOS support asynchronously with unmount guard', async () => {
    const { result: web } = renderHook(() =>
      usePasskeySupport({ isNative: false, checkWebSupported: () => true }),
    )
    expect(web.current).toBe(true)

    let resolveCheck: ((value: boolean) => void) | undefined
    const checkNativeAvailable = vi.fn(
      () =>
        new Promise<boolean>(resolve => {
          resolveCheck = resolve
        }),
    )

    const hook = renderHook(() => usePasskeySupport({ isNative: true, checkNativeAvailable }))
    expect(hook.result.current).toBe(false)
    resolveCheck?.(true)
    await vi.waitFor(() => expect(hook.result.current).toBe(true))

    let staleResolve: ((value: boolean) => void) | undefined
    const unmounting = renderHook(() =>
      usePasskeySupport({
        isNative: true,
        checkNativeAvailable: () => new Promise<boolean>(resolve => { staleResolve = resolve }),
      }),
    )
    unmounting.unmount()
    staleResolve?.(true)
    expect(unmounting.result.current).toBe(false)
  })

  it('runs authentication, handles errors, and resets silently on cancellation', async () => {
    const onAuthenticated = vi.fn()
    const requestOptions = vi.fn(async () => ({
      challengeId: 'challenge-1',
      options: { challenge: 'abc', rpId: 'example.com' },
    }))
    const authenticateCredential = vi.fn(async () => ({
      id: 'cred-1',
      rawId: 'cred-1',
      type: 'public-key' as const,
      response: { clientDataJSON: 'c', authenticatorData: 'a', signature: 's' },
      clientExtensionResults: {},
    }))
    const verifyAuthentication = vi.fn(async () => ({ token: 'jwt-1' }))

    const { result } = renderHook(() =>
      usePasskeyAuthentication({
        requestOptions,
        authenticateCredential,
        verifyAuthentication,
        onAuthenticated,
      }),
    )

    await act(async () => {
      await result.current.authenticate()
    })
    expect(verifyAuthentication).toHaveBeenCalledWith({
      challengeId: 'challenge-1',
      credential: expect.objectContaining({ id: 'cred-1' }),
    })
    expect(onAuthenticated).toHaveBeenCalledWith({ token: 'jwt-1' })
    expect(result.current.state).toBe('authenticating')
    expect(result.current.error).toBeNull()

    authenticateCredential.mockRejectedValueOnce(new Error('NotAllowedError: user cancelled'))
    await act(async () => {
      await result.current.authenticate()
    })
    expect(result.current.state).toBe('idle')
    expect(result.current.error).toBeNull()

    verifyAuthentication.mockRejectedValueOnce(new Error('Verification rejected'))
    await act(async () => {
      await result.current.authenticate()
    })
    expect(result.current.state).toBe('error')
    expect(result.current.error).toBe('Verification rejected')
  })

  it('runs registration through naming and verification and resets silently on cancellation', async () => {
    const requestOptions = vi.fn(async () => ({
      challengeId: 'reg-1',
      options: {
        challenge: 'abc',
        rp: { id: 'example.com', name: 'Example' },
        user: { id: 'u1', name: 'user@example.com', displayName: 'User' },
        pubKeyCredParams: [{ alg: -7, type: 'public-key' as const }],
      },
    }))
    const registerCredential = vi.fn(async () => ({
      id: 'cred-reg',
      rawId: 'cred-reg',
      type: 'public-key' as const,
      response: { clientDataJSON: 'c', attestationObject: 'a' },
      clientExtensionResults: {},
    }))
    const verifyRegistration = vi.fn(async () => ({ verified: true }))

    const { result } = renderHook(() =>
      usePasskeyRegistration({ requestOptions, registerCredential, verifyRegistration }),
    )

    await act(async () => {
      await result.current.startRegistration()
    })
    expect(result.current.state).toBe('naming')

    await act(async () => {
      await result.current.submitName('Work Laptop')
    })
    expect(verifyRegistration).toHaveBeenCalledWith({
      challengeId: 'reg-1',
      credential: expect.objectContaining({ id: 'cred-reg' }),
      name: 'Work Laptop',
    })
    expect(result.current.state).toBe('success')

    act(() => {
      result.current.reset()
    })
    expect(result.current.state).toBe('idle')

    registerCredential.mockRejectedValueOnce(new Error('Prompt cancelled'))
    await act(async () => {
      await result.current.startRegistration()
    })
    expect(result.current.state).toBe('idle')
    expect(result.current.error).toBeNull()
  })
})
