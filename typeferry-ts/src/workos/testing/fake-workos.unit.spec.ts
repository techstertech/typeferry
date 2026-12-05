import { WorkOS } from '@workos-inc/node'
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'

import type { WorkOSClientLike } from '../server/types'
import { createFakeWorkOS } from './index'

const TEST_COOKIE_PASSWORD = 'test-cookie-password-at-least-32-chars!!'
const TEST_CLIENT_ID = 'client_test_01'
const TEST_WEBHOOK_SECRET = 'whsec_test_secret_value'

describe('createFakeWorkOS', () => {
  it('matches real @workos-inc/node WorkOS structural contract at compile time', () => {
    const verifyAssignable = (sdk: WorkOS): WorkOSClientLike => sdk
    expect(typeof verifyAssignable).toBe('function')
  })

  it('seeds users, organizations, memberships and exchanges single-use auth codes', async () => {
    const fake = createFakeWorkOS({ nowMs: 1_700_000_000_000 })

    fake.seedUser({
      id: 'user_01',
      email: 'alice@acme.example',
      firstName: 'Alice',
      lastName: 'Manager',
    })
    fake.seedOrganization({ id: 'org_acme', name: 'Acme Properties' })
    fake.setMembership({
      userId: 'user_01',
      organizationId: 'org_acme',
      role: 'property_manager',
      roles: ['property_manager', 'inspector'],
      permissions: ['leases:write', 'tenants:read'],
    })

    const authUrl = fake.workos.userManagement.getAuthorizationUrl({
      clientId: TEST_CLIENT_ID,
      redirectUri: 'https://app.example.com/oauth/workos/callback',
      provider: 'authkit',
      state: 'state_123',
      organizationId: 'org_acme',
    })
    const parsedUrl = new URL(authUrl)

    expect(parsedUrl.searchParams.get('client_id')).toBe(TEST_CLIENT_ID)
    expect(parsedUrl.searchParams.get('state')).toBe('state_123')
    expect(parsedUrl.searchParams.get('organization_id')).toBe('org_acme')

    const code = fake.issueAuthCode({
      userId: 'user_01',
      organizationId: 'org_acme',
    })

    const exchange = await fake.workos.userManagement.authenticateWithCode({
      clientId: TEST_CLIENT_ID,
      code,
      session: { sealSession: true, cookiePassword: TEST_COOKIE_PASSWORD },
    })

    expect(exchange.user.id).toBe('user_01')
    expect(exchange.organizationId).toBe('org_acme')
    expect(exchange.sealedSession).toBeTruthy()

    // Single-use authorization code must reject replay.
    await expect(
      fake.workos.userManagement.authenticateWithCode({
        clientId: TEST_CLIENT_ID,
        code,
        session: { sealSession: true, cookiePassword: TEST_COOKIE_PASSWORD },
      }),
    ).rejects.toThrow()

    const session = fake.workos.userManagement.loadSealedSession({
      sessionData: exchange.sealedSession!,
      cookiePassword: TEST_COOKIE_PASSWORD,
    })
    const authResult = await session.authenticate()

    expect(authResult.authenticated).toBe(true)
    if (!authResult.authenticated) throw new Error('expected authenticated')

    expect(authResult.user.id).toBe('user_01')
    expect(authResult.organizationId).toBe('org_acme')
    expect(authResult.role).toBe('property_manager')
    expect(authResult.roles).toEqual(['property_manager', 'inspector'])
    expect(authResult.permissions).toEqual(['leases:write', 'tenants:read'])
    expect(authResult.accessToken.split('.')).toHaveLength(3)
  })

  it('rejects wrong cookie password when unsealing a session', async () => {
    const fake = createFakeWorkOS()

    fake.seedUser({ id: 'user_01', email: 'alice@acme.example' })
    const code = fake.issueAuthCode({ userId: 'user_01' })
    const exchange = await fake.workos.userManagement.authenticateWithCode({
      clientId: TEST_CLIENT_ID,
      code,
      session: { sealSession: true, cookiePassword: TEST_COOKIE_PASSWORD },
    })

    const wrongSession = fake.workos.userManagement.loadSealedSession({
      sessionData: exchange.sealedSession!,
      cookiePassword: 'different-cookie-password-at-least-32-chars!',
    })
    const result = await wrongSession.authenticate()

    expect(result).toEqual({
      authenticated: false,
      reason: 'invalid_session_cookie',
    })
  })

  it('enforces access token expiry, single-use refresh rotation, org switch, and revocation', async () => {
    const fake = createFakeWorkOS({
      nowMs: 1_700_000_000_000,
      accessTokenTtlMs: 60_000,
    })

    fake.seedUser({ id: 'user_01', email: 'alice@acme.example' })
    fake.seedOrganization({ id: 'org_a' })
    fake.seedOrganization({ id: 'org_b' })
    fake.setMembership({
      userId: 'user_01',
      organizationId: 'org_a',
      role: 'admin',
      permissions: ['org_a:write'],
    })
    fake.setMembership({
      userId: 'user_01',
      organizationId: 'org_b',
      role: 'viewer',
      permissions: ['org_b:read'],
    })

    const code = fake.issueAuthCode({
      userId: 'user_01',
      organizationId: 'org_a',
    })
    const exchange = await fake.workos.userManagement.authenticateWithCode({
      clientId: TEST_CLIENT_ID,
      code,
      session: { sealSession: true, cookiePassword: TEST_COOKIE_PASSWORD },
    })
    const firstSealed = exchange.sealedSession!

    const session1 = fake.workos.userManagement.loadSealedSession({
      sessionData: firstSealed,
      cookiePassword: TEST_COOKIE_PASSWORD,
    })
    const initialAuth = await session1.authenticate()

    expect(initialAuth.authenticated).toBe(true)
    if (!initialAuth.authenticated) throw new Error('expected authenticated')

    // Expire access token directly via helper.
    fake.expireAccessToken(initialAuth.sessionId)

    const expiredAuth = await session1.authenticate()
    expect(expiredAuth).toEqual({
      authenticated: false,
      reason: 'invalid_jwt',
    })

    // Refresh succeeds and switches org_a -> org_b while rotating refresh token.
    const refreshed = await session1.refresh({ organizationId: 'org_b' })
    expect(refreshed.authenticated).toBe(true)
    if (!refreshed.authenticated) throw new Error('expected refreshed')

    expect(refreshed.organizationId).toBe('org_b')
    expect(refreshed.role).toBe('viewer')
    expect(refreshed.permissions).toEqual(['org_b:read'])
    expect(refreshed.sealedSession).toBeTruthy()
    expect(refreshed.sealedSession).not.toBe(firstSealed)

    // Replaying the old refresh token MUST fail (single-use rotation).
    const replayRefresh = await session1.refresh()
    expect(replayRefresh).toEqual({
      authenticated: false,
      reason: 'invalid_grant',
      retryable: false,
    })

    // Revoking the session prevents future refreshes on the rotated cookie too.
    fake.revokeSession(refreshed.sessionId)
    const session2 = fake.workos.userManagement.loadSealedSession({
      sessionData: refreshed.sealedSession!,
      cookiePassword: TEST_COOKIE_PASSWORD,
    })
    const revokedRefresh = await session2.refresh()

    expect(revokedRefresh).toEqual({
      authenticated: false,
      reason: 'invalid_grant',
      retryable: false,
    })
  })

  it('pauses the next refresh deterministically via pauseNextRefresh()', async () => {
    const fake = createFakeWorkOS({ nowMs: 1_700_000_000_000 })

    fake.seedUser({ id: 'user_01', email: 'alice@acme.example' })
    const code = fake.issueAuthCode({ userId: 'user_01' })
    const exchange = await fake.workos.userManagement.authenticateWithCode({
      clientId: TEST_CLIENT_ID,
      code,
      session: { sealSession: true, cookiePassword: TEST_COOKIE_PASSWORD },
    })

    const session = fake.workos.userManagement.loadSealedSession({
      sessionData: exchange.sealedSession!,
      cookiePassword: TEST_COOKIE_PASSWORD,
    })
    const gate = fake.pauseNextRefresh()

    let settled = false
    const refreshPromise = session.refresh().then(res => {
      settled = true
      return res
    })

    await gate.entered
    expect(settled).toBe(false)

    gate.resume()
    const result = await refreshPromise

    expect(settled).toBe(true)
    expect(result.authenticated).toBe(true)
  })

  it('signs and verifies WorkOS webhook payloads and rejects tampering', async () => {
    const fake = createFakeWorkOS({ nowMs: 1_700_000_000_000 })
    const signed = fake.signWebhookPayload(
      {
        id: 'evt_01',
        event: 'session.revoked',
        data: { id: 'session_01', userId: 'user_01' },
      },
      TEST_WEBHOOK_SECRET,
    )

    const verified = await fake.workos.webhooks!.constructEvent({
      payload: signed.body,
      sigHeader: signed.signature,
      secret: TEST_WEBHOOK_SECRET,
    })

    expect(verified.id).toBe('evt_01')
    expect(verified.event).toBe('session.revoked')

    await expect(
      fake.workos.webhooks!.constructEvent({
        payload: signed.body.replace('session_01', 'session_99'),
        sigHeader: signed.signature,
        secret: TEST_WEBHOOK_SECRET,
      }),
    ).rejects.toThrow()

    await expect(
      fake.workos.webhooks!.constructEvent({
        payload: signed.body,
        sigHeader: signed.signature,
        secret: 'wrong_secret',
      }),
    ).rejects.toThrow()
  })

  it('includes PKCE challenge params on getAuthorizationUrl and enforces S256 codeVerifier', async () => {
    const fake = createFakeWorkOS({ nowMs: 1_700_000_000_000 })
    fake.seedUser({ id: 'user_pkce', email: 'pkce@acme.example' })

    const verifier = 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG'
    const challenge = createHash('sha256')
      .update(verifier, 'utf8')
      .digest('base64url')

    const authUrl = new URL(
      fake.workos.userManagement.getAuthorizationUrl({
        clientId: TEST_CLIENT_ID,
        redirectUri: 'com.example.app://auth/callback',
        provider: 'authkit',
        state: 'state_1',
        codeChallenge: challenge,
        codeChallengeMethod: 'S256',
      }),
    )
    expect(authUrl.searchParams.get('code_challenge')).toBe(challenge)
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256')

    const code = fake.issueAuthCode({
      userId: 'user_pkce',
      codeChallenge: challenge,
    })

    await expect(
      fake.workos.userManagement.authenticateWithCode({
        clientId: TEST_CLIENT_ID,
        code,
        codeVerifier: 'wrong-verifier-value-that-does-not-match-challenge',
      }),
    ).rejects.toThrow(/codeVerifier/i)

    const result = await fake.workos.userManagement.authenticateWithCode({
      clientId: TEST_CLIENT_ID,
      code,
      codeVerifier: verifier,
      session: { sealSession: true, cookiePassword: TEST_COOKIE_PASSWORD },
    })
    expect(result.user.id).toBe('user_pkce')
    expect(result.sealedSession).toBeTruthy()
  })
})
