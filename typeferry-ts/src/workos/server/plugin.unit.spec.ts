import { afterEach, describe, expect, it, vi } from 'vitest'

import { ClientNode } from '../../server/client-node'
import { Server } from '../../server/server'
import { ServerEvents } from '../../utils'
import { createFakeWorkOS } from '../testing'
import { createWorkOSPlugin } from './plugin'
import { InMemoryWorkOSRevocationStore } from './revocation-store'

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
        origin: 'https://app.example.com',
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
            origin: 'https://app.example.com',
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
        origin: 'https://app.example.com',
        cookie: `wos-session=${encodeURIComponent(sealedSession!)}`,
      },
      query: {},
    })

    expect(wsResult).toBe(false)
    expect(fake.refreshCallCount).toBe(0)
  })

  it('rejects dangerous native redirectUri schemes/components and delimiter-unsafe routePrefix', () => {
    const fake = createFakeWorkOS()
    const base = {
      workos: fake.workos,
      clientId: 'client_1',
      redirectUri: VALID_REDIRECT_URI,
      cookiePassword: VALID_PASSWORD,
    }

    const badRedirects = [
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'blob:https://app.example/123',
      'vbscript:msgbox(1)',
      'myapp://user:pass@callback',
      'myapp://callback?token=1',
      'myapp://callback#frag',
    ]

    for (const redirectUri of badRedirects) {
      expect(
        () =>
          createWorkOSPlugin({
            ...base,
            native: { redirectUris: [redirectUri] },
          }),
        redirectUri,
      ).toThrow(/native redirectUri/i)
    }

    for (const routePrefix of [
      '/oauth/workos;Path=/',
      '/oauth/workos\r\nBad',
      '/oauth/workos space',
    ]) {
      expect(
        () => createWorkOSPlugin({ ...base, routePrefix }),
        routePrefix,
      ).toThrow(/routePrefix/i)
    }
  })

  it('removes logged-out nodes from the WorkOS user index on ServerEvents.LOGOUT', async () => {
    const fake = createFakeWorkOS({ nowMs: 1_700_000_000_000 })
    fake.seedUser({ id: 'user_logout_idx', email: 'idx@acme.example' })
    const code = fake.issueAuthCode({ userId: 'user_logout_idx' })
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
      resolveLocalUser: ctx => ({ _id: `local_${ctx.workosUserId}` }),
      now: () => fake.getNow(),
    })

    server = new Server({ port: 0, ws: plugin.wsOptions })
    await server.isReady()
    plugin.attach(server)

    const closeSpy = vi.fn()
    const node = new ClientNode(server, {
      readyState: 1,
      send: vi.fn(),
      close: closeSpy,
    })

    const authResult = await plugin.wsOptions.handshakeAuthenticator!(node, {
      path: '/typeferry-ws',
      headers: {
        origin: 'https://app.example.com',
        cookie: `wos-session=${encodeURIComponent(sealedSession!)}`,
      },
      query: {},
    })
    expect(authResult).not.toBe(false)

    node.authenticated = true
    node.setContext(authResult as Record<string, unknown>)
    server.emit(ServerEvents.AUTHENTICATION, node)

    node.authenticated = false
    server.emit(ServerEvents.LOGOUT, node)

    expect(plugin.evictSession((authResult as { sessionId: string }).sessionId, 'user_logout_idx')).toBe(0)
    expect(plugin.evictUser('user_logout_idx')).toBe(0)
    expect(closeSpy).not.toHaveBeenCalled()
  })

  it('enforces allowedOrigins on cookie WS/HTTP RPC, rejects stale mid-flight refreshes, and revokes/clears on logout even when upstream throws', async () => {
    const fake = createFakeWorkOS({
      nowMs: 1_700_000_000_000,
      accessTokenTtlMs: 60_000,
    })
    fake.seedUser({ id: 'user_wave4', email: 'w4@acme.example' })
    fake.setMembership({
      userId: 'user_wave4',
      organizationId: 'org_w4',
      role: 'admin',
      permissions: ['all:read'],
    })

    const code = fake.issueAuthCode({
      userId: 'user_wave4',
      organizationId: 'org_w4',
    })
    const { sealedSession } = await fake.workos.userManagement.authenticateWithCode({
      clientId: 'client_1',
      code,
      session: { sealSession: true, cookiePassword: VALID_PASSWORD },
    })

    const revokeSessionSpy = vi.fn(async () => {
      throw new Error('upstream revoke timeout')
    })
    const wrappedWorkos = {
      ...fake.workos,
      userManagement: {
        ...fake.workos.userManagement,
        loadSealedSession: (opts: {
          readonly sessionData: string
          readonly cookiePassword: string
        }) => {
          const inner = fake.workos.userManagement.loadSealedSession(opts)
          return {
            ...inner,
            getLogoutUrl: async () => {
              throw new Error('upstream logout url unavailable')
            },
          }
        },
        revokeSession: revokeSessionSpy,
      },
      ...(fake.workos.webhooks === undefined
        ? {}
        : { webhooks: fake.workos.webhooks }),
    }

    const revocationStore = new InMemoryWorkOSRevocationStore({
      now: () => fake.getNow(),
    })

    const plugin = createWorkOSPlugin({
      workos: wrappedWorkos,
      clientId: 'client_1',
      redirectUri: VALID_REDIRECT_URI,
      cookiePassword: VALID_PASSWORD,
      allowedOrigins: ['https://app.example'],
      revocationStore,
      now: () => fake.getNow(),
    })

    server = new Server({ port: 0, ws: plugin.wsOptions })
    await server.isReady()
    plugin.attach(server)

    const node = new ClientNode(server)
    // Cross-origin and missing-origin cookie WS handshakes must be denied.
    expect(
      await plugin.wsOptions.handshakeAuthenticator!(node, {
        path: '/typeferry-ws',
        headers: {
          origin: 'https://evil.example',
          cookie: `wos-session=${encodeURIComponent(sealedSession!)}`,
        },
        query: {},
      }),
    ).toBe(false)
    expect(
      await plugin.wsOptions.handshakeAuthenticator!(node, {
        path: '/typeferry-ws',
        headers: {
          cookie: `wos-session=${encodeURIComponent(sealedSession!)}`,
        },
        query: {},
      }),
    ).toBe(false)

    // Matching origin cookie HTTP RPC with no origin header is rejected.
    const httpDenyNode = new ClientNode(server, null, {
      headers: {
        origin: 'https://evil.example',
        cookie: `wos-session=${encodeURIComponent(sealedSession!)}`,
      },
      path: '/__h',
      get: () => undefined,
    })
    expect(await server.auth!.call(httpDenyNode, {})).toBe(false)

    // Mid-flight org invalidation occurring after refresh starts must reject stale refresh.
    fake.advanceTime(61_000)
    const gate = fake.pauseNextRefresh()
    const refreshReq = plugin.resolveRequestSession(
      {
        headers: {
          cookie: `wos-session=${encodeURIComponent(sealedSession!)}`,
        },
      },
      undefined,
      { allowRefresh: true },
    )
    await gate.entered
    fake.advanceTime(5)
    await revocationStore.markOrgMemberInvalidated(
      'user_wave4',
      'org_w4',
      fake.getNow(),
      60_000,
    )
    gate.resume()
    const refreshOutcome = await refreshReq
    expect(refreshOutcome.authenticated).toBe(false)

    // Fresh WS auth succeeds (next second after invalidation), then POST /logout calls revokeSession and clears cookie/sockets even when getLogoutUrl throws.
    fake.advanceTime(1_000)
    const validWs = new ClientNode(server, {
      readyState: 1,
      send: vi.fn(),
      close: vi.fn(),
    })
    const code2 = fake.issueAuthCode({
      userId: 'user_wave4',
      organizationId: 'org_w4',
    })
    const { sealedSession: sealed2 } =
      await fake.workos.userManagement.authenticateWithCode({
        clientId: 'client_1',
        code: code2,
        session: { sealSession: true, cookiePassword: VALID_PASSWORD },
      })
    const ctx = await plugin.wsOptions.handshakeAuthenticator!(validWs, {
      path: '/typeferry-ws',
      headers: {
        origin: 'https://app.example',
        cookie: `wos-session=${encodeURIComponent(sealed2!)}`,
      },
      query: {},
    })
    expect(ctx).not.toBe(false)
    validWs.authenticated = true
    validWs.setContext(ctx as Record<string, unknown>)
    server.emit(ServerEvents.AUTHENTICATION, validWs)

    const logoutRes = await server.app.request('/oauth/workos/logout', {
      method: 'POST',
      headers: {
        origin: 'https://app.example',
        cookie: `wos-session=${encodeURIComponent(sealed2!)}`,
      },
    })
    expect(logoutRes.status).toBe(200)
    expect(revokeSessionSpy).toHaveBeenCalledTimes(1)
    expect(logoutRes.headers.get('set-cookie')).toContain('Max-Age=0')
    expect(await revocationStore.isSessionRevoked((ctx as { sessionId: string }).sessionId)).toBe(true)
  })
})
