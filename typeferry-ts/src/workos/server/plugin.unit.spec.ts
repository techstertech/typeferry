import { afterEach, describe, expect, it, vi } from 'vitest'

import { ClientNode } from '../../server/client-node'
import { Server } from '../../server/server'
import { createFakeWorkOS } from '../testing'
import { createWorkOSPlugin } from './plugin'

const VALID_PASSWORD = 'a-very-strong-cookie-password-32-bytes!'
const VALID_REDIRECT_URI = 'https://app.example.com/oauth/workos/callback'

describe('createWorkOSPlugin unit invariants', () => {
  let server: Server | undefined

  afterEach(async () => {
    if (server) {
      await server.close()
      server = undefined
    }
  })

  it('validates configuration eagerly at construction time', () => {
    const fake = createFakeWorkOS()
    const base = {
      workos: fake.workos,
      clientId: 'client_1',
      redirectUri: VALID_REDIRECT_URI,
      cookiePassword: VALID_PASSWORD,
    }

    expect(() =>
      createWorkOSPlugin({ ...base, cookiePassword: 'too-short' }),
    ).toThrow(/cookiePassword/i)

    expect(() =>
      createWorkOSPlugin({ ...base, clientId: '   ' }),
    ).toThrow(/clientId/i)

    expect(() =>
      createWorkOSPlugin({ ...base, redirectUri: 'not-a-url' }),
    ).toThrow(/redirectUri/i)

    expect(() =>
      createWorkOSPlugin({ ...base, redirectUri: 'ftp://app.example.com/cb' }),
    ).toThrow(/redirectUri/i)

    expect(() =>
      createWorkOSPlugin({ ...base, routePrefix: 'oauth/workos' }),
    ).toThrow(/routePrefix/i)

    expect(() =>
      createWorkOSPlugin({ ...base, routePrefix: '/oauth/workos/' }),
    ).toThrow(/routePrefix/i)

    expect(() =>
      createWorkOSPlugin({ ...base, defaultReturnTo: '//evil.example' }),
    ).toThrow(/defaultReturnTo/i)

    expect(() =>
      createWorkOSPlugin({ ...base, revocationTtlMs: 0 }),
    ).toThrow(/revocationTtlMs/i)

    expect(() =>
      createWorkOSPlugin({ ...base, webhooks: { secret: '' } }),
    ).toThrow(/webhook/i)

    expect(() =>
      createWorkOSPlugin({ ...base, native: { redirectUris: [] } }),
    ).toThrow(/native\.redirectUris/i)

    expect(() =>
      createWorkOSPlugin({
        ...base,
        native: { redirectUris: ['not a uri'] },
      }),
    ).toThrow(/native redirectUri/i)

    expect(() =>
      createWorkOSPlugin({
        ...base,
        native: {
          redirectUris: ['com.example.app://auth/callback'],
          wsTicketTtlMs: 500,
        },
      }),
    ).toThrow(/wsTicketTtlMs/i)
  })

  it('enforces wsOptions.allowQueryToken === false and rejects double attach', async () => {
    const fake = createFakeWorkOS()
    const plugin = createWorkOSPlugin({
      workos: fake.workos,
      clientId: 'client_1',
      redirectUri: VALID_REDIRECT_URI,
      cookiePassword: VALID_PASSWORD,
    })

    expect(plugin.wsOptions.allowQueryToken).toBe(false)
    expect(typeof plugin.wsOptions.handshakeAuthenticator).toBe('function')

    server = new Server({ port: 0, ws: plugin.wsOptions })
    await server.isReady()

    plugin.attach(server)
    expect(() => plugin.attach(server!)).toThrow(/already attached/i)
  })

  it('prevents enrichContext from overwriting protected WorkOS identity fields', async () => {
    const fake = createFakeWorkOS({ nowMs: 1_700_000_000_000 })
    fake.seedUser({ id: 'user_real', email: 'real@acme.example' })
    fake.setMembership({
      userId: 'user_real',
      organizationId: 'org_real',
      role: 'viewer',
      permissions: ['leases:read'],
    })

    const code = fake.issueAuthCode({
      userId: 'user_real',
      organizationId: 'org_real',
    })
    const { sealedSession } = await fake.workos.userManagement.authenticateWithCode({
      clientId: 'client_1',
      code,
      session: { sealSession: true, cookiePassword: VALID_PASSWORD },
    })

    const plugin = createWorkOSPlugin({
      workos: fake.workos,
      clientId: 'client_1',
      redirectUri: VALID_REDIRECT_URI,
      cookiePassword: VALID_PASSWORD,
      now: () => fake.getNow(),
      enrichContext: () => ({
        provider: 'spoofed',
        organizationId: 'org_spoofed',
        roles: ['superadmin'],
        permissions: ['*'],
        user: { _id: 'spoofed', id: 'spoofed' },
        tenantPlan: 'enterprise',
      }),
    })

    server = new Server({ port: 0, ws: plugin.wsOptions })
    await server.isReady()
    plugin.attach(server)

    const node = new ClientNode(server)
    const result = await plugin.wsOptions.handshakeAuthenticator!(node, {
      path: '/typeferry-ws',
      headers: {
        cookie: `wos-session=${encodeURIComponent(sealedSession!)}`,
      },
      query: {},
    })

    expect(result).not.toBe(false)
    if (result === false) throw new Error('expected auth context')

    expect(result.provider).toBe('workos')
    expect(result.organizationId).toBe('org_real')
    expect(result.roles).toEqual(['viewer'])
    expect(result.permissions).toEqual(['leases:read'])
    expect(result.user?._id).toBe('user_real')
    expect(result.tenantPlan).toBe('enterprise')
  })

  it('serializes concurrent HTTP RPC refreshes into a single WorkOS refresh call', async () => {
    const fake = createFakeWorkOS({
      nowMs: 1_700_000_000_000,
      accessTokenTtlMs: 60_000,
    })
    fake.seedUser({ id: 'user_1', email: 'pm@acme.example' })
    fake.setMembership({
      userId: 'user_1',
      organizationId: 'org_acme',
      role: 'property_manager',
      permissions: ['leases:write'],
    })

    const code = fake.issueAuthCode({
      userId: 'user_1',
      organizationId: 'org_acme',
    })
    const { sealedSession } = await fake.workos.userManagement.authenticateWithCode({
      clientId: 'client_1',
      code,
      session: { sealSession: true, cookiePassword: VALID_PASSWORD },
    })

    const plugin = createWorkOSPlugin({
      workos: fake.workos,
      clientId: 'client_1',
      redirectUri: VALID_REDIRECT_URI,
      cookiePassword: VALID_PASSWORD,
      now: () => fake.getNow(),
    })

    server = new Server({ port: 0, ws: plugin.wsOptions })
    await server.isReady()
    plugin.attach(server)

    // Advance past access token expiry so all concurrent HTTP auth calls need refresh.
    fake.advanceTime(61_000)

    const gate = fake.pauseNextRefresh()
    const setCookieHeaders: string[][] = []

    const calls = Array.from({ length: 5 }, () => {
      const headers: string[] = []
      setCookieHeaders.push(headers)

      const node = new ClientNode(
        server!,
        null,
        {
          headers: {
            cookie: `wos-session=${encodeURIComponent(sealedSession!)}`,
          },
          path: '/__h',
          get: name =>
            name.toLowerCase() === 'cookie'
              ? `wos-session=${encodeURIComponent(sealedSession!)}`
              : undefined,
        },
        {
          setHeader: (name, value) => {
            if (name.toLowerCase() === 'set-cookie') headers.push(value)
          },
        },
      )

      return Promise.resolve(server!.auth!.call(node, {}))
    })

    await gate.entered
    gate.resume()

    const results = await Promise.all(calls)

    expect(fake.refreshCallCount).toBe(1)
    for (const res of results) {
      expect(res).toBeTruthy()
      expect((res as { organizationId?: string }).organizationId).toBe('org_acme')
    }
    // Every concurrent caller receives the rotated Set-Cookie header.
    const uniqueCookies = new Set(setCookieHeaders.map(h => h[0]))
    expect(uniqueCookies.size).toBe(1)
    expect([...uniqueCookies][0]).toContain('wos-session=')
  })

  it('never calls session.refresh() during WebSocket handshake even when JWT is expired', async () => {
    const fake = createFakeWorkOS({
      nowMs: 1_700_000_000_000,
      accessTokenTtlMs: 60_000,
    })
    fake.seedUser({ id: 'user_1', email: 'pm@acme.example' })
    const code = fake.issueAuthCode({ userId: 'user_1' })
    const { sealedSession } = await fake.workos.userManagement.authenticateWithCode({
      clientId: 'client_1',
      code,
      session: { sealSession: true, cookiePassword: VALID_PASSWORD },
    })

    const plugin = createWorkOSPlugin({
      workos: fake.workos,
      clientId: 'client_1',
      redirectUri: VALID_REDIRECT_URI,
      cookiePassword: VALID_PASSWORD,
      now: () => fake.getNow(),
    })

    server = new Server({ port: 0, ws: plugin.wsOptions })
    await server.isReady()
    plugin.attach(server)

    fake.advanceTime(61_000)

    const node = new ClientNode(server)
    const wsResult = await plugin.wsOptions.handshakeAuthenticator!(node, {
      path: '/typeferry-ws',
      headers: {
        cookie: `wos-session=${encodeURIComponent(sealedSession!)}`,
      },
      query: {},
    })

    expect(wsResult).toBe(false)
    expect(fake.refreshCallCount).toBe(0)
  })
})
