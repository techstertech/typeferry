import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import WS from 'ws'

import { Client } from '../../client'
import { Server } from '../../server'
import { ClientEvents, ServerEvents } from '../../utils'
import { startGoConformanceServer } from '../conformance/go-server'
import { startLatencyProxy, type LatencyProxy } from '../network-latency-proxy'

const REPO_ROOT = path.resolve(import.meta.dirname, '../../../../')
const PY_DIR = path.join(REPO_ROOT, 'typeferry-py')
const PY_VENV = path.join(PY_DIR, '.venv/bin/python')
const PY_SERVER_SCRIPT = path.join(PY_DIR, 'scripts/conformance_server.py')
const PYTHON_AVAILABLE =
  fs.existsSync(PY_VENV) && fs.existsSync(PY_SERVER_SCRIPT)

function installWsGlobal(): void {
  ;(globalThis as unknown as { WebSocket: typeof WS }).WebSocket = WS
}

async function startNodeServer(
  configure?: (server: Server) => void,
): Promise<Server> {
  const server = new Server({
    host: '127.0.0.1',
    port: 0,
    rateLimit: false,
    globalInstance: false,
    allowOriginless: true,
    ws: { allowOriginless: true },
  })
  configure?.(server)
  await new Promise<void>((resolve, reject) => {
    server.once(ServerEvents.READY, () => resolve())
    server.once(Server.ERROR_EVENT, reject)
  })
  return server
}

async function connectClient(
  port: number,
  options?: {
    readonly context?: Record<string, unknown> | undefined
  },
): Promise<Client> {
  return await new Promise<Client>((resolve, reject) => {
    const client = new Client({
      host: '127.0.0.1',
      port,
      ...(options?.context === undefined
        ? {}
        : { initialContext: options.context }),
    })
    client.once(ClientEvents.INITIALIZED, () => resolve(client))
    client.once(ClientEvents.ERROR, reject)
  })
}

function readPythonPort(proc: ChildProcess): Promise<number> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('Timed out waiting for Python server port'))
    }, 15_000)
    let output = ''
    proc.stderr?.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8')
      const match = output.match(/TYPEFERRY_PORT=(\d+)/)
      if (match?.[1]) {
        clearTimeout(timer)
        resolve(Number.parseInt(match[1], 10))
      }
    })
    proc.once('error', error => {
      clearTimeout(timer)
      reject(error)
    })
    proc.once('exit', code => {
      clearTimeout(timer)
      reject(new Error(`Python server exited with ${code}`))
    })
  })
}

