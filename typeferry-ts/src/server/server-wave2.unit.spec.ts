import { afterEach, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'

import { EJSON } from '../ejson'
import { Errors, TOKEN_HEADER_KEY } from '../utils'
import { ClientNode, type ClientNodeContext } from './client-node'
import { REDACTED_METHOD_TELEMETRY } from './method'
import {
  Method,
  Namespace,
  NonSensitive,
  Protected,
  Public,
  Sensitive,
  registerNamespace,
} from './decorators'
import { Server, type SlowMethodEvent } from './server'

const LOCAL_HOST = '127.0.0.1'

interface AppContext extends ClientNodeContext {
  user?: {
    _id: string
    isAdmin?: boolean
  }
  tenant?: string
}

@Namespace('wave2')
@Protected()
@Sensitive()
class Wave2Methods {
  @Method('echoSecret')
  async echoSecret(
    client: ClientNode<AppContext>,
    params: { secret: string; when: Date },
  ): Promise<{ secret: string; tenant: string | undefined; when: Date }> {
    return {
      secret: params.secret,
      tenant: client.context?.tenant,
      when: params.when,
    }
  }

  @Method('openCheck')
  @Public()
  @NonSensitive()
  async openCheck(
    _client: ClientNode<AppContext>,
    params: { value: string },
  ): Promise<{ echoed: string }> {
    return { echoed: params.value }
  }
}

describe('Server Wave 2 lifecycle, decorators, middleware, and invocation', () => {
  const servers: Server[] = []
  const sockets: WebSocket[] = []

  afterEach(async () => {
    for (const ws of sockets.splice(0)) {
      ws.close()
    }
    for (const s of servers.splice(0)) {
      await s.close()
    }
    delete (globalThis as { TypeFerry?: Server }).TypeFerry
  })

  it('defers listening with listen: false and gates healthPath until server.start()', async () => {
    const server = new Server({
      host: LOCAL_HOST,
      port: 0,
      listen: false,
      healthPath: '/api/health',
      globalInstance: false,
    })
    servers.push(server)

    expect(server.httpTransport.http?.listening).toBe(false)
    expect(server.acceptConnections).toBe(false)
    expect(server.ready).toBe(false)

    const earlyHealth = await server.app.request('/api/health')
    expect(earlyHealth.status).toBe(503)
    expect(earlyHealth.headers.get('retry-after')).toBe('1')

    await server.start()
    await server.start()

    expect(server.httpTransport.http?.listening).toBe(true)
    expect(server.ready).toBe(true)
    expect(server.acceptConnections).toBe(true)
    expect(server.port).toBeGreaterThan(0)

    const readyRes = await fetch(
      `http://${LOCAL_HOST}:${server.port}/api/health`,
    )
    expect(readyRes.status).toBe(200)
    await expect(readyRes.text()).resolves.toBe('OK')

    server.acceptConnections = false
    const gatedRes = await fetch(
      `http://${LOCAL_HOST}:${server.port}/api/health`,
    )
    expect(gatedRes.status).toBe(503)
    expect(gatedRes.headers.get('retry-after')).toBe('1')
  })

  it('exposes typed httpMiddleware.auth and httpMiddleware.context on Server', async () => {
    const server = new Server({
      host: LOCAL_HOST,
      port: 0,
      listen: false,
      globalInstance: false,
    })
    servers.push(server)

    server.setAuth({
      auth: (ctx) =>
        ctx.token === 'valid-token'
          ? { user: { _id: 'http-user', isAdmin: false } }
          : false,
      logIn: () => true,
    })

    server.app.get('/private-data', server.httpMiddleware.auth, (c) => {
      const ctx = c.get('context' as never) as AppContext
      return c.json({ userId: ctx.user?._id })
    })
    server.app.get('/optional-data', server.httpMiddleware.context, (c) => {
      return c.json({ ctx: c.get('context' as never) })
    })

    await server.start()

    const unauthorized = await fetch(
      `http://${LOCAL_HOST}:${server.port}/private-data`,
    )
    expect(unauthorized.status).toBe(403)

    const authorized = await fetch(
      `http://${LOCAL_HOST}:${server.port}/private-data`,
      { headers: { [TOKEN_HEADER_KEY]: 'Bearer valid-token' } },
    )
    expect(authorized.status).toBe(200)
    await expect(authorized.json()).resolves.toEqual({ userId: 'http-user' })

    const optional = await fetch(
      `http://${LOCAL_HOST}:${server.port}/optional-data`,
    )
    expect(optional.status).toBe(200)
    await expect(optional.json()).resolves.toEqual({ ctx: false })
  })

  it('invokes methods in-process with @Sensitive redaction and slowMethodThresholdMs telemetry', async () => {
    const slowEvents: SlowMethodEvent[] = []
    const server = new Server({
      host: LOCAL_HOST,
      port: 0,
      listen: false,
      slowMethodThresholdMs: 0,
      onSlowMethod: (event) => {
        slowEvents.push(event)
      },
      globalInstance: true,
    })
    servers.push(server)

    registerNamespace(Wave2Methods)

    expect(server.methods.get('wave2.echoSecret')?.isSensitive).toBe(true)
    expect(server.methods.get('wave2.openCheck')?.isSensitive).toBe(false)

    await expect(
      server.invoke('wave2.echoSecret', {
        secret: 'unauth',
        when: new Date(),
      }),
    ).rejects.toThrow(Errors.METHOD_FORBIDDEN)

    const when = new Date('2026-12-10T12:00:00.000Z')
    const rawResult = await server.invoke<
      { secret: string; tenant: string | undefined; when: Date },
      { secret: string; when: Date },
      AppContext
    >(
      'wave2.echoSecret',
      { secret: 'top-secret', when },
      {
        context: { user: { _id: 'u-42', isAdmin: true }, tenant: 'acme' },
      },
    )

    expect(rawResult).toEqual({
      secret: 'top-secret',
      tenant: 'acme',
      when,
    })
    expect(server.getClientsByUserId('u-42').size).toBe(0)

    const serializedResult = await server.invoke<{
      echoed: string
    }>(
      'wave2.openCheck',
      { value: 'hello' },
      { serialize: true },
    )
    expect(serializedResult).toEqual({ echoed: 'hello' })

    const ejsonResult = await server.invoke<{ when: unknown }>(
      'wave2.echoSecret',
      { secret: 'hidden', when },
      {
        authenticated: true,
        context: { user: { _id: 'u-42' } },
        serialize: true,
      },
    )
    expect(ejsonResult.when).toEqual(EJSON.parse(EJSON.stringify(when)))

    server.addMethod('wave2.voidOp', () => undefined)
    await expect(
      server.invoke('wave2.voidOp', undefined, { serialize: true }),
    ).resolves.toBeUndefined()

    expect(slowEvents).toHaveLength(4)
    expect(slowEvents[0]?.params).toBe(REDACTED_METHOD_TELEMETRY)
    expect(slowEvents[0]?.result).toBe(REDACTED_METHOD_TELEMETRY)
    expect(slowEvents[1]?.params).toEqual({ value: 'hello' })
    expect(slowEvents[1]?.result).toEqual({ echoed: 'hello' })

    await expect(server.invoke('wave2.missing')).rejects.toThrow(
      'Method not found: wave2.missing',
    )
  })

  it('bypasses rate limiting via rateLimit.shouldBypass and disconnects matching clients', async () => {
    const server = new Server({
      host: LOCAL_HOST,
      port: 0,
      listen: false,
      rateLimit: {
        max: 1,
        interval: 60_000,
        shouldBypass: (node) => Boolean(node.context?.user?.isAdmin),
      },
      globalInstance: false,
    })
    servers.push(server)

    server.setAuth({
      auth: (ctx) => {
        if (ctx.token === 'admin') {
          return { user: { _id: 'admin-1', isAdmin: true }, sessionId: 's-1' }
        }
        return { user: { _id: 'user-1', isAdmin: false }, sessionId: 's-2' }
      },
      logIn: () => true,
    })
    server.addMethod('ping', () => 'pong')

    await server.start()

    const connectWs = (token: string, uuid: string) =>
      new Promise<WebSocket>((resolve, reject) => {
        const ws = new WebSocket(
          `ws://${LOCAL_HOST}:${server.port}/typeferry-ws?uuid=${uuid}&token=${token}`,
        )
        sockets.push(ws)
        ws.on('message', (raw) => {
          const msg = JSON.parse(raw.toString()) as { t?: string }
          if (msg.t === 'auth') resolve(ws)
        })
        ws.once('error', reject)
      })

    const rpcOverWs = (ws: WebSocket, id: string) =>
      new Promise<{ result?: unknown; error?: string }>((resolve) => {
        const onMsg = (raw: WebSocket.RawData) => {
          const msg = JSON.parse(raw.toString()) as {
            t?: string
            id?: string
            result?: unknown
            error?: string
          }
          if (msg.t === 'rpc:res' && msg.id === id) {
            ws.off('message', onMsg)
            resolve(msg)
          }
        }
        ws.on('message', onMsg)
        ws.send(JSON.stringify({ t: 'rpc', id, method: 'ping', params: null }))
      })

    const adminWs = await connectWs('admin', 'admin-sock')
    const userWs = await connectWs('regular', 'user-sock')

    await expect(rpcOverWs(adminWs, 'a1')).resolves.toMatchObject({
      result: 'pong',
    })
    await expect(rpcOverWs(adminWs, 'a2')).resolves.toMatchObject({
      result: 'pong',
    })

    await expect(rpcOverWs(userWs, 'u1')).resolves.toMatchObject({
      result: 'pong',
    })
    await expect(rpcOverWs(userWs, 'u2')).resolves.toMatchObject({
      error: Errors.RATE_LIMIT_EXCEEDED,
    })

    const closeEventPromise = new Promise<{ code: number; reason: string }>(
      (resolve) => {
        userWs.once('close', (code, reason) =>
          resolve({ code, reason: reason.toString() }),
        )
      },
    )

    const disconnected = server.disconnectClients(
      (node) => node.context?.sessionId === 's-2',
      4001,
      'Session revoked',
    )
    expect(disconnected).toBe(1)
    await expect(closeEventPromise).resolves.toEqual({
      code: 4001,
      reason: 'Session revoked',
    })
    expect(server.allClients.has('admin-sock')).toBe(true)
  })

  it('drains or aborts active work and executes shutdown hooks in order cleanly', async () => {
    const server = new Server({
      host: LOCAL_HOST,
      port: 0,
      listen: false,
      globalInstance: false,
    })
    servers.push(server)
    await server.start()

    const events: string[] = []
    const controller = new AbortController()
    const timedOutWork: string[] = []

    server.workDrain.register({
      id: 'stuck-ai',
      label: 'generation',
      abortController: controller,
    })

    const removeHook = server.registerShutdownHook('removed', () => {
      events.push('removed')
    })
    removeHook()

    server.registerShutdownHook('first-failing', () => {
      events.push('first')
      throw new Error('hook boom')
    })
    server.registerShutdownHook('second-db', async () => {
      events.push('second')
    })

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await server.shutdown({
        drainTimeoutMs: 15,
        onDrainTimeout: (remaining) => {
          timedOutWork.push(...remaining.map((work) => work.id))
        },
      })
    } finally {
      errorSpy.mockRestore()
    }

    expect(server.acceptConnections).toBe(false)
    expect(timedOutWork).toEqual(['stuck-ai'])
    expect(controller.signal.aborted).toBe(true)
    expect(events).toEqual(['first', 'second'])
  })
})
