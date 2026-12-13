/**
 * Structural WebAuthn JSON types compatible with `@simplewebauthn/browser` and
 * `@simplewebauthn/server` without importing optional peer type declarations into
 * TypeFerry's public declaration graph.
 */

export type WebAuthnUserVerificationRequirement = 'required' | 'preferred' | 'discouraged'

export type WebAuthnAuthenticatorAttachment = 'cross-platform' | 'platform'

export type WebAuthnAuthenticatorTransport =
  | 'ble'
  | 'cable'
  | 'hybrid'
  | 'internal'
  | 'nfc'
  | 'smart-card'
  | 'usb'

export type WebAuthnResidentKeyRequirement = 'discouraged' | 'preferred' | 'required'

export type WebAuthnAttestationConveyancePreference = 'direct' | 'enterprise' | 'indirect' | 'none'

export type WebAuthnPublicKeyCredentialHint = 'hybrid' | 'security-key' | 'client-device'

export interface WebAuthnPublicKeyCredentialDescriptorJSON {
  id: string
  type: 'public-key'
  transports?: WebAuthnAuthenticatorTransport[]
}

export interface WebAuthnAuthenticatorSelectionCriteria {
  authenticatorAttachment?: WebAuthnAuthenticatorAttachment
  requireResidentKey?: boolean
  residentKey?: WebAuthnResidentKeyRequirement
  userVerification?: WebAuthnUserVerificationRequirement
}

export interface WebAuthnClientExtensionInputs {
  appid?: string
  credProps?: boolean
  hmacCreateSecret?: boolean
  minPinLength?: boolean
}

export interface WebAuthnClientExtensionOutputs {
  appid?: boolean
  credProps?: { rk?: boolean }
  hmacCreateSecret?: boolean
}

export interface WebAuthnCreationOptionsJSON {
  rp: {
    id?: string
    name: string
  }
  user: {
    id: string
    name: string
    displayName: string
  }
  challenge: string
  pubKeyCredParams: Array<{
    alg: number
    type: 'public-key'
  }>
  timeout?: number
  excludeCredentials?: WebAuthnPublicKeyCredentialDescriptorJSON[]
  authenticatorSelection?: WebAuthnAuthenticatorSelectionCriteria
  hints?: WebAuthnPublicKeyCredentialHint[]
  attestation?: WebAuthnAttestationConveyancePreference
  extensions?: WebAuthnClientExtensionInputs
}

export interface WebAuthnRequestOptionsJSON {
  challenge: string
  timeout?: number
  rpId?: string
  allowCredentials?: WebAuthnPublicKeyCredentialDescriptorJSON[]
  userVerification?: WebAuthnUserVerificationRequirement
  hints?: WebAuthnPublicKeyCredentialHint[]
  extensions?: WebAuthnClientExtensionInputs
}

export interface WebAuthnAuthenticatorAttestationResponseJSON {
  clientDataJSON: string
  attestationObject: string
  authenticatorData?: string
  transports?: WebAuthnAuthenticatorTransport[]
  publicKeyAlgorithm?: number
  publicKey?: string
}

export interface WebAuthnAuthenticatorAssertionResponseJSON {
  clientDataJSON: string
  authenticatorData: string
  signature: string
  userHandle?: string
}

export interface WebAuthnRegistrationCredentialJSON {
  id: string
  rawId: string
  response: WebAuthnAuthenticatorAttestationResponseJSON
  authenticatorAttachment?: WebAuthnAuthenticatorAttachment
  clientExtensionResults: WebAuthnClientExtensionOutputs
  type: 'public-key'
}

export interface WebAuthnAuthenticationCredentialJSON {
  id: string
  rawId: string
  response: WebAuthnAuthenticatorAssertionResponseJSON
  authenticatorAttachment?: WebAuthnAuthenticatorAttachment
  clientExtensionResults: WebAuthnClientExtensionOutputs
  type: 'public-key'
}
