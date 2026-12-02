import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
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
  RequireOrg,
  RequirePermission,
  createOrgChannelAuthorizer,
  createWorkOSPlugin,
  getCurrentWorkOSContext,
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
})
