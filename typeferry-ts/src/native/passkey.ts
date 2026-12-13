import type {
  WebAuthnAuthenticationCredentialJSON,
  WebAuthnCreationOptionsJSON,
  WebAuthnRegistrationCredentialJSON,
  WebAuthnRequestOptionsJSON,
} from '../auth/webauthn-types'
import { TypeFerryPasskey, type NativePasskeyUserVerification } from './bridge'
import { isNativeIosTarget } from './platform'

export const PASSKEY_CANCELLED_ERROR_MESSAGE = 'NotAllowedError: Passkey prompt cancelled'

const VALID_USER_VERIFICATION = new Set<string>(['required', 'preferred', 'discouraged'])

function normalizeUserVerification(value: string | undefined): NativePasskeyUserVerification | undefined {
  if (!value || !VALID_USER_VERIFICATION.has(value)) return undefined
  return value as NativePasskeyUserVerification
}

/**
 * Identifies passkey prompt cancellation errors across WebAuthn browsers and
 * native iOS `TypeFerryPasskey` bridges.
 */
export function isPasskeyCancellationError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '')

  return message.includes('NotAllowedError') || message.includes('cancelled')
}

export function isWebPasskeySupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    window.PublicKeyCredential !== undefined &&
    typeof window.PublicKeyCredential === 'function'
  )
}

/**
 * Checks whether the iOS host supports native passkeys (iOS 16+ with a valid
 * HTTPS backend origin). Browser builds never load `@capacitor/core`.
 */
export async function isNativePasskeyAvailable(): Promise<boolean> {
  if (!isNativeIosTarget()) return false

  try {
    const result = await TypeFerryPasskey.isAvailable()
    return result?.available === true
  } catch {
    return false
  }
}

export async function isPasskeySupported(): Promise<boolean> {
  if (isNativeIosTarget()) return isNativePasskeyAvailable()
  return isWebPasskeySupported()
}

export async function authenticateWithNativePasskey(
  options: WebAuthnRequestOptionsJSON,
): Promise<WebAuthnAuthenticationCredentialJSON> {
  if (!isNativeIosTarget()) {
    throw new Error('Native passkey sign-in is available only in the iOS app.')
  }

  const rpId = options.rpId?.trim()

  if (!rpId) {
    throw new Error('Passkey sign-in requires a relying party identifier.')
  }

  const allowCredentials = options.allowCredentials?.map(credential => credential.id)
  const userVerification = normalizeUserVerification(options.userVerification)

  const result = await TypeFerryPasskey.authenticate({
    challenge: options.challenge,
    rpId,
    ...(allowCredentials && allowCredentials.length > 0 ? { allowCredentials } : {}),
    ...(userVerification ? { userVerification } : {}),
  })

  if (result.status === 'cancelled') {
    throw new Error(PASSKEY_CANCELLED_ERROR_MESSAGE)
  }

  return result.credential
}

export async function registerWithNativePasskey(
  options: WebAuthnCreationOptionsJSON,
): Promise<WebAuthnRegistrationCredentialJSON> {
  if (!isNativeIosTarget()) {
    throw new Error('Native passkey registration is available only in the iOS app.')
  }

  const rpId = options.rp.id?.trim()

  if (!rpId) {
    throw new Error('Passkey registration requires a relying party identifier.')
  }

  const excludeCredentials = options.excludeCredentials?.map(credential => credential.id)
  const userVerification = normalizeUserVerification(options.authenticatorSelection?.userVerification)

  const result = await TypeFerryPasskey.register({
    challenge: options.challenge,
    rpId,
    userId: options.user.id,
    userName: options.user.name,
    ...(excludeCredentials && excludeCredentials.length > 0 ? { excludeCredentials } : {}),
    ...(userVerification ? { userVerification } : {}),
  })

  if (result.status === 'cancelled') {
    throw new Error(PASSKEY_CANCELLED_ERROR_MESSAGE)
  }

  return result.credential
}

/**
 * Runs a WebAuthn authentication ceremony through `TypeFerryPasskey` on iOS or
 * dynamically loaded `@simplewebauthn/browser` on web.
 */
export async function authenticatePasskey(
  options: WebAuthnRequestOptionsJSON,
): Promise<WebAuthnAuthenticationCredentialJSON> {
  if (isNativeIosTarget()) {
    return authenticateWithNativePasskey(options)
  }

  const { startAuthentication } = await import('@simplewebauthn/browser')

  return (await startAuthentication({
    optionsJSON: options as Parameters<typeof startAuthentication>[0]['optionsJSON'],
  })) as WebAuthnAuthenticationCredentialJSON
}

/**
 * Runs a WebAuthn registration ceremony through `TypeFerryPasskey` on iOS or
 * dynamically loaded `@simplewebauthn/browser` on web.
 */
export async function registerPasskey(
  options: WebAuthnCreationOptionsJSON,
): Promise<WebAuthnRegistrationCredentialJSON> {
  if (isNativeIosTarget()) {
    return registerWithNativePasskey(options)
  }

  const { startRegistration } = await import('@simplewebauthn/browser')

  return (await startRegistration({
    optionsJSON: options as Parameters<typeof startRegistration>[0]['optionsJSON'],
  })) as WebAuthnRegistrationCredentialJSON
}
