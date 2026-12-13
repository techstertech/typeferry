import { useCallback, useEffect, useState } from 'react'

import type {
  WebAuthnAuthenticationCredentialJSON,
  WebAuthnCreationOptionsJSON,
  WebAuthnRegistrationCredentialJSON,
  WebAuthnRequestOptionsJSON,
} from '../../auth/webauthn-types'
import {
  authenticatePasskey,
  isNativeIosTarget,
  isNativePasskeyAvailable,
  isPasskeyCancellationError,
  isWebPasskeySupported,
  registerPasskey,
} from '../../native'

export interface UsePasskeySupportOptions {
  readonly isNative?: boolean
  readonly checkNativeAvailable?: () => Promise<boolean>
  readonly checkWebSupported?: () => boolean
}

/**
 * Resolves passkey availability synchronously on web and asynchronously through
 * the native Capacitor bridge on iOS.
 */
export function usePasskeySupport(options: UsePasskeySupportOptions = {}): boolean {
  const isNative = options.isNative ?? isNativeIosTarget()
  const checkNativeAvailable = options.checkNativeAvailable ?? isNativePasskeyAvailable
  const checkWebSupported = options.checkWebSupported ?? isWebPasskeySupported
  const [nativeAvailable, setNativeAvailable] = useState(false)

  useEffect(() => {
    if (!isNative) return

    let active = true

    void checkNativeAvailable()
      .then(available => {
        if (active) setNativeAvailable(available)
      })
      .catch(() => {
        if (active) setNativeAvailable(false)
      })

    return () => {
      active = false
    }
  }, [isNative, checkNativeAvailable])

  if (isNative) return nativeAvailable

  return checkWebSupported()
}

export type PasskeyAuthenticationState = 'idle' | 'authenticating' | 'error'

export interface PasskeyChallengeOptions<TOptions> {
  readonly challengeId: string
  readonly options: TOptions
}

export interface UsePasskeyAuthenticationOptions<
  TResult = unknown,
  TOptions extends WebAuthnRequestOptionsJSON = WebAuthnRequestOptionsJSON,
  TCredential = WebAuthnAuthenticationCredentialJSON,
> {
  readonly requestOptions: () => Promise<PasskeyChallengeOptions<TOptions>>
  readonly authenticateCredential?: (options: TOptions) => Promise<TCredential>
  readonly verifyAuthentication: (input: { challengeId: string; credential: TCredential }) => Promise<TResult>
  readonly onAuthenticated?: (result: TResult) => Promise<void> | void
}

export interface UsePasskeyAuthenticationReturn {
  readonly state: PasskeyAuthenticationState
  readonly error: string | null
  readonly authenticate: () => Promise<void>
  readonly reset: () => void
}

/**
 * Coordinates the client-side passkey authentication ceremony: fetching
 * challenge options, prompting the browser or iOS authenticator, and verifying.
 */
export function usePasskeyAuthentication<
  TResult = unknown,
  TOptions extends WebAuthnRequestOptionsJSON = WebAuthnRequestOptionsJSON,
  TCredential = WebAuthnAuthenticationCredentialJSON,
>({
  requestOptions,
  authenticateCredential,
  verifyAuthentication,
  onAuthenticated,
}: UsePasskeyAuthenticationOptions<TResult, TOptions, TCredential>): UsePasskeyAuthenticationReturn {
  const [state, setState] = useState<PasskeyAuthenticationState>('idle')
  const [error, setError] = useState<string | null>(null)

  const authenticate = useCallback(async () => {
    try {
      setState('authenticating')
      setError(null)

      const { options, challengeId } = await requestOptions()
      const performAuthentication =
        authenticateCredential ?? (authenticatePasskey as unknown as (opts: TOptions) => Promise<TCredential>)
      const credential = await performAuthentication(options)
      const result = await verifyAuthentication({ challengeId, credential })

      await onAuthenticated?.(result)
    } catch (err) {
      if (isPasskeyCancellationError(err)) {
        setState('idle')
        return
      }

      setError(err instanceof Error ? err.message : 'Authentication failed')
      setState('error')
    }
  }, [authenticateCredential, onAuthenticated, requestOptions, verifyAuthentication])

  const reset = useCallback(() => {
    setState('idle')
    setError(null)
  }, [])

  return { state, error, authenticate, reset }
}

export type PasskeyRegistrationState = 'idle' | 'requesting' | 'naming' | 'verifying' | 'success' | 'error'

export interface UsePasskeyRegistrationOptions<
  TOptions extends WebAuthnCreationOptionsJSON = WebAuthnCreationOptionsJSON,
  TCredential = WebAuthnRegistrationCredentialJSON,
> {
  readonly requestOptions: () => Promise<PasskeyChallengeOptions<TOptions>>
  readonly registerCredential?: (options: TOptions) => Promise<TCredential>
  readonly verifyRegistration: (input: { challengeId: string; credential: TCredential; name: string }) => Promise<unknown>
}

export interface UsePasskeyRegistrationReturn {
  readonly state: PasskeyRegistrationState
  readonly error: string | null
  readonly startRegistration: () => Promise<void>
  readonly submitName: (name: string) => Promise<void>
  readonly reset: () => void
}

/**
 * Coordinates the passkey registration state machine:
 * idle -> requesting -> naming -> verifying -> success | error.
 */
export function usePasskeyRegistration<
  TOptions extends WebAuthnCreationOptionsJSON = WebAuthnCreationOptionsJSON,
  TCredential = WebAuthnRegistrationCredentialJSON,
>({
  requestOptions,
  registerCredential,
  verifyRegistration,
}: UsePasskeyRegistrationOptions<TOptions, TCredential>): UsePasskeyRegistrationReturn {
  const [state, setState] = useState<PasskeyRegistrationState>('idle')
  const [error, setError] = useState<string | null>(null)
  const [pendingData, setPendingData] = useState<{
    readonly challengeId: string
    readonly credential: TCredential
  } | null>(null)

  const startRegistration = useCallback(async () => {
    try {
      setState('requesting')
      setError(null)

      const { options, challengeId } = await requestOptions()
      const performRegistration =
        registerCredential ?? (registerPasskey as unknown as (opts: TOptions) => Promise<TCredential>)
      const credential = await performRegistration(options)

      setPendingData({ challengeId, credential })
      setState('naming')
    } catch (err) {
      if (isPasskeyCancellationError(err)) {
        setState('idle')
        return
      }

      setError(err instanceof Error ? err.message : 'Registration failed')
      setState('error')
    }
  }, [registerCredential, requestOptions])

  const submitName = useCallback(
    async (name: string) => {
      if (!pendingData) return

      try {
        setState('verifying')
        await verifyRegistration({
          challengeId: pendingData.challengeId,
          credential: pendingData.credential,
          name,
        })
        setPendingData(null)
        setState('success')
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Verification failed')
        setState('error')
      }
    },
    [pendingData, verifyRegistration],
  )

  const reset = useCallback(() => {
    setState('idle')
    setError(null)
    setPendingData(null)
  }, [])

  return { state, error, startRegistration, submitName, reset }
}
