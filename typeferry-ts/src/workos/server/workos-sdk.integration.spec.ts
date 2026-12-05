import { createHash, createHmac, createSign, generateKeyPairSync } from 'node:crypto'
import { createServer, type IncomingMessage, type Server as HttpServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { WorkOS } from '@workos-inc/node'
import WebSocket from 'ws'
import { afterEach, describe, expect, it } from 'vitest'

import { Server } from '../../server/server'
import { MessageType, Presentation } from '../../utils'
import { createWorkOSPlugin } from './index'

const TEST_CLIENT_ID = 'client_real_sdk_01'
const TEST_COOKIE_PASSWORD = 'real-sdk-integration-cookie-password-32!!'
const TEST_WEBHOOK_SECRET = 'whsec_real_sdk_hmac_secret'
const TEST_KID = 'workos-test-rsa-key-1'

function signRs256Jwt(
  claims: Record<string, unknown>,
  privateKeyPem: string,
): string {
  const header = Buffer.from(
    JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: TEST_KID }),
    'utf8',
  ).toString('base64url')
  const payload = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url')
  const signer = createSign('RSA-SHA256')
  signer.update(`${header}.${payload}`)
  signer.end()
  const signature = signer.sign(privateKeyPem).toString('base64url')
  return `${header}.${payload}.${signature}`
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function extractCookiePair(
  headers: readonly string[],
  name: string,
): string | undefined {
  for (const header of headers) {
    const first = header.split(';')[0]?.trim()
    if (first?.startsWith(`${name}=`)) return first
  }
  return undefined
}

