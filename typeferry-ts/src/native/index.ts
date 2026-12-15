export {
  TYPEFERRY_NATIVE_PLUGIN_NAME,
  TYPEFERRY_PASSKEY_PLUGIN_NAME,
  TypeFerryNative,
  TypeFerryPasskey,
  createLazyNativePlugin,
  resetLazyNativePluginsForTesting,
} from './bridge'
export type {
  NativeAppState,
  NativeHTTPRequest,
  NativeHTTPResponse,
  NativePasskeyAuthenticateOptions,
  NativePasskeyAuthenticateResult,
  NativePasskeyAvailabilityResult,
  NativePasskeyRegisterOptions,
  NativePasskeyRegisterResult,
  NativePasskeyUserVerification,
  NativePluginListenerHandle,
  TypeFerryNativePlugin,
  TypeFerryPasskeyPlugin,
} from './bridge'

export {
  downloadFile,
  isNativeIos,
  isNativeIosTarget,
  keepNativeScreenAwake,
  nativeHttpFetch,
  onNativeBackground,
} from './platform'

export {
  PASSKEY_CANCELLED_ERROR_MESSAGE,
  authenticatePasskey,
  authenticateWithNativePasskey,
  isNativePasskeyAvailable,
  isPasskeyCancellationError,
  isPasskeySupported,
  isWebPasskeySupported,
  registerPasskey,
  registerWithNativePasskey,
} from './passkey'

export type {
  WebAuthnAttestationConveyancePreference,
  WebAuthnAuthenticationCredentialJSON,
  WebAuthnAuthenticatorAssertionResponseJSON,
  WebAuthnAuthenticatorAttachment,
  WebAuthnAuthenticatorAttestationResponseJSON,
  WebAuthnAuthenticatorSelectionCriteria,
  WebAuthnAuthenticatorTransport,
  WebAuthnClientExtensionInputs,
  WebAuthnClientExtensionOutputs,
  WebAuthnCreationOptionsJSON,
  WebAuthnPublicKeyCredentialDescriptorJSON,
  WebAuthnPublicKeyCredentialHint,
  WebAuthnRegistrationCredentialJSON,
  WebAuthnRequestOptionsJSON,
  WebAuthnResidentKeyRequirement,
  WebAuthnUserVerificationRequirement,
} from '../auth/webauthn-types'

export { NATIVE_FILE_CHUNK_BYTES, NATIVE_FILE_MAX_BYTES, shareNativeFile } from './share-file'
export type { ShareNativeFileOptions } from './share-file'

export { acquireNativeWakeLock } from './wake-lock'
export type { NativeWakeLock } from './wake-lock'