describe('High-latency end-to-end wire resilience', () => {
  const cleanups: Array<() => Promise<unknown>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const cleanup = cleanups.pop()
      if (cleanup) {
        await cleanup().catch(() => undefined)
      }
    }
  })

  it('isolates overlapping subscription batches under high latency without false timeouts', async () => {
    installWsGlobal()
    const server = await startNodeServer(srv => {
      srv.addEvent('evt:a')
      srv.addEvent('evt:b')
    })
    cleanups.push(() => server.close())

    const proxy = await startLatencyProxy({
      targetPort: server.port,
      delayMs: 200,
    })
    cleanups.push(() => proxy.close())

    const client = await connectClient(proxy.port)
    cleanups.push(() => client.close())

    const subscriptionError = vi.spyOn(client.logger, 'subscription')
    const ch = client.channel('slow-room')
    if (!ch) throw new Error('Expected slow-room channel')

    const receivedA = new Promise<unknown>(resolve => ch.once('evt:a', resolve))
    const receivedB = new Promise<unknown>(resolve => ch.once('evt:b', resolve))

    const p1 = ch.subscribe('evt:a')
    // Start batch #2 after batch #1's 100ms debounce has fired, while its 400ms RTT RPC is still in flight.
    await new Promise<void>(resolve => setTimeout(resolve, 150))
    const p2 = ch.subscribe('evt:b')

    const [res1, res2] = await Promise.all([p1, p2])
    expect(res1).toEqual({ 'evt:a': true })
    expect(res2).toEqual({ 'evt:b': true })

    server.channel('slow-room').emit('evt:a', { step: 1 })
    server.channel('slow-room').emit('evt:b', { step: 2 })

    await expect(receivedA).resolves.toEqual({ step: 1 })
    await expect(receivedB).resolves.toEqual({ step: 2 })
    expect(subscriptionError).not.toHaveBeenCalled()
  })

  it('never falls back to HTTP for rpc:on when the WebSocket is disconnected', async () => {
    installWsGlobal()
    const server = await startNodeServer(srv => {
      srv.addEvent('evt:a')
    })
    cleanups.push(() => server.close())

    const proxy = await startLatencyProxy({ targetPort: server.port })
    cleanups.push(() => proxy.close())

    const client = await connectClient(proxy.port)
    cleanups.push(() => client.close())

    const ch = client.channel('ws-only-room')
    if (!ch) throw new Error('Expected ws-only-room channel')

    const httpSpy = vi.spyOn(client.clientHttp, 'request')

    proxy.setFaults({ pauseNewConnections: true })
    const closedPromise = new Promise<void>(resolve => {
      client.once(ClientEvents.WEBSOCKET_CLOSED, () => resolve())
    })
    proxy.dropConnections()
    await closedPromise

    // Trigger a subscription commit while WebSocket is disconnected.
    const subPromise = ch.subscribe('evt:a')
    await new Promise<void>(resolve => setTimeout(resolve, 250))

    expect(httpSpy).not.toHaveBeenCalled()

    const reinitialized = new Promise<void>(resolve => {
      client.once(ClientEvents.INITIALIZED, () => resolve())
    })
    proxy.setFaults({ pauseNewConnections: false })
    await reinitialized
    await subPromise

    const delivered = new Promise<unknown>(resolve => ch.once('evt:a', resolve))
    server.channel('ws-only-room').emit('evt:a', { recovered: true })
    await expect(delivered).resolves.toEqual({ recovered: true })
    expect(httpSpy).not.toHaveBeenCalled()
  })

  it('aborts stalled HTTP RPC requests cleanly at the configured timeout', async () => {
    installWsGlobal()
    const server = await startNodeServer(srv => {
      srv.addMethod('ping', async () => 'pong')
    })
    cleanups.push(() => server.close())

    const proxy = await startLatencyProxy({
      targetPort: server.port,
      delayMs: 0,
    })
    cleanups.push(() => proxy.close())

    const client = await connectClient(proxy.port)
    cleanups.push(() => client.close())

    proxy.setFaults({ stallUpstream: true })
    try {
      const startedAt = Date.now()
      await expect(
        client.call('ping', undefined, {
          http: true,
          ignoreInit: true,
          timeout: 350,
        }),
      ).rejects.toThrow(/timed out|abort/i)
      expect(Date.now() - startedAt).toBeLessThan(1500)
    } finally {
      proxy.setFaults({ stallUpstream: false })
    }
  })

  it('resubscribes multiple active channels in parallel on high-latency reconnect', async () => {
    installWsGlobal()
    const channelNames = ['ch-0', 'ch-1', 'ch-2', 'ch-3', 'ch-4', 'ch-5']
    const server = await startNodeServer(srv => {
      srv.addEvent('tick')
    })
    cleanups.push(() => server.close())

    const proxy = await startLatencyProxy({
      targetPort: server.port,
      delayMs: 0,
    })
    cleanups.push(() => proxy.close())

    const client = await connectClient(proxy.port)
    cleanups.push(() => client.close())

    await Promise.all(
      channelNames.map(async name => {
        const ch = client.channel(name)
        if (!ch) throw new Error(`Missing channel ${name}`)
        await ch.subscribe('tick')
      }),
    )

    // Introduce 500ms round-trip latency and drop the socket.
    proxy.setFaults({ delayMs: 250 })

    let initializingAt = 0
    client.once(ClientEvents.INITIALIZING, () => {
      initializingAt = Date.now()
    })
    const reinitialized = new Promise<number>(resolve => {
      client.once(ClientEvents.INITIALIZED, () => {
        resolve(Date.now() - initializingAt)
      })
    })

    proxy.dropConnections()
    const elapsedMs = await reinitialized

    // Parallel resubscription: ~100ms debounce + ~500ms RTT (~600ms).
    // Sequential resubscription would exceed 6 * (100 + 500) = 3,600ms.
    expect(initializingAt).toBeGreaterThan(0)
    expect(elapsedMs).toBeLessThan(2000)

    const deliveries = channelNames.map(name => {
      const ch = client.channel(name)!
      return new Promise<unknown>(resolve => ch.once('tick', resolve))
    })
    for (const name of channelNames) {
      server.channel(name).emit('tick', { channel: name })
    }
    const received = await Promise.all(deliveries)
    expect(received).toEqual(channelNames.map(channel => ({ channel })))
  })

  it(
    'maintains RPC, subscriptions, and high-latency reconnect recovery against Go server',
    async () => {
      installWsGlobal()
      const goServer = await startGoConformanceServer()
      cleanups.push(() => goServer.close())

      const proxy = await startLatencyProxy({
        targetPort: goServer.port,
        delayMs: 150,
        jitterMs: 30,
      })
      cleanups.push(() => proxy.close())

      const client = await connectClient(proxy.port, {
        context: { token: 'good-token' },
      })
      cleanups.push(() => client.close())

      expect(await client.call('add', { a: 7, b: 8 })).toBe(15)

      const ch = client.channel('go-latency-room')
      if (!ch) throw new Error('Expected go-latency-room channel')

      const beforeDrop = new Promise<unknown>(resolve =>
        ch.once('ping.tick', resolve),
      )
      await ch.subscribe('ping.tick')
      await client.call('emit_ping', {
        channel: 'go-latency-room',
        params: { seq: 1 },
      })
      await expect(beforeDrop).resolves.toEqual({ seq: 1 })

      const reinitialized = new Promise<void>(resolve => {
        client.once(ClientEvents.INITIALIZED, () => resolve())
      })
      proxy.dropConnections()
      await reinitialized

      const afterDrop = new Promise<unknown>(resolve =>
        ch.once('ping.tick', resolve),
      )
      await client.call('emit_ping', {
        channel: 'go-latency-room',
        params: { seq: 2 },
      })
      await expect(afterDrop).resolves.toEqual({ seq: 2 })
    },
    90_000,
  )

  it.skipIf(!PYTHON_AVAILABLE)(
    'maintains RPC, EJSON, and high-latency reconnect recovery against Python server',
    async () => {
      installWsGlobal()
      const proc = spawn(PY_VENV, [PY_SERVER_SCRIPT], {
        cwd: PY_DIR,
        env: { ...process.env, PYTHONUNBUFFERED: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      cleanups.push(async () => {
        if (!proc.killed) proc.kill('SIGTERM')
        await new Promise<void>(resolve => setTimeout(resolve, 150))
      })

      const pyPort = await readPythonPort(proc)
      const proxy = await startLatencyProxy({
        targetPort: pyPort,
        delayMs: 150,
        jitterMs: 30,
      })
      cleanups.push(() => proxy.close())

      const client = await connectClient(proxy.port)
      cleanups.push(() => client.close())

      expect(await client.call('add', { a: 9, b: 11 })).toBe(20)
      const echoedDate = new Date('2026-01-15T12:00:00.000Z')
      const echoed = (await client.call('echo', { when: echoedDate })) as {
        when: Date
      }
      expect(echoed.when).toBeInstanceOf(Date)
      expect(echoed.when.getTime()).toBe(echoedDate.getTime())

      const ch = client.channel('py-latency-room')
      if (!ch) throw new Error('Expected py-latency-room channel')
      await ch.subscribe('ping.tick')

      const reinitialized = new Promise<void>(resolve => {
        client.once(ClientEvents.INITIALIZED, () => resolve())
      })
      proxy.dropConnections()
      await reinitialized

      expect(await client.call('add', { a: 1, b: 2 })).toBe(3)
    },
    30_000,
  )
})
