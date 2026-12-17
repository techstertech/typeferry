import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server'
import { isoBase64URL } from '@simplewebauthn/server/helpers'
import { z } from 'zod'

import { PublicError } from '../../../utils/errors'
import type {
  WebAuthnAuthenticationCredentialJSON,
  WebAuthnAuthenticatorSelectionCriteria,
  WebAuthnAuthenticatorTransport,
  WebAuthnCreationOptionsJSON,
  WebAuthnRegistrationCredentialJSON,
  WebAuthnRequestOptionsJSON,
  WebAuthnUserVerificationRequirement,
} from '../../webauthn-types'

export type WebAuthnRegistrationAttestationType = 'direct' | 'enterprise' | 'none'

export type * from '../../webauthn-types'

export interface WebAuthnConfig {
  readonly rpId: string
  readonly rpName: string
  readonly origin: string
}

export interface ResolveWebAuthnConfigOptions {
  readonly host?: string
  readonly rpId?: string
  readonly rpName?: string
  readonly defaultRpName?: string
  readonly allowFallbackHost?: boolean
  readonly fallbackHost?: string
  readonly missingHostErrorMessage?: string
}

/**
 * Derives WebAuthn Relying Party settings from runtime configuration and fails
 * closed when an authoritative HTTPS host URL is missing outside fallback mode.
 */
const LOCAL_WEBAUTHN_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

const VALID_WEBAUTHN_TRANSPORTS: ReadonlySet<WebAuthnAuthenticatorTransport> = new Set([
  'ble',
  'cable',
  'hybrid',
  'internal',
  'nfc',
  'smart-card',
  'usb',
])

function normalizeWebAuthnTransports(
  transports: readonly string[] | undefined,
): WebAuthnAuthenticatorTransport[] {
  if (!transports) return []
  return transports.filter(
    (transport): transport is WebAuthnAuthenticatorTransport =>
      VALID_WEBAUTHN_TRANSPORTS.has(transport as WebAuthnAuthenticatorTransport),
  )
}

export function resolveWebAuthnConfig(options: ResolveWebAuthnConfigOptions = {}): WebAuthnConfig {
  const host = options.host?.trim()

  if (!host && !options.allowFallbackHost) {
    throw new Error(options.missingHostErrorMessage ?? 'HOST URL is required for WebAuthn configuration.')
  }

  const parsedUrl = new URL(host || options.fallbackHost || 'http://localhost:8000')
  const isLoopback = LOCAL_WEBAUTHN_HOSTS.has(parsedUrl.hostname)
  if (parsedUrl.protocol !== 'https:' && !(parsedUrl.protocol === 'http:' && isLoopback)) {
    throw new Error('WebAuthn origin must use HTTPS unless targeting localhost or loopback.')
  }

  const rpId = options.rpId?.trim() || parsedUrl.hostname
  const rpName = options.rpName?.trim() || options.defaultRpName || 'TypeFerry App'

  return {
    rpId,
    rpName,
    origin: parsedUrl.origin,
  }
}

export const webAuthnRegistrationCredentialSchema = z.object({
  id: z.string().min(1).max(1024),
  rawId: z.string().min(1).max(1024),
  response: z.object({
    clientDataJSON: z.string().min(1),
    attestationObject: z.string().min(1),
    transports: z.array(z.string()).optional(),
    publicKeyAlgorithm: z.number().optional(),
    publicKey: z.string().optional(),
    authenticatorData: z.string().optional(),
  }),
  type: z.literal('public-key'),
  clientExtensionResults: z.record(z.string(), z.unknown()).optional(),
  authenticatorAttachment: z.string().optional(),
})

export const webAuthnAuthenticationCredentialSchema = z.object({
  id: z.string().min(1).max(1024),
  rawId: z.string().min(1).max(1024),
  response: z.object({
    clientDataJSON: z.string().min(1),
    authenticatorData: z.string().min(1),
    signature: z.string().min(1),
    userHandle: z.string().optional(),
  }),
  type: z.literal('public-key'),
  clientExtensionResults: z.record(z.string(), z.unknown()).optional(),
  authenticatorAttachment: z.string().optional(),
})

export type WebAuthnChallengeType = 'registration' | 'authentication'

export interface WebAuthnStoredChallenge<TUserId = string, TChallengeId = string> {
  readonly id: TChallengeId
  readonly challenge: string
  readonly type: WebAuthnChallengeType
  readonly userId?: TUserId
}

export interface WebAuthnStoredCredential<TUserId = string> {
  readonly userId: TUserId
  readonly credentialId: string
  /** Base64URL-encoded COSE public key bytes. */
  readonly publicKey: string
  readonly counter: number
  readonly transports?: readonly WebAuthnAuthenticatorTransport[]
}

