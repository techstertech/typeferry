import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createResp2RedisClient as createClient } from '../../server/transports/redis-transport'
import WebSocket from 'ws'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'

import { EJSON } from '../../ejson'
import type { ClientNode } from '../../server/client-node'
import {
  Method as MethodDecorator,
  Namespace,
  Schema,
  Use,
  registerNamespace,
} from '../../server/decorators'
import { Server } from '../../server/server'
import { Errors, MessageType, Presentation, PublicError } from '../../utils'
import { createFakeWorkOS } from '../testing'
import {
  InMemoryWorkOSRevocationStore,
  RedisWorkOSRevocationStore,
  RedisWorkOSWebSocketTicketStore,
  RequireOrg,
  RequirePermission,
  createOrgChannelAuthorizer,
  createWorkOSPlugin,
  getCurrentWorkOSContext,
  normalizeWorkOSRedisUrl,
  requireEventPermission,
  type WorkOSRevocationEvent,
} from './index'

const COOKIE_PASSWORD = 'integration-test-cookie-password-32-chars!'
const CLIENT_ID = 'client_integration_01'
const WEBHOOK_SECRET = 'whsec_integration_secret_01'

function extractCookiePair(
  setCookieHeaders: readonly string[],
  name: string,
): string | undefined {
  for (const header of setCookieHeaders) {
    const first = header.split(';')[0]?.trim()
    if (first?.startsWith(`${name}=`)) return first
  }
  return undefined
}

function connectCookieWebSocket(
  port: number,
  options: {
    readonly cookie?: string
    readonly origin: string
    readonly query?: string
  },
): Promise<{
  readonly ws: WebSocket
  readonly authenticated: boolean
  readonly messages: Record<string, unknown>[]
  readonly closed: Promise<void>
}> {
  return new Promise((resolve, reject) => {
    const querySuffix = options.query ? `?${options.query}` : ''
    const ws = new WebSocket(`ws://127.0.0.1:${port}/typeferry-ws${querySuffix}`, {
      headers: {
        Origin: options.origin,
        ...(options.cookie ? { Cookie: options.cookie } : {}),
      },
    })

    const messages: Record<string, unknown>[] = []
    let settled = false
    let resolveClosed!: () => void
    const closed = new Promise<void>(res => {
      resolveClosed = res
    })

    ws.on('close', () => {
      resolveClosed()
      if (!settled) {
        settled = true
        reject(new Error('WebSocket closed before auth result'))
      }
    })

    ws.on('error', error => {
      if (!settled) {
        settled = true
        reject(error)
      }
    })

    ws.on('message', raw => {
      const text = typeof raw === 'string' ? raw : raw.toString('utf8')
      const decoded = Presentation.decode<Record<string, unknown>>(text)
      messages.push(decoded)

      if (!settled && decoded.t === MessageType.AUTH) {
        settled = true
        resolve({
          ws,
          authenticated: decoded.authenticated === true,
          messages,
          closed,
        })
      }
    })
  })
}

async function wsRpc<T = unknown>(
  ws: WebSocket,
  method: string,
  params: Record<string, unknown> = {},
): Promise<{ readonly result?: T; readonly error?: string }> {
  const id = `rpc_${Math.random().toString(36).slice(2)}`

  return new Promise((resolve, reject) => {
    const onMessage = (raw: WebSocket.RawData): void => {
      const text = typeof raw === 'string' ? raw : raw.toString('utf8')
      const decoded = Presentation.decode<Record<string, unknown>>(text)
      if (decoded.t === MessageType.RPC_RESPONSE && decoded.id === id) {
        ws.off('message', onMessage)
        resolve({
          ...(decoded.result === undefined ? {} : { result: decoded.result as T }),
          ...(typeof decoded.error === 'string' ? { error: decoded.error } : {}),
        })
      }
    }

    const onClose = (): void => {
      ws.off('message', onMessage)
      reject(new Error('Socket closed during RPC'))
    }

    ws.on('message', onMessage)
    ws.once('close', onClose)
    ws.send(
      Presentation.encode({
        t: MessageType.RPC,
        id,
        method,
        params,
      }),
    )
  })
}