function connectCookieWebSocket(
  port: number,
  origin: string,
  cookie: string,
): Promise<{
  readonly ws: WebSocket
  readonly authenticated: boolean
  readonly closed: Promise<void>
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/typeferry-ws`, {
      headers: { Origin: origin, Cookie: cookie },
    })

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
    ws.on('error', err => {
      if (!settled) {
        settled = true
        reject(err)
      }
    })
    ws.on('message', raw => {
      const text = typeof raw === 'string' ? raw : raw.toString('utf8')
      const decoded = Presentation.decode<Record<string, unknown>>(text)
      if (!settled && decoded.t === MessageType.AUTH) {
        settled = true
        resolve({
          ws,
          authenticated: decoded.authenticated === true,
          closed,
        })
      }
    })
  })
}

describe('WorkOS BFF plugin Tier 3 integration (real @workos-inc/node v12 SDK + local RS256 JWKS server)', () => {
  let mockWorkosHttp: HttpServer | undefined
  let server: Server | undefined
  const openSockets: WebSocket[] = []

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
    if (mockWorkosHttp) {
      await new Promise<void>(resolve => mockWorkosHttp!.close(() => resolve()))
      mockWorkosHttp = undefined
    }
  })

  it('exercises real iron-webcrypto sealing, RS256 JWKS auth, refresh rotation, logout URL, and webhook HMAC verification', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
    })
    const publicJwk = {
      ...publicKey.export({ format: 'jwk' }),
      kid: TEST_KID,
      use: 'sig',
      alg: 'RS256',
    }
    const privateKeyPem = privateKey
      .export({ type: 'pkcs8', format: 'pem' })
      .toString()

    let refreshCounter = 0
    const activeRefreshTokens = new Set<string>()
    const sessionId = 'session_real_sdk_01'

    mockWorkosHttp = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')

      if (req.method === 'GET' && url.pathname === `/sso/jwks/${TEST_CLIENT_ID}`) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ keys: [publicJwk] }))
        return
      }

      if (req.method === 'POST' && url.pathname === '/user_management/authenticate') {
        const raw = await readBody(req)
        const body = JSON.parse(raw) as Record<string, unknown>
        const nowSec = Math.floor(Date.now() / 1000)

        const baseUser = {
          object: 'user',
          id: 'user_real_01',
          email: 'enterprise@acme.example',
          email_verified: true,
          first_name: 'Elena',
          last_name: 'Director',
          profile_picture_url: null,
          last_sign_in_at: new Date().toISOString(),
          locale: 'en-US',
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          external_id: null,
          metadata: {},
        }

        if (
          body.grant_type === 'authorization_code' &&
          (body.code === 'real_auth_code_1' ||
            (body.code === 'real_pkce_code_1' &&
              typeof body.code_verifier === 'string' &&
              body.code_verifier.length >= 43))
        ) {
          const refreshToken = 'rt_real_1'
          activeRefreshTokens.add(refreshToken)
          const accessToken = signRs256Jwt(
            {
              sub: baseUser.id,
              sid: sessionId,
              org_id: 'org_real_a',
              role: 'admin',
              roles: ['admin'],
              permissions: ['leases:write', 'ledger:read'],
              iss: `http://127.0.0.1:${(mockWorkosHttp!.address() as AddressInfo).port}`,
              iat: nowSec,
              exp: nowSec + 300,
              auth_time: nowSec,
            },
            privateKeyPem,
          )

          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              user: baseUser,
              organization_id: 'org_real_a',
              access_token: accessToken,
              refresh_token: refreshToken,
              authentication_method: 'SSO',
            }),
          )
          return
        }

        if (body.grant_type === 'refresh_token') {
          const providedRt = String(body.refresh_token ?? '')
          if (!activeRefreshTokens.has(providedRt)) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'invalid_grant' }))
            return
          }

          activeRefreshTokens.delete(providedRt)
          refreshCounter += 1
          const nextRt = `rt_real_${refreshCounter + 1}`
          activeRefreshTokens.add(nextRt)
          const orgId =
            typeof body.organization_id === 'string'
              ? body.organization_id
              : 'org_real_a'
          const role = orgId === 'org_real_b' ? 'viewer' : 'admin'
          const permissions =
            orgId === 'org_real_b' ? ['leases:read'] : ['leases:write', 'ledger:read']

          const accessToken = signRs256Jwt(
            {
              sub: baseUser.id,
              sid: sessionId,
              org_id: orgId,
              role,
              roles: [role],
              permissions,
              iss: `http://127.0.0.1:${(mockWorkosHttp!.address() as AddressInfo).port}`,
              iat: nowSec,
              exp: nowSec + 300,
              auth_time: nowSec,
            },
            privateKeyPem,
          )

          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              user: baseUser,
              organization_id: orgId,
              access_token: accessToken,
              refresh_token: nextRt,
              authentication_method: 'SSO',
            }),
          )
          return
        }

        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'unsupported_grant' }))
        return
      }

      res.writeHead(404)
      res.end('not found')
    })

    await new Promise<void>(resolve =>
      mockWorkosHttp!.listen(0, '127.0.0.1', () => resolve()),
    )
    const mockPort = (mockWorkosHttp.address() as AddressInfo).port

    const realWorkos = new WorkOS('sk_test_default', {
      apiHostname: '127.0.0.1',
      port: mockPort,
      https: false,
      clientId: TEST_CLIENT_ID,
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
      workos: realWorkos,
      clientId: TEST_CLIENT_ID,
      redirectUri: `${origin}/oauth/workos/callback`,
      cookiePassword: TEST_COOKIE_PASSWORD,
      allowedOrigins: [origin],
      cookie: { secure: false },
      orgChannelAuthorization: true,
      webhooks: { secret: TEST_WEBHOOK_SECRET },
    })
    pluginRef.current = plugin
    plugin.attach(server)

    // 1. Real login + callback with real iron-webcrypto cookie sealing.
    const loginRes = await fetch(`${origin}/oauth/workos/login?returnTo=/leases`, {
      redirect: 'manual',
    })
    expect(loginRes.status).toBe(302)
    const state = new URL(loginRes.headers.get('location')!).searchParams.get('state')!
    const stateCookie = extractCookiePair(
      loginRes.headers.getSetCookie(),
      'wos-auth-state',
    )!

    const callbackRes = await fetch(
      `${origin}/oauth/workos/callback?code=real_auth_code_1&state=${encodeURIComponent(state)}`,
      { redirect: 'manual', headers: { Cookie: stateCookie } },
    )
    expect(callbackRes.status).toBe(302)
    expect(callbackRes.headers.get('location')).toBe('/leases')

    const sealedCookie = extractCookiePair(
      callbackRes.headers.getSetCookie(),
      'wos-session',
    )!
    expect(sealedCookie).toBeTruthy()

    // 2. Real RS256 JWKS verification on /session and WebSocket upgrade.
    const sessionRes = await fetch(`${origin}/oauth/workos/session`, {
      headers: { Cookie: sealedCookie },
    })
    expect(sessionRes.status).toBe(200)
    const sessionBody = (await sessionRes.json()) as {
      readonly authenticated: boolean
      readonly session: {
        readonly organizationId: string
        readonly role: string
        readonly permissions: string[]
      }
    }
    expect(sessionBody.authenticated).toBe(true)
    expect(sessionBody.session.organizationId).toBe('org_real_a')
    expect(sessionBody.session.role).toBe('admin')
    expect(sessionBody.session.permissions).toEqual(['leases:write', 'ledger:read'])

    const ws = await connectCookieWebSocket(server.port, origin, sealedCookie)
    openSockets.push(ws.ws)
    expect(ws.authenticated).toBe(true)

    // 3. Real session.refresh({ organizationId: 'org_real_b' }) with single-use rotation.
    const switchRes = await fetch(`${origin}/oauth/workos/switch-organization`, {
      method: 'POST',
      headers: {
        Origin: origin,
        'Content-Type': 'application/json',
        Cookie: sealedCookie,
      },
      body: JSON.stringify({ organizationId: 'org_real_b' }),
    })
    expect(switchRes.status).toBe(200)
    const switchBody = (await switchRes.json()) as {
      readonly session: { readonly organizationId: string; readonly role: string }
    }
    expect(switchBody.session.organizationId).toBe('org_real_b')
    expect(switchBody.session.role).toBe('viewer')
    const rotatedCookie = extractCookiePair(
      switchRes.headers.getSetCookie(),
      'wos-session',
    )!
    expect(rotatedCookie).not.toBe(sealedCookie)

    // 4. Real webhooks.constructEvent HMAC-SHA256 verification and live socket eviction.
    const webhookBody = JSON.stringify({
      id: 'evt_real_sdk_1',
      event: 'session.revoked',
      created_at: new Date().toISOString(),
      data: {
        object: 'session',
        id: sessionId,
        user_id: 'user_real_01',
        organization_id: 'org_real_a',
        status: 'revoked',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      },
    })
    const ts = String(Date.now())
    const sig = createHmac('sha256', TEST_WEBHOOK_SECRET)
      .update(`${ts}.${webhookBody}`)
      .digest('hex')

    const webhookRes = await fetch(`${origin}/oauth/workos/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'WorkOS-Signature': `t=${ts}, v1=${sig}`,
      },
      body: webhookBody,
    })
    expect(webhookRes.status).toBe(200)
    await ws.closed

    // Reconnecting after real webhook revocation MUST fail even with unexpired RS256 JWT.
    const blockedWs = await connectCookieWebSocket(
      server.port,
      origin,
      rotatedCookie,
    )
    openSockets.push(blockedWs.ws)
    expect(blockedWs.authenticated).toBe(false)

    // 5. Real CookieSession.getLogoutUrl works even on a revoked/expired session cookie.
    const logoutRes = await fetch(`${origin}/oauth/workos/logout`, {
      method: 'POST',
      headers: { Origin: origin, Cookie: rotatedCookie },
    })
    expect(logoutRes.status).toBe(200)
    const logoutBody = (await logoutRes.json()) as {
      readonly logoutUrl: string | null
    }
    expect(logoutBody.logoutUrl).toContain(`session_id=${sessionId}`)
  })

  it('exercises real @workos-inc/node v12 PKCE URL generation, codeVerifier exchange, resolveLocalUser, and ws-ticket handshake', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
    })
    const publicJwk = {
      ...publicKey.export({ format: 'jwk' }),
      kid: TEST_KID,
      use: 'sig',
      alg: 'RS256',
    }
    const privateKeyPem = privateKey
      .export({ type: 'pkcs8', format: 'pem' })
      .toString()

    let observedCodeVerifier: unknown
    mockWorkosHttp = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')

      if (req.method === 'GET' && url.pathname === `/sso/jwks/${TEST_CLIENT_ID}`) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ keys: [publicJwk] }))
        return
      }

      if (req.method === 'POST' && url.pathname === '/user_management/authenticate') {
        const body = JSON.parse(await readBody(req)) as Record<string, unknown>
        observedCodeVerifier = body.code_verifier
        const nowSec = Math.floor(Date.now() / 1000)
        const accessToken = signRs256Jwt(
          {
            sub: 'user_real_pkce_01',
            sid: 'session_real_pkce_01',
            iss: `http://127.0.0.1:${(mockWorkosHttp!.address() as AddressInfo).port}`,
            iat: nowSec,
            exp: nowSec + 300,
          },
          privateKeyPem,
        )

        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            user: {
              object: 'user',
              id: 'user_real_pkce_01',
              email: 'ios@acme.example',
              email_verified: true,
              first_name: null,
              last_name: null,
              profile_picture_url: null,
              last_sign_in_at: null,
              locale: null,
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
              external_id: null,
              metadata: {},
            },
            access_token: accessToken,
            refresh_token: 'rt_real_pkce_1',
            authentication_method: 'SSO',
          }),
        )
        return
      }

      res.writeHead(404)
      res.end('not found')
    })

    await new Promise<void>(resolve =>
      mockWorkosHttp!.listen(0, '127.0.0.1', () => resolve()),
    )
    const mockPort = (mockWorkosHttp.address() as AddressInfo).port

    const workosSdk = new WorkOS('sk_test_real_sdk_pkce', {
      apiHostname: '127.0.0.1',
      port: mockPort,
      https: false,
      clientId: TEST_CLIENT_ID,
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
      workos: workosSdk,
      clientId: TEST_CLIENT_ID,
      redirectUri: `${origin}/oauth/workos/callback`,
      cookiePassword: TEST_COOKIE_PASSWORD,
      allowedOrigins: [origin],
      cookie: { secure: false },
      native: { redirectUris: ['com.example.app://auth/callback'] },
      resolveLocalUser: ctx => ({ _id: `app_${ctx.workosUserId}` }),
    })
    pluginRef.current = plugin
    plugin.attach(server)

    const verifier = 'real-sdk-pkce-verifier-with-43-plus-characters'
    const challenge = createHash('sha256')
      .update(verifier, 'utf8')
      .digest('base64url')

    const loginRes = await fetch(
      `${origin}/oauth/workos/native/login?redirectUri=${encodeURIComponent('com.example.app://auth/callback')}&codeChallenge=${challenge}&codeChallengeMethod=S256&state=sdk_st_1`,
      { redirect: 'manual' },
    )
    expect(loginRes.status).toBe(302)
    const authUrl = new URL(loginRes.headers.get('location')!)
    expect(authUrl.searchParams.get('code_challenge')).toBe(challenge)
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256')

    const exchangeRes = await fetch(`${origin}/oauth/workos/native/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: 'real_pkce_code_1',
        codeVerifier: verifier,
        redirectUri: 'com.example.app://auth/callback',
      }),
    })
    expect(exchangeRes.status).toBe(200)
    expect(observedCodeVerifier).toBe(verifier)
    const exchangeJson = (await exchangeRes.json()) as {
      readonly session: { readonly localUserId?: string }
    }
    expect(exchangeJson.session.localUserId).toBe('app_user_real_pkce_01')

    const sealedCookie = extractCookiePair(
      exchangeRes.headers.getSetCookie(),
      'wos-session',
    )!
    const ticketRes = await fetch(`${origin}/oauth/workos/ws-ticket`, {
      method: 'POST',
      headers: { Cookie: sealedCookie },
    })
    expect(ticketRes.status).toBe(200)
    const { ticket } = (await ticketRes.json()) as { readonly ticket: string }

    const ws = await new Promise<{ readonly authenticated: boolean; readonly ws: WebSocket }>(
      (resolve, reject) => {
        const sock = new WebSocket(
          `ws://127.0.0.1:${server!.port}/typeferry-ws?ticket=${encodeURIComponent(ticket)}`,
          { headers: { Origin: origin } },
        )
        sock.on('error', reject)
        sock.on('message', raw => {
          const decoded = Presentation.decode<Record<string, unknown>>(
            typeof raw === 'string' ? raw : raw.toString('utf8'),
          )
          if (decoded.t === MessageType.AUTH) {
            resolve({ ws: sock, authenticated: decoded.authenticated === true })
          }
        })
      },
    )
    openSockets.push(ws.ws)
    expect(ws.authenticated).toBe(true)
  })
})