export interface WebAuthnNewCredential {
  readonly credentialId: string
  /** Base64URL-encoded COSE public key bytes. */
  readonly publicKey: string
  readonly counter: number
  readonly transports: readonly WebAuthnAuthenticatorTransport[]
  readonly name: string
  readonly createdAt: Date
  readonly lastUsedAt: Date
}

export interface WebAuthnChallengeStore<TUserId = string, TChallengeId = string> {
  create(input: {
    readonly challenge: string
    readonly type: WebAuthnChallengeType
    readonly userId?: TUserId
  }): Promise<{ readonly id: TChallengeId }>
  /**
   * Must atomically consume and invalidate the challenge so concurrent or
   * replayed verifications cannot reuse it. Returns null when expired/missing.
   */
  consume(challengeId: TChallengeId): Promise<WebAuthnStoredChallenge<TUserId, TChallengeId> | null>
}

export interface WebAuthnCredentialStore<TUserId = string> {
  listForUser(userId: TUserId): Promise<readonly WebAuthnStoredCredential<TUserId>[] | null>
  saveCredential(userId: TUserId, credential: WebAuthnNewCredential): Promise<void>
  findByCredentialId(credentialId: string): Promise<WebAuthnStoredCredential<TUserId> | null>
  /**
   * Atomically updates the stored signature counter conditioned on `expectedCounter`.
   * Returning `false` rejects the ceremony as a replay attempt.
   */
  updateCounter(input: {
    readonly userId: TUserId
    readonly credentialId: string
    readonly expectedCounter: number
    readonly newCounter: number
    readonly lastUsedAt: Date
  }): Promise<boolean | void>
}

export interface WebAuthnErrorMessages {
  readonly userNotFound?: string
  readonly challengeExpired?: string
  readonly invalidChallenge?: string
  readonly registrationFailed?: string
  readonly passkeyNotFound?: string
  readonly authenticationFailed?: string
  readonly replayDetected?: string
}

export interface CreateWebAuthnHandlersOptions<TUserId = string, TChallengeId = string> {
  readonly getConfig: () => WebAuthnConfig | Promise<WebAuthnConfig>
  readonly challenges: WebAuthnChallengeStore<TUserId, TChallengeId>
  readonly credentials: WebAuthnCredentialStore<TUserId>
  readonly userIdsEqual?: (left: TUserId | undefined, right: TUserId) => boolean
  readonly attestationType?: WebAuthnRegistrationAttestationType
  readonly authenticatorSelection?: WebAuthnAuthenticatorSelectionCriteria
  readonly authenticationUserVerification?: WebAuthnUserVerificationRequirement
  readonly requireRegistrationUserVerification?: boolean
  readonly requireAuthenticationUserVerification?: boolean
  readonly messages?: WebAuthnErrorMessages
  readonly createError?: (message: string) => Error
}

export interface WebAuthnHandlers<TUserId = string, TChallengeId = string> {
  createRegistrationOptions(input: {
    readonly userId: TUserId
    readonly userName: string
    readonly userDisplayName?: string
  }): Promise<{
    readonly options: WebAuthnCreationOptionsJSON
    readonly challengeId: TChallengeId
  }>
  verifyRegistration(input: {
    readonly userId: TUserId
    readonly challengeId: TChallengeId
    readonly credential: WebAuthnRegistrationCredentialJSON
    readonly name: string
  }): Promise<{
    readonly verified: true
    readonly credential: WebAuthnNewCredential
  }>
  createAuthenticationOptions(): Promise<{
    readonly options: WebAuthnRequestOptionsJSON
    readonly challengeId: TChallengeId
  }>
  verifyAuthentication(input: {
    readonly challengeId: TChallengeId
    readonly credential: WebAuthnAuthenticationCredentialJSON
  }): Promise<{
    readonly verified: true
    readonly userId: TUserId
    readonly credentialId: string
    readonly newCounter: number
  }>
}

type RegistrationVerifyInput = Parameters<typeof verifyRegistrationResponse>[0]['response']
type AuthenticationVerifyInput = Parameters<typeof verifyAuthenticationResponse>[0]['response']