async function httpRpc(
  origin: string,
  cookie: string | undefined,
  method: string,
  params: Record<string, unknown> = {},
): Promise<{
  readonly status: number
  readonly envelope: Record<string, unknown>
  readonly setCookies: string[]
}> {
  const response = await fetch(`${origin}/__h`, {
    method: 'POST',
    headers: {
      Origin: origin,
      'Content-Type': 'text/plain',
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: EJSON.stringify({
      context: {},
      payload: { method, params, uuid: 'http_1' },
    }),
  })
  const text = await response.text()
  return {
    status: response.status,
    envelope: Presentation.decode<Record<string, unknown>>(text),
    setCookies: response.headers.getSetCookie(),
  }
}

async function completeLogin(
  origin: string,
  code: string,
  returnTo = '/properties',
): Promise<{
  readonly sessionCookie: string
  readonly callbackResponse: Response
}> {
  const loginRes = await fetch(
    `${origin}/oauth/workos/login?returnTo=${encodeURIComponent(returnTo)}`,
    { redirect: 'manual' },
  )
  expect(loginRes.status).toBe(302)
  expect(loginRes.headers.get('cache-control')).toBe('no-store')

  const authLocation = new URL(loginRes.headers.get('location')!)
  const state = authLocation.searchParams.get('state')!
  const stateCookie = extractCookiePair(
    loginRes.headers.getSetCookie(),
    'wos-auth-state',
  )!
  expect(stateCookie).toBeTruthy()

  const callbackResponse = await fetch(
    `${origin}/oauth/workos/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`,
    {
      redirect: 'manual',
      headers: { Cookie: stateCookie },
    },
  )

  const sessionCookie = extractCookiePair(
    callbackResponse.headers.getSetCookie(),
    'wos-session',
  )

  return {
    sessionCookie: sessionCookie ?? '',
    callbackResponse,
  }
}

describe('WorkOS BFF plugin Tier 2 integration (real Server + Hono + WS)', () => {
  const openSockets: WebSocket[] = []
  let server: Server | undefined
  let tempStaticDir: string | undefined

  afterEach(async () => {
    for (const ws of openSockets.splice(0)) {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close()
      }
    }
    if (server) {
      await server.close()
      server = undefined
    }
    if (tempStaticDir) {
      await rm(tempStaticDir, { recursive: true, force: true })
      tempStaticDir = undefined
    }
  })

  it('completes login/callback, guards CSRF state & returnTo, and authenticates HTTP + WS without ?token=', async () => {
    const fake = createFakeWorkOS({ nowMs: 1_700_000_000_000 })
    fake.seedUser({ id: 'user_pm', email: 'pm@acme.example', firstName: 'Pat' })
    fake.seedOrganization({ id: 'org_acme', name: 'Acme' })
    fake.setMembership({
      userId: 'user_pm',
      organizationId: 'org_acme',
      role: 'property_manager',
      permissions: ['leases:read', 'leases:write'],
    })

    const pluginRef: { current?: ReturnType<typeof createWorkOSPlugin> } = {}
    server = new Server({
      host: '127.0.0.1',
      port: 0,
      globalInstance: true,
      ws: {
        allowQueryToken: false,
        handshakeAuthenticator: (node, handshake) =>
          pluginRef.current!.wsOptions.handshakeAuthenticator!(node, handshake),
      },
    })
    await server.isReady()

    const origin = `http://127.0.0.1:${server.port}`
    const plugin = createWorkOSPlugin({
      workos: fake.workos,
      clientId: CLIENT_ID,
      redirectUri: `${origin}/oauth/workos/callback`,
      cookiePassword: COOKIE_PASSWORD,
      allowedOrigins: [origin],
      cookie: { secure: false },
      orgChannelAuthorization: true,
      now: () => fake.getNow(),
    })
    pluginRef.current = plugin

    // Attach WorkOS routes BEFORE SPA static catch-all.
    plugin.attach(server)
    tempStaticDir = await mkdtemp(path.join(os.tmpdir(), 'workos-spa-'))
    await writeFile(path.join(tempStaticDir, 'index.html'), '<html>SPA</html>')
    server.static(tempStaticDir, true)

    @Namespace('leases')
    class LeaseApi {
      @MethodDecorator()
      @RequireOrg()
      @Schema(z.object({ propertyId: z.string().min(1) }))
      @RequirePermission('leases:write')
      @Use(function checkPropertyAccess(
        this: ClientNode,
        params: { readonly propertyId: string },
      ) {
        if (params.propertyId !== 'prop_allowed') {
          throw new PublicError(Errors.METHOD_FORBIDDEN)
        }
        return params
      })
      update(_client: ClientNode, params: { readonly propertyId: string }) {
        const ambient = getCurrentWorkOSContext()
        return {
          updated: params.propertyId,
          userId: ambient?.user.id,
          orgId: ambient?.organizationId,
        }
      }
    }
    registerNamespace(LeaseApi)

    // Open redirect on /login falls back to defaultReturnTo '/'.
    const evilLogin = await fetch(
      `${origin}/oauth/workos/login?returnTo=${encodeURIComponent('//evil.example/steal')}`,
      { redirect: 'manual' },
    )
    const evilState = new URL(evilLogin.headers.get('location')!).searchParams.get('state')!
    const evilStateCookie = extractCookiePair(
      evilLogin.headers.getSetCookie(),
      'wos-auth-state',
    )!

    // Tampered state param fails with 400 and issues no session cookie.
    const badCallback = await fetch(
      `${origin}/oauth/workos/callback?code=code_x&state=forged_state`,
      { redirect: 'manual', headers: { Cookie: evilStateCookie } },
    )
    expect(badCallback.status).toBe(400)
    expect(
      extractCookiePair(badCallback.headers.getSetCookie(), 'wos-session'),
    ).toBeUndefined()

    // Valid callback for the open-redirect attempt lands on '/' (not //evil.example).
    const code1 = fake.issueAuthCode({
      userId: 'user_pm',
      organizationId: 'org_acme',
    })
    const safeCallback = await fetch(
      `${origin}/oauth/workos/callback?code=${encodeURIComponent(code1)}&state=${encodeURIComponent(evilState)}`,
      { redirect: 'manual', headers: { Cookie: evilStateCookie } },
    )
    expect(safeCallback.status).toBe(302)
    expect(safeCallback.headers.get('location')).toBe('/')
    expect(safeCallback.headers.get('cache-control')).toBe('no-store')

    const sessionCookie = extractCookiePair(
      safeCallback.headers.getSetCookie(),
      'wos-session',
    )!
    expect(sessionCookie).toBeTruthy()

    // HTTP session endpoint returns browser-safe profile without tokens.
    const sessionRes = await fetch(`${origin}/oauth/workos/session`, {
      headers: { Cookie: sessionCookie },
    })
    expect(sessionRes.status).toBe(200)
    const sessionJson = (await sessionRes.json()) as Record<string, unknown>
    expect(sessionJson.authenticated).toBe(true)
    expect(JSON.stringify(sessionJson)).not.toContain('accessToken')
    expect(JSON.stringify(sessionJson)).not.toContain('refreshToken')

    // HTTP RPC enforces WorkOS RBAC + stacked property scope middleware.
    const allowedHttp = await httpRpc(origin, sessionCookie, 'leases.update', {
      propertyId: 'prop_allowed',
    })
    expect(allowedHttp.envelope.type).toBe('result')
    expect(allowedHttp.envelope.result).toEqual({
      updated: 'prop_allowed',
      userId: 'user_pm',
      orgId: 'org_acme',
    })

    const deniedProperty = await httpRpc(origin, sessionCookie, 'leases.update', {
      propertyId: 'prop_forbidden',
    })
    expect(deniedProperty.envelope.type).toBe('error')
    expect(deniedProperty.envelope.message).toBe(Errors.METHOD_FORBIDDEN)

    // WebSocket query ?token= MUST NOT authenticate; Cookie authenticates.
    const queryTokenWs = await connectCookieWebSocket(server.port, {
      origin,
      query: 'token=any-token-value',
    })
    openSockets.push(queryTokenWs.ws)
    expect(queryTokenWs.authenticated).toBe(false)

    const cookieWs = await connectCookieWebSocket(server.port, {
      origin,
      cookie: sessionCookie,
    })
    openSockets.push(cookieWs.ws)
    expect(cookieWs.authenticated).toBe(true)

    const wsResult = await wsRpc(cookieWs.ws, 'leases.update', {
      propertyId: 'prop_allowed',
    })
    expect(wsResult.result).toEqual({
      updated: 'prop_allowed',
      userId: 'user_pm',
      orgId: 'org_acme',
    })
  })

  it('enforces Origin checks, org switching, channel isolation, revalidateOnDelivery, and webhook revocation blocking reconnect bypass', async () => {
    const fake = createFakeWorkOS({
      nowMs: 1_700_000_000_000,
      accessTokenTtlMs: 300_000,
    })
    fake.seedUser({ id: 'user_1', email: 'pm@acme.example' })
    fake.seedUser({ id: 'user_2', email: 'peer@acme.example' })
    fake.seedOrganization({ id: 'org_a' })
    fake.seedOrganization({ id: 'org_b' })
    fake.setMembership({
      userId: 'user_1',
      organizationId: 'org_a',
      role: 'admin',
      permissions: ['audit:read', 'leases:write'],
    })
    fake.setMembership({
      userId: 'user_1',
      organizationId: 'org_b',
      role: 'viewer',
      permissions: ['leases:read'],
    })
    fake.setMembership({
      userId: 'user_2',
      organizationId: 'org_a',
      role: 'admin',
      permissions: ['audit:read'],
    })

    const processedWebhooks = new Set<string>()
    const revocationEvents: WorkOSRevocationEvent[] = []
    let liveAuditAllowed = true

    const pluginRef: { current?: ReturnType<typeof createWorkOSPlugin> } = {}
    server = new Server({
      host: '127.0.0.1',
      port: 0,
      ws: {
        allowQueryToken: false,
        handshakeAuthenticator: (node, handshake) =>
          pluginRef.current!.wsOptions.handshakeAuthenticator!(node, handshake),
      },
    })
    await server.isReady()

    const origin = `http://127.0.0.1:${server.port}`
    const plugin = createWorkOSPlugin({
      workos: fake.workos,
      clientId: CLIENT_ID,
      redirectUri: `${origin}/oauth/workos/callback`,
      cookiePassword: COOKIE_PASSWORD,
      allowedOrigins: [origin],
      cookie: { secure: false },
      now: () => fake.getNow(),
      webhooks: {
        secret: WEBHOOK_SECRET,
        hasProcessedEvent: id => processedWebhooks.has(id),
        markEventProcessed: id => {
          processedWebhooks.add(id)
        },
        onRevocation: event => {
          revocationEvents.push(event)
        },
      },
    })
    pluginRef.current = plugin
    plugin.attach(server)
    server.setChannelAuthorization(createOrgChannelAuthorizer())
    server.addEvent('audit:created', {
      protected: true,
      revalidateOnDelivery: true,
      shouldSubscribe: requireEventPermission('audit:read', {
        validateLiveAccess: () => liveAuditAllowed,
      }),
    })

    // Sign in user_1 and peer user_2 into org_a.
    const { sessionCookie: user1Cookie } = await completeLogin(
      origin,
      fake.issueAuthCode({ userId: 'user_1', organizationId: 'org_a' }),
    )
    const { sessionCookie: user2Cookie } = await completeLogin(
      origin,
      fake.issueAuthCode({ userId: 'user_2', organizationId: 'org_a' }),
    )

    // State-changing POST endpoints reject missing or disallowed Origin with 403.
    const noOriginRefresh = await fetch(`${origin}/oauth/workos/refresh`, {
      method: 'POST',
      headers: { Cookie: user1Cookie },
    })
    expect(noOriginRefresh.status).toBe(403)

    const evilOriginSwitch = await fetch(
      `${origin}/oauth/workos/switch-organization`,
      {
        method: 'POST',
        headers: {
          Origin: 'https://evil.example',
          'Content-Type': 'application/json',
          Cookie: user1Cookie,
        },
        body: JSON.stringify({ organizationId: 'org_b' }),
      },
    )
    expect(evilOriginSwitch.status).toBe(403)

    // Connect both users over WS and verify cross-tenant channel denial + revalidateOnDelivery.
    const ws1 = await connectCookieWebSocket(server.port, {
      origin,
      cookie: user1Cookie,
    })
    const ws2 = await connectCookieWebSocket(server.port, {
      origin,
      cookie: user2Cookie,
    })
    openSockets.push(ws1.ws, ws2.ws)

    const subOrgA = await wsRpc<Record<string, boolean>>(ws1.ws, 'rpc:on', {
      events: ['audit:created'],
      channel: 'org:org_a',
    })
    const subOrgB = await wsRpc<Record<string, boolean>>(ws1.ws, 'rpc:on', {
      events: ['audit:created'],
      channel: 'org:org_b',
    })
    expect(subOrgA.result).toEqual({ 'audit:created': true })
    expect(subOrgB.result).toEqual({ 'audit:created': false })

    // Live delivery works while permitted, then stops when live predicate turns false.
    server.channel('org:org_a').emit('audit:created', { seq: '1' })
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(
      ws1.messages.some(m => m.t === MessageType.EVENT && m.event === 'audit:created'),
    ).toBe(true)

    liveAuditAllowed = false
    const countBefore = ws1.messages.filter(m => m.t === MessageType.EVENT).length
    server.channel('org:org_a').emit('audit:created', { seq: '2' })
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(ws1.messages.filter(m => m.t === MessageType.EVENT).length).toBe(
      countBefore,
    )
    liveAuditAllowed = true

    // Webhook rejects bad signature with 400 and does NOT require Origin header.
    const badWebhook = await fetch(`${origin}/oauth/workos/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'WorkOS-Signature': 't=1, v1=deadbeef',
      },
      body: JSON.stringify({ id: 'evt_bad', event: 'session.revoked', data: {} }),
    })
    expect(badWebhook.status).toBe(400)

    // Downgrade user_1 role in org_a and fire organization_membership.updated webhook.
    fake.setMembership({
      userId: 'user_1',
      organizationId: 'org_a',
      role: 'viewer',
      permissions: ['leases:read'],
    })
    const roleUpdatedPayload = fake.signWebhookPayload(
      {
        id: 'evt_role_1',
        event: 'organization_membership.updated',
        data: {
          id: 'om_1',
          userId: 'user_1',
          organizationId: 'org_a',
          status: 'active',
        },
      },
      WEBHOOK_SECRET,
    )
    const webhookRes = await fetch(`${origin}/oauth/workos/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'WorkOS-Signature': roleUpdatedPayload.signature,
      },
      body: roleUpdatedPayload.body,
    })
    expect(webhookRes.status).toBe(200)

    // Duplicate delivery is idempotently ignored.
    const dupWebhookRes = await fetch(`${origin}/oauth/workos/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'WorkOS-Signature': roleUpdatedPayload.signature,
      },
      body: roleUpdatedPayload.body,
    })
    expect(dupWebhookRes.status).toBe(200)
    expect(revocationEvents).toHaveLength(1)

    // user_1's socket closed immediately while unaffected peer ws2 stays open!
    await ws1.closed
    expect(ws2.ws.readyState).toBe(WebSocket.OPEN)

    // CRITICAL: Reconnecting with the STILL-UNEXPIRED old user1Cookie MUST fail!
    const staleReconnect = await connectCookieWebSocket(server.port, {
      origin,
      cookie: user1Cookie,
    })
    openSockets.push(staleReconnect.ws)
    expect(staleReconnect.authenticated).toBe(false)

    // Refreshing via HTTP rotates cookie with the NEW downgraded role ('viewer').
    const refreshedRes = await fetch(`${origin}/oauth/workos/refresh`, {
      method: 'POST',
      headers: { Origin: origin, Cookie: user1Cookie },
    })
    expect(refreshedRes.status).toBe(200)
    const refreshedJson = (await refreshedRes.json()) as {
      readonly session: { readonly role: string; readonly sessionId: string }
    }
    expect(refreshedJson.session.role).toBe('viewer')
    const rotatedCookie = extractCookiePair(
      refreshedRes.headers.getSetCookie(),
      'wos-session',
    )!

    // Reconnecting with the freshly rotated cookie succeeds immediately (even within the same second)!
    const freshWs = await connectCookieWebSocket(server.port, {
      origin,
      cookie: rotatedCookie,
    })
    openSockets.push(freshWs.ws)
    expect(freshWs.authenticated).toBe(true)

    // Switching organization to org_b rotates cookie and re-authorizes channels.
    const switchRes = await fetch(`${origin}/oauth/workos/switch-organization`, {
      method: 'POST',
      headers: {
        Origin: origin,
        'Content-Type': 'application/json',
        Cookie: rotatedCookie,
      },
      body: JSON.stringify({ organizationId: 'org_b' }),
    })
    expect(switchRes.status).toBe(200)
    const orgBCookie = extractCookiePair(
      switchRes.headers.getSetCookie(),
      'wos-session',
    )!
    const orgBWs = await connectCookieWebSocket(server.port, {
      origin,
      cookie: orgBCookie,
    })
    openSockets.push(orgBWs.ws)
    expect(orgBWs.authenticated).toBe(true)
    const subB = await wsRpc<Record<string, boolean>>(orgBWs.ws, 'rpc:on', {
      events: ['audit:created'],
      channel: 'org:org_b',
    })
    // org_b channel is authorized, but user_1 lacks 'audit:read' in org_b -> false.
    expect(subB.result).toEqual({ 'audit:created': false })

    // Fire session.revoked webhook -> closes orgBWs and blocks reconnect even with unexpired JWT.
    fake.revokeSession(refreshedJson.session.sessionId)
    const revokedPayload = fake.signWebhookPayload(
      {
        id: 'evt_revoked_1',
        event: 'session.revoked',
        data: {
          id: refreshedJson.session.sessionId,
          userId: 'user_1',
        },
      },
      WEBHOOK_SECRET,
    )
    const revRes = await fetch(`${origin}/oauth/workos/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'WorkOS-Signature': revokedPayload.signature,
      },
      body: revokedPayload.body,
    })
    expect(revRes.status).toBe(200)
    await orgBWs.closed

    const revokedReconnect = await connectCookieWebSocket(server.port, {
      origin,
      cookie: orgBCookie,
    })
    openSockets.push(revokedReconnect.ws)
    expect(revokedReconnect.authenticated).toBe(false)

    // Logout clears cookie symmetrically and returns logoutUrl.
    const logoutRes = await fetch(`${origin}/oauth/workos/logout`, {
      method: 'POST',
      headers: {
        Origin: origin,
        'Content-Type': 'application/json',
        Cookie: user2Cookie,
      },
      body: JSON.stringify({ returnTo: '/goodbye' }),
    })
    expect(logoutRes.status).toBe(200)
    const logoutJson = (await logoutRes.json()) as { readonly logoutUrl: string | null }
    expect(logoutJson.logoutUrl).toContain('return_to=')
    const clearedCookieHeader = logoutRes.headers
      .getSetCookie()
      .find(h => h.startsWith('wos-session='))
    expect(clearedCookieHeader).toContain('Max-Age=0')
    expect(clearedCookieHeader).toContain('SameSite=Lax')
    await ws2.closed
  })

  it('rejects login when onLogin returns false without issuing a session cookie', async () => {
    const fake = createFakeWorkOS()
    fake.seedUser({ id: 'user_blocked', email: 'blocked@acme.example' })

    const pluginRef: { current?: ReturnType<typeof createWorkOSPlugin> } = {}
    server = new Server({
      host: '127.0.0.1',
      port: 0,
      ws: {
        allowQueryToken: false,
        handshakeAuthenticator: (node, handshake) =>
          pluginRef.current!.wsOptions.handshakeAuthenticator!(node, handshake),
      },
    })
    await server.isReady()

    const origin = `http://127.0.0.1:${server.port}`
    const plugin = createWorkOSPlugin({
      workos: fake.workos,
      clientId: CLIENT_ID,
      redirectUri: `${origin}/oauth/workos/callback`,
      cookiePassword: COOKIE_PASSWORD,
      allowedOrigins: [origin],
      cookie: { secure: false },
      onLogin: () => false,
    })
    pluginRef.current = plugin
    plugin.attach(server)

    const { sessionCookie, callbackResponse } = await completeLogin(
      origin,
      fake.issueAuthCode({ userId: 'user_blocked' }),
    )
    expect(callbackResponse.status).toBe(403)
    expect(sessionCookie).toBe('')
  })

  it('resolves local principals, preserves immutable workosUserId, exposes HTTP session helpers, and evicts sockets by workosUserId', async () => {
    const fake = createFakeWorkOS({
      nowMs: 1_700_000_000_000,
      accessTokenTtlMs: 60_000,
    })
    fake.seedUser({ id: 'user_wos_1', email: 'local@acme.example' })
    fake.setMembership({
      userId: 'user_wos_1',
      organizationId: 'org_acme',
      role: 'admin',
      permissions: ['leases:write'],
    })

    let localUserAllowed = true
    const pluginRef: { current?: ReturnType<typeof createWorkOSPlugin> } = {}
    server = new Server({
      host: '127.0.0.1',
      port: 0,
      ws: {
        allowQueryToken: false,
        handshakeAuthenticator: (node, handshake) =>
          pluginRef.current!.wsOptions.handshakeAuthenticator!(node, handshake),
      },
    })
    await server.isReady()

    const origin = `http://127.0.0.1:${server.port}`
    const plugin = createWorkOSPlugin({
      workos: fake.workos,
      clientId: CLIENT_ID,
      redirectUri: `${origin}/oauth/workos/callback`,
      cookiePassword: COOKIE_PASSWORD,
      allowedOrigins: [origin],
      cookie: { secure: false },
      webhooks: { secret: WEBHOOK_SECRET },
      now: () => fake.getNow(),
      resolveLocalUser: () =>
        localUserAllowed
          ? {
              _id: 'local_65f000000000000000000001',
              plan: 'enterprise',
              internalSecretFlag: 'server-only',
            }
          : false,
    })
    pluginRef.current = plugin
    plugin.attach(server)

    @Namespace('localPrincipal')
    class LocalPrincipalMethods {
      @MethodDecorator()
      @RequireOrg()
      @RequirePermission('leases:write')
      whoami(client: ClientNode) {
        const ctx = getCurrentWorkOSContext()
        return {
          clientUserId: client.userId,
          workosUserId: ctx?.workosUserId,
          plan: (client.context?.user as { plan?: string } | undefined)?.plan,
        }
      }
    }
    registerNamespace(LocalPrincipalMethods)

    const { sessionCookie } = await completeLogin(
      origin,
      fake.issueAuthCode({ userId: 'user_wos_1', organizationId: 'org_acme' }),
    )

    // GET /session returns localUserId without leaking arbitrary local user fields.
    const sessionRes = await fetch(`${origin}/oauth/workos/session`, {
      headers: { Cookie: sessionCookie },
    })
    const sessionJson = (await sessionRes.json()) as {
      readonly authenticated: boolean
      readonly session: {
        readonly user: { readonly id: string }
        readonly localUserId?: string
        readonly sessionId: string
        readonly internalSecretFlag?: string
      }
    }
    expect(sessionJson.authenticated).toBe(true)
    expect(sessionJson.session.user.id).toBe('user_wos_1')
    expect(sessionJson.session.localUserId).toBe(
      'local_65f000000000000000000001',
    )
    expect(sessionJson.session.internalSecretFlag).toBeUndefined()

    // RPC uses local userId while RBAC retains workosUserId.
    const rpcRes = await httpRpc(origin, sessionCookie, 'localPrincipal.whoami')
    expect(rpcRes.status).toBe(200)
    expect(rpcRes.envelope.result).toEqual({
      clientUserId: 'local_65f000000000000000000001',
      workosUserId: 'user_wos_1',
      plan: 'enterprise',
    })

    // Public resolveRequestSession helper refreshes expired JWT and writes Set-Cookie.
    fake.advanceTime(61_000)
    const writtenHeaders: Record<string, string> = {}
    const resolved = await plugin.resolveRequestSession(
      { headers: { cookie: sessionCookie } },
      {
        setHeader: (name, value) => {
          writtenHeaders[name] = value
        },
      },
      { allowRefresh: true },
    )
    expect(resolved.authenticated).toBe(true)
    expect(resolved.context?.workosUserId).toBe('user_wos_1')
    expect(resolved.context?.user._id).toBe('local_65f000000000000000000001')
    expect(writtenHeaders['Set-Cookie']).toContain('wos-session=')
    const rotatedCookie = extractCookiePair(
      [writtenHeaders['Set-Cookie']!],
      'wos-session',
    )!

    // WebSocket connects with local userId, and webhook targeting workosUserId evicts it.
    const wsConn = await connectCookieWebSocket(server.port, {
      origin,
      cookie: rotatedCookie,
    })
    openSockets.push(wsConn.ws)
    expect(wsConn.authenticated).toBe(true)
    expect(
      server.getClientsByUserId('local_65f000000000000000000001').size,
    ).toBe(1)

    expect(await plugin.isSessionRevoked(sessionJson.session.sessionId)).toBe(
      false,
    )

    fake.revokeSession(sessionJson.session.sessionId)
    const webhook = fake.signWebhookPayload(
      {
        id: 'evt_local_evict',
        event: 'session.revoked',
        data: { id: sessionJson.session.sessionId, userId: 'user_wos_1' },
      },
      WEBHOOK_SECRET,
    )
    const whRes = await fetch(`${origin}/oauth/workos/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'WorkOS-Signature': webhook.signature,
      },
      body: webhook.body,
    })
    expect(whRes.status).toBe(200)
    await wsConn.closed
    expect(await plugin.isSessionRevoked(sessionJson.session.sessionId)).toBe(
      true,
    )

    // Returning false from resolveLocalUser fails closed.
    localUserAllowed = false
    const { sessionCookie: cookie2 } = await completeLogin(
      origin,
      fake.issueAuthCode({ userId: 'user_wos_1', organizationId: 'org_acme' }),
    )
    const rejectedRpc = await httpRpc(
      origin,
      cookie2,
      'localPrincipal.whoami',
    )
    expect(rejectedRpc.envelope.type).toBe('error')
    expect(rejectedRpc.envelope.message).toBe(Errors.METHOD_FORBIDDEN)
  })

  it('supports native PKCE exchange, originless POST policy, and single-use WebSocket handshake tickets', async () => {
    const fake = createFakeWorkOS({ nowMs: 1_700_000_000_000 })
    fake.seedUser({ id: 'user_ios', email: 'ios@acme.example' })

    const pluginRef: { current?: ReturnType<typeof createWorkOSPlugin> } = {}
    server = new Server({
      host: '127.0.0.1',
      port: 0,
      ws: {
        allowQueryToken: false,
        allowOriginless: true,
        handshakeAuthenticator: (node, handshake) =>
          pluginRef.current!.wsOptions.handshakeAuthenticator!(node, handshake),
      },
    })
    await server.isReady()

    const origin = `http://127.0.0.1:${server.port}`
    const nativeRedirect = 'com.example.app://auth/callback'
    const plugin = createWorkOSPlugin({
      workos: fake.workos,
      clientId: CLIENT_ID,
      redirectUri: `${origin}/oauth/workos/callback`,
      cookiePassword: COOKIE_PASSWORD,
      allowedOrigins: [origin],
      cookie: { secure: false },
      webhooks: { secret: WEBHOOK_SECRET },
      native: {
        redirectUris: [nativeRedirect],
        wsTicketTtlMs: 30_000,
      },
      resolveLocalUser: ctx => ({ _id: `local_${ctx.workosUserId}` }),
      now: () => fake.getNow(),
    })
    pluginRef.current = plugin
    plugin.attach(server)

    const verifier = 'native-pkce-verifier-with-minimum-43-characters-001'
    const challenge = createHash('sha256')
      .update(verifier, 'utf8')
      .digest('base64url')

    // Reject unallowlisted native redirectUri.
    const badLogin = await fetch(
      `${origin}/oauth/workos/native/login?redirectUri=${encodeURIComponent('com.evil.app://cb')}&codeChallenge=${challenge}&codeChallengeMethod=S256&state=st_1`,
      { redirect: 'manual' },
    )
    expect(badLogin.status).toBe(400)

    const goodLogin = await fetch(
      `${origin}/oauth/workos/native/login?redirectUri=${encodeURIComponent(nativeRedirect)}&codeChallenge=${challenge}&codeChallengeMethod=S256&state=st_1`,
      { redirect: 'manual' },
    )
    expect(goodLogin.status).toBe(302)
    const authRedirect = new URL(goodLogin.headers.get('location')!)
    expect(authRedirect.searchParams.get('code_challenge')).toBe(challenge)
    expect(authRedirect.searchParams.get('code_challenge_method')).toBe('S256')

    const code = fake.issueAuthCode({
      userId: 'user_ios',
      codeChallenge: challenge,
    })

    // Originless native POST rejected when Sec-Fetch-Site is cross-site.
    const crossSiteRes = await fetch(`${origin}/oauth/workos/native/exchange`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Sec-Fetch-Site': 'cross-site',
      },
      body: JSON.stringify({
        code,
        codeVerifier: verifier,
        redirectUri: nativeRedirect,
      }),
    })
    expect(crossSiteRes.status).toBe(403)

    // Present untrusted Origin header is still rejected even when native is enabled.
    const evilOriginRes = await fetch(`${origin}/oauth/workos/native/exchange`, {
      method: 'POST',
      headers: {
        Origin: 'https://evil.example',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        code,
        codeVerifier: verifier,
        redirectUri: nativeRedirect,
      }),
    })
    expect(evilOriginRes.status).toBe(403)

    // Originless native exchange succeeds and sets wos-session cookie.
    const exchangeRes = await fetch(`${origin}/oauth/workos/native/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code,
        codeVerifier: verifier,
        redirectUri: nativeRedirect,
      }),
    })
    expect(exchangeRes.status).toBe(200)
    const exchangeJson = (await exchangeRes.json()) as {
      readonly authenticated: boolean
      readonly session: {
        readonly localUserId?: string
        readonly sessionId: string
      }
    }
    expect(exchangeJson.authenticated).toBe(true)
    expect(exchangeJson.session.localUserId).toBe('local_user_ios')
    const nativeCookie = extractCookiePair(
      exchangeRes.headers.getSetCookie(),
      'wos-session',
    )!
    expect(nativeCookie).toBeTruthy()

    // Mint single-use WS ticket over originless native POST.
    const ticketRes = await fetch(`${origin}/oauth/workos/ws-ticket`, {
      method: 'POST',
      headers: { Cookie: nativeCookie },
    })
    expect(ticketRes.status).toBe(200)
    const ticketBody = (await ticketRes.json()) as {
      readonly ticket: string
      readonly expiresAt: number
    }
    expect(ticketBody.ticket).toBeTruthy()

    // Conflicting cookie + ticket on WS upgrade is rejected.
    const conflictWs = await connectCookieWebSocket(server.port, {
      origin,
      cookie: nativeCookie,
      query: `ticket=${encodeURIComponent(ticketBody.ticket)}`,
    })
    openSockets.push(conflictWs.ws)
    expect(conflictWs.authenticated).toBe(false)

    // Ticket-only WS upgrade succeeds once.
    const ticketWs = await connectCookieWebSocket(server.port, {
      origin,
      query: `ticket=${encodeURIComponent(ticketBody.ticket)}`,
    })
    openSockets.push(ticketWs.ws)
    expect(ticketWs.authenticated).toBe(true)

    // Replaying the consumed ticket fails closed.
    const replayWs = await connectCookieWebSocket(server.port, {
      origin,
      query: `ticket=${encodeURIComponent(ticketBody.ticket)}`,
    })
    openSockets.push(replayWs.ws)
    expect(replayWs.authenticated).toBe(false)

    // Session revocation webhook evicts the active ticket-authenticated socket.
    fake.revokeSession(exchangeJson.session.sessionId)
    const webhook = fake.signWebhookPayload(
      {
        id: 'evt_native_revoke',
        event: 'session.revoked',
        data: { id: exchangeJson.session.sessionId, userId: 'user_ios' },
      },
      WEBHOOK_SECRET,
    )
    await fetch(`${origin}/oauth/workos/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'WorkOS-Signature': webhook.signature,
      },
      body: webhook.body,
    })
    await ticketWs.closed
  })

  it.skipIf(!process.env.REDIS_URL)(
    'shares revocation, atomic WS tickets, and cluster socket eviction across servers via Redis',
    async () => {
      const redisUrl = normalizeWorkOSRedisUrl(process.env.REDIS_URL!)
      const pubA = createClient({ url: redisUrl })
      const subA = pubA.duplicate()
      const pubB = createClient({ url: redisUrl })
      const subB = pubB.duplicate()
      await Promise.all([
        pubA.connect(),
        subA.connect(),
        pubB.connect(),
        subB.connect(),
      ])

      const keyPrefix = `typeferry:workos:test:${Date.now()}:`
      const channel = `${keyPrefix}revocation`
      let serverA: Server | undefined
      let serverB: Server | undefined

      try {
        const fake = createFakeWorkOS({ nowMs: 1_700_000_000_000 })
        fake.seedUser({ id: 'user_cluster', email: 'cluster@acme.example' })

        const pluginARef: { current?: ReturnType<typeof createWorkOSPlugin> } = {}
        const pluginBRef: { current?: ReturnType<typeof createWorkOSPlugin> } = {}

        serverA = new Server({
          host: '127.0.0.1',
          port: 0,
          globalInstance: false,
          ws: {
            allowQueryToken: false,
            handshakeAuthenticator: (node, handshake) =>
              pluginARef.current!.wsOptions.handshakeAuthenticator!(node, handshake),
          },
        })
        serverB = new Server({
          host: '127.0.0.1',
          port: 0,
          globalInstance: false,
          ws: {
            allowQueryToken: false,
            handshakeAuthenticator: (node, handshake) =>
              pluginBRef.current!.wsOptions.handshakeAuthenticator!(node, handshake),
          },
        })
        await Promise.all([serverA.isReady(), serverB.isReady()])

        const originA = `http://127.0.0.1:${serverA.port}`
        const originB = `http://127.0.0.1:${serverB.port}`

        const pluginA = createWorkOSPlugin({
          workos: fake.workos,
          clientId: CLIENT_ID,
          redirectUri: `${originA}/oauth/workos/callback`,
          cookiePassword: COOKIE_PASSWORD,
          allowedOrigins: [originA, originB],
          cookie: { secure: false },
          webhooks: { secret: WEBHOOK_SECRET },
          revocationStore: new RedisWorkOSRevocationStore(pubA, { keyPrefix }),
          native: {
            redirectUris: ['com.example.app://auth/callback'],
            wsTicketStore: new RedisWorkOSWebSocketTicketStore(pubA, { keyPrefix }),
          },
          clusterRevocation: {
            pub: pubA,
            sub: subA,
            channel,
            signingSecret: 'redis-cluster-hmac-secret',
          },
          resolveLocalUser: ctx => ({ _id: `local_${ctx.workosUserId}` }),
          now: () => fake.getNow(),
        })
        const pluginB = createWorkOSPlugin({
          workos: fake.workos,
          clientId: CLIENT_ID,
          redirectUri: `${originB}/oauth/workos/callback`,
          cookiePassword: COOKIE_PASSWORD,
          allowedOrigins: [originA, originB],
          cookie: { secure: false },
          webhooks: { secret: WEBHOOK_SECRET },
          revocationStore: new RedisWorkOSRevocationStore(pubB, { keyPrefix }),
          native: {
            redirectUris: ['com.example.app://auth/callback'],
            wsTicketStore: new RedisWorkOSWebSocketTicketStore(pubB, { keyPrefix }),
          },
          clusterRevocation: {
            pub: pubB,
            sub: subB,
            channel,
            signingSecret: 'redis-cluster-hmac-secret',
          },
          resolveLocalUser: ctx => ({ _id: `local_${ctx.workosUserId}` }),
          now: () => fake.getNow(),
        })
        pluginARef.current = pluginA
        pluginBRef.current = pluginB
        pluginA.attach(serverA)
        pluginB.attach(serverB)

        const { sessionCookie } = await completeLogin(
          originA,
          fake.issueAuthCode({ userId: 'user_cluster' }),
        )

        // Ticket issued by Server A authenticates once on Server B.
        const ticketRes = await fetch(`${originA}/oauth/workos/ws-ticket`, {
          method: 'POST',
          headers: { Origin: originA, Cookie: sessionCookie },
        })
        const { ticket } = (await ticketRes.json()) as { readonly ticket: string }

        const wsOnB = await connectCookieWebSocket(serverB.port, {
          origin: originB,
          query: `ticket=${encodeURIComponent(ticket)}`,
        })
        openSockets.push(wsOnB.ws)
        expect(wsOnB.authenticated).toBe(true)

        const sessionRes = await fetch(`${originA}/oauth/workos/session`, {
          headers: { Cookie: sessionCookie },
        })
        const { session } = (await sessionRes.json()) as {
          readonly session: { readonly sessionId: string }
        }

        // Webhook sent to Server A evicts active socket on Server B via Redis pub/sub.
        const webhook = fake.signWebhookPayload(
          {
            id: 'evt_cluster_revoke',
            event: 'session.revoked',
            data: { id: session.sessionId, userId: 'user_cluster' },
          },
          WEBHOOK_SECRET,
        )
        const whRes = await fetch(`${originA}/oauth/workos/webhook`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'WorkOS-Signature': webhook.signature,
          },
          body: webhook.body,
        })
        expect(whRes.status).toBe(200)
        await wsOnB.closed

        // Server B also rejects cookie reconnect via shared RedisWorkOSRevocationStore.
        const blockedOnB = await connectCookieWebSocket(serverB.port, {
          origin: originB,
          cookie: sessionCookie,
        })
        openSockets.push(blockedOnB.ws)
        expect(blockedOnB.authenticated).toBe(false)
      } finally {
        await serverA?.close()
        await serverB?.close()
        await Promise.all([
          pubA.quit(),
          subA.quit(),
          pubB.quit(),
          subB.quit(),
        ])
      }
    },
  )

  it('revokes session and evicts sockets on POST /logout even after the access token JWT expires', async () => {
    const fake = createFakeWorkOS({
      nowMs: 1_700_000_000_000,
      accessTokenTtlMs: 30_000,
    })
    fake.seedUser({ id: 'user_exp_logout', email: 'explogout@acme.example' })

    const revocations: WorkOSRevocationEvent[] = []
    const revocationStore = new InMemoryWorkOSRevocationStore({
      now: () => fake.getNow(),
    })

    const pluginRef: { current?: ReturnType<typeof createWorkOSPlugin> } = {}
    server = new Server({
      host: '127.0.0.1',
      port: 0,
      ws: {
        allowQueryToken: false,
        handshakeAuthenticator: (node, handshake) =>
          pluginRef.current!.wsOptions.handshakeAuthenticator!(node, handshake),
      },
    })
    await server.isReady()

    const origin = `http://127.0.0.1:${server.port}`
    const plugin = createWorkOSPlugin({
      workos: fake.workos,
      clientId: CLIENT_ID,
      redirectUri: `${origin}/oauth/workos/callback`,
      cookiePassword: COOKIE_PASSWORD,
      allowedOrigins: [origin],
      cookie: { secure: false },
      revocationStore,
      webhooks: {
        secret: WEBHOOK_SECRET,
        onRevocation: event => {
          revocations.push(event)
        },
      },
      now: () => fake.getNow(),
    })
    pluginRef.current = plugin
    plugin.attach(server)

    const { sessionCookie } = await completeLogin(
      origin,
      fake.issueAuthCode({ userId: 'user_exp_logout' }),
    )

    const sessionRes = await fetch(`${origin}/oauth/workos/session`, {
      headers: { Cookie: sessionCookie },
    })
    const { session } = (await sessionRes.json()) as {
      readonly session: { readonly sessionId: string }
    }

    const wsConn = await connectCookieWebSocket(server.port, {
      origin,
      cookie: sessionCookie,
    })
    openSockets.push(wsConn.ws)
    expect(wsConn.authenticated).toBe(true)

    // Advance past JWT expiry before calling POST /logout.
    fake.advanceTime(31_000)

    const logoutRes = await fetch(`${origin}/oauth/workos/logout`, {
      method: 'POST',
      headers: { Origin: origin, Cookie: sessionCookie },
    })
    expect(logoutRes.status).toBe(200)
    await wsConn.closed

    expect(await plugin.isSessionRevoked(session.sessionId)).toBe(true)
    expect(revocations).toContainEqual(
      expect.objectContaining({
        type: 'logout',
        sessionId: session.sessionId,
      }),
    )

    const refreshRes = await fetch(`${origin}/oauth/workos/refresh`, {
      method: 'POST',
      headers: { Origin: origin, Cookie: sessionCookie },
    })
    expect(refreshRes.status).toBe(401)
  })

  it('enforces strict Sec-Fetch-Site and Referer CSRF checks on originless native POST routes', async () => {
    const fake = createFakeWorkOS({ nowMs: 1_700_000_000_000 })
    fake.seedUser({ id: 'user_csrf', email: 'csrf@acme.example' })

    const pluginRef: { current?: ReturnType<typeof createWorkOSPlugin> } = {}
    server = new Server({
      host: '127.0.0.1',
      port: 0,
      ws: {
        allowQueryToken: false,
        handshakeAuthenticator: (node, handshake) =>
          pluginRef.current!.wsOptions.handshakeAuthenticator!(node, handshake),
      },
    })
    await server.isReady()

    const origin = `http://127.0.0.1:${server.port}`
    const nativeRedirect = 'com.example.app://auth/callback'
    const plugin = createWorkOSPlugin({
      workos: fake.workos,
      clientId: CLIENT_ID,
      redirectUri: `${origin}/oauth/workos/callback`,
      cookiePassword: COOKIE_PASSWORD,
      allowedOrigins: [origin],
      cookie: { secure: false },
      native: { redirectUris: [nativeRedirect] },
      now: () => fake.getNow(),
    })
    pluginRef.current = plugin
    plugin.attach(server)

    const verifier = 'native-pkce-verifier-with-minimum-43-characters-002'
    const challenge = createHash('sha256')
      .update(verifier, 'utf8')
      .digest('base64url')

    const routes = [
      '/oauth/workos/native/exchange',
      '/oauth/workos/ws-ticket',
      '/oauth/workos/logout',
      '/oauth/workos/refresh',
    ]

    for (const route of routes) {
      for (const secFetchSite of ['same-site', 'none', 'Cross-Site', 'same-origin, cross-site']) {
        const res = await fetch(`${origin}${route}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Sec-Fetch-Site': secFetchSite,
          },
          body: '{}',
        })
        expect(res.status, `${route} Sec-Fetch-Site=${secFetchSite}`).toBe(403)
      }

      const badReferer = await fetch(`${origin}${route}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Referer: 'https://evil.example/attack',
        },
        body: '{}',
      })
      expect(badReferer.status, `${route} evil Referer`).toBe(403)
    }

    const code = fake.issueAuthCode({ userId: 'user_csrf', codeChallenge: challenge })
    const sameOriginExchange = await fetch(`${origin}/oauth/workos/native/exchange`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Sec-Fetch-Site': 'same-origin',
        Referer: `${origin}/app`,
      },
      body: JSON.stringify({
        code,
        codeVerifier: verifier,
        redirectUri: nativeRedirect,
      }),
    })
    expect(sameOriginExchange.status).toBe(200)
    const nativeCookie = extractCookiePair(
      sameOriginExchange.headers.getSetCookie(),
      'wos-session',
    )!

    const headerlessTicket = await fetch(`${origin}/oauth/workos/ws-ticket`, {
      method: 'POST',
      headers: { Cookie: nativeCookie },
    })
    expect(headerlessTicket.status).toBe(200)
  })
})