export function createWebAuthnHandlers<TUserId = string, TChallengeId = string>(
  handlerOptions: CreateWebAuthnHandlersOptions<TUserId, TChallengeId>,
): WebAuthnHandlers<TUserId, TChallengeId> {
  const {
    getConfig,
    challenges,
    credentials,
    userIdsEqual = (left, right) => String(left) === String(right),
    attestationType = 'none',
    authenticatorSelection = {
      residentKey: 'required',
      userVerification: 'preferred',
    },
    authenticationUserVerification = 'preferred',
    requireRegistrationUserVerification,
    requireAuthenticationUserVerification,
    messages = {},
    createError = message => new PublicError(message),
  } = handlerOptions

  const errorMessages = {
    userNotFound: messages.userNotFound ?? 'User not found',
    challengeExpired: messages.challengeExpired ?? 'Challenge expired',
    invalidChallenge: messages.invalidChallenge ?? 'Invalid challenge',
    registrationFailed: messages.registrationFailed ?? 'Passkey registration failed',
    passkeyNotFound: messages.passkeyNotFound ?? 'Passkey not found',
    authenticationFailed: messages.authenticationFailed ?? 'Passkey authentication failed',
    replayDetected: messages.replayDetected ?? messages.authenticationFailed ?? 'Passkey authentication failed',
  }

  return {
    async createRegistrationOptions({ userId, userName, userDisplayName }) {
      const config = await getConfig()
      const existingPasskeys = await credentials.listForUser(userId)

      if (existingPasskeys === null) {
        throw createError(errorMessages.userNotFound)
      }

      const options = await generateRegistrationOptions({
        rpName: config.rpName,
        rpID: config.rpId,
        userName,
        userDisplayName: userDisplayName ?? userName,
        attestationType,
        excludeCredentials: existingPasskeys.map(passkey => ({
          id: passkey.credentialId,
          ...(passkey.transports ? { transports: [...passkey.transports] } : {}),
        })),
        authenticatorSelection,
      })

      const storedChallenge = await challenges.create({
        challenge: options.challenge,
        type: 'registration',
        userId,
      })

      return {
        options: options as unknown as WebAuthnCreationOptionsJSON,
        challengeId: storedChallenge.id,
      }
    },

    async verifyRegistration({ userId, challengeId, credential, name }) {
      const config = await getConfig()
      const challenge = await challenges.consume(challengeId)

      if (!challenge) {
        throw createError(errorMessages.challengeExpired)
      }

      if (challenge.type !== 'registration' || !userIdsEqual(challenge.userId, userId)) {
        throw createError(errorMessages.invalidChallenge)
      }

      const verification = await verifyRegistrationResponse({
        response: credential as unknown as RegistrationVerifyInput,
        expectedChallenge: challenge.challenge,
        expectedOrigin: config.origin,
        expectedRPID: config.rpId,
        ...(requireRegistrationUserVerification !== undefined
          ? { requireUserVerification: requireRegistrationUserVerification }
          : {}),
      })

      if (!verification.verified || !verification.registrationInfo) {
        throw createError(errorMessages.registrationFailed)
      }

      const { credential: verifiedCredential } = verification.registrationInfo
      const now = new Date()
      const newCredential: WebAuthnNewCredential = {
        credentialId: verifiedCredential.id,
        publicKey: isoBase64URL.fromBuffer(verifiedCredential.publicKey),
        counter: verifiedCredential.counter,
        transports: normalizeWebAuthnTransports(verifiedCredential.transports),
        name,
        createdAt: now,
        lastUsedAt: now,
      }

      await credentials.saveCredential(userId, newCredential)

      return {
        verified: true,
        credential: newCredential,
      }
    },

    async createAuthenticationOptions() {
      const config = await getConfig()
      const options = await generateAuthenticationOptions({
        rpID: config.rpId,
        allowCredentials: [],
        userVerification: authenticationUserVerification,
      })

      const storedChallenge = await challenges.create({
        challenge: options.challenge,
        type: 'authentication',
      })

      return {
        options: options as unknown as WebAuthnRequestOptionsJSON,
        challengeId: storedChallenge.id,
      }
    },

    async verifyAuthentication({ challengeId, credential }) {
      const config = await getConfig()
      const challenge = await challenges.consume(challengeId)

      if (!challenge || challenge.type !== 'authentication') {
        throw createError(errorMessages.challengeExpired)
      }

      const passkey = await credentials.findByCredentialId(credential.id)

      if (!passkey) {
        throw createError(errorMessages.passkeyNotFound)
      }

      const verification = await verifyAuthenticationResponse({
        response: credential as unknown as AuthenticationVerifyInput,
        expectedChallenge: challenge.challenge,
        expectedOrigin: config.origin,
        expectedRPID: config.rpId,
        ...(requireAuthenticationUserVerification !== undefined
          ? { requireUserVerification: requireAuthenticationUserVerification }
          : {}),
        credential: {
          id: passkey.credentialId,
          publicKey: isoBase64URL.toBuffer(passkey.publicKey),
          counter: passkey.counter,
          ...(passkey.transports ? { transports: [...passkey.transports] } : {}),
        },
      })

      if (!verification.verified) {
        throw createError(errorMessages.authenticationFailed)
      }

      const updated = await credentials.updateCounter({
        userId: passkey.userId,
        credentialId: credential.id,
        expectedCounter: passkey.counter,
        newCounter: verification.authenticationInfo.newCounter,
        lastUsedAt: new Date(),
      })

      if (updated === false) {
        throw createError(errorMessages.replayDetected)
      }

      return {
        verified: true,
        userId: passkey.userId,
        credentialId: credential.id,
        newCounter: verification.authenticationInfo.newCounter,
      }
    },
  }
}
