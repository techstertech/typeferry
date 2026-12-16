import { describe, expect, it, vi } from 'vitest'

// Break circular initialization: Method -> ServerChannel -> methods -> Server -> ServerChannel
vi.mock('./server', () => ({
  Server: vi.fn(),
}))

import { ServerEvents } from '../utils'
import { Method } from './method'
import { ServerChannel } from './server-channel'

function createFakeServer() {
  const channel = new ServerChannel('__root__')
  const events = new Map<string, any>()
  const fakeServer = {
    events,
    on: channel.on.bind(channel),
    off: channel.off.bind(channel),
    onAny: channel.onAny.bind(channel),
    offAny: channel.offAny.bind(channel),
    emit: channel.emit.bind(channel),
    listenerCount: channel.listenerCount.bind(channel),
    hasEventObservers: channel.hasEventObservers.bind(channel),
    allClients: new Map(),
  }

  channel.setServer(fakeServer as any)
  return { channel, fakeServer }
}

function createFakeNode(overrides: Record<string, unknown> = {}) {
  return {
    authenticated: false,
    isServer: false,
    context: {},
    ...overrides,
  } as any
}

describe('Method dispatch, middleware pre-wrapping, cache eviction, and telemetry', () => {
  it('pre-wraps middleware at construction and reflects post-construction mutations', async () => {
    const { fakeServer } = createFakeServer()
    const calls: string[] = []
    const node = createFakeNode()

    const method = new Method(
      fakeServer as any,
      'test.mw',
      async function (params: { step: string[] }) {
        calls.push(this === node ? 'handler:this-ok' : 'handler:this-bad')
        return [...params.step, 'handler']
      },
      {
        middleware: [
          function (this: unknown, params: { step?: string[] }) {
            calls.push(this === node ? 'mw1:this-ok' : 'mw1:this-bad')
            return { step: [...(params.step ?? []), 'mw1'] }
          },
          async function (this: unknown, params: { step: string[] }) {
            calls.push(this === node ? 'mw2:this-ok' : 'mw2:this-bad')
            return { step: [...params.step, 'mw2'] }
          },
        ],
      },
    )

    const first = await method.exec({}, node)
    const second = await method.exec({}, node)

    expect(first).toEqual(['mw1', 'mw2', 'handler'])
    expect(second).toEqual(['mw1', 'mw2', 'handler'])
    expect(calls).toEqual([
      'mw1:this-ok',
      'mw2:this-ok',
      'handler:this-ok',
      'mw1:this-ok',
      'mw2:this-ok',
      'handler:this-ok',
    ])

    // Mutate middleware array after construction and ensure it takes effect.
    method.middleware.push(function (params: { step: string[] }) {
      return { step: [...params.step, 'mw3'] }
    })

    const third = await method.exec({}, node)
    expect(third).toEqual(['mw1', 'mw2', 'mw3', 'handler'])
  })

  it('evicts expired and oldest cache entries in amortized O(1) time on misses', async () => {
    const { fakeServer } = createFakeServer()
    let invocations = 0

    const method = new Method(
      fakeServer as any,
      'test.cache',
      (params: { id: number }) => {
        invocations += 1
        return { id: params.id, seq: invocations }
      },
      { cache: true, maxAge: 60_000 },
    )

    const node = createFakeNode()
    const started = performance.now()

    for (let i = 0; i < 1500; i++) {
      const res = (await method.exec({ id: i }, node)) as { id: number }
      expect(res.id).toBe(i)
    }

    const elapsedMs = performance.now() - started
    expect(invocations).toBe(1500)
    expect(elapsedMs).toBeLessThan(250)

    // Entry 0 was evicted after overflowing DEFAULT_MAX_CACHE_ENTRIES (1000).
    await method.exec({ id: 0 }, node)
    expect(invocations).toBe(1501)

    // Entry 1499 should still hit cache.
    await method.exec({ id: 1499 }, node)
    expect(invocations).toBe(1501)
  })

  it('skips METHOD_EXECUTION emission without observers and emits when observed via on or onAny', async () => {
    const { channel, fakeServer } = createFakeServer()
    const emitSpy = vi.spyOn(channel, 'emit')
    fakeServer.emit = ((...args: Parameters<typeof channel.emit>) =>
      emitSpy.apply(channel, args)) as any

    const method = new Method(
      fakeServer as any,
      'test.telemetry',
      (params: { x: number }) => params.x * 2,
      {},
    )
    const node = createFakeNode()

    expect(channel.hasEventObservers(ServerEvents.METHOD_EXECUTION)).toBe(false)
    await method.exec({ x: 3 }, node)
    expect(emitSpy).not.toHaveBeenCalledWith(
      ServerEvents.METHOD_EXECUTION,
      expect.anything(),
    )

    const directListener = vi.fn()
    fakeServer.on(ServerEvents.METHOD_EXECUTION, directListener)
    expect(channel.hasEventObservers(ServerEvents.METHOD_EXECUTION)).toBe(true)

    await method.exec({ x: 4 }, node)
    expect(directListener).toHaveBeenCalledTimes(1)
    expect(directListener).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'test.telemetry',
        params: { x: 4 },
        result: 8,
      }),
    )

    fakeServer.off(ServerEvents.METHOD_EXECUTION, directListener)
    expect(channel.hasEventObservers(ServerEvents.METHOD_EXECUTION)).toBe(false)

    const anyListener = vi.fn()
    fakeServer.onAny(anyListener)
    expect(channel.hasEventObservers(ServerEvents.METHOD_EXECUTION)).toBe(true)

    await method.exec({ x: 5 }, node)
    expect(anyListener).toHaveBeenCalledWith(
      ServerEvents.METHOD_EXECUTION,
      expect.objectContaining({
        method: 'test.telemetry',
        params: { x: 5 },
        result: 10,
      }),
    )

    fakeServer.offAny(anyListener)
    expect(channel.hasEventObservers(ServerEvents.METHOD_EXECUTION)).toBe(false)
  })

  it('bypasses keys >16 KiB, skips >16 MiB results without evicting, and evicts oldest entries beyond 16 MiB total', async () => {
    const { fakeServer } = createFakeServer()
    let invocations = 0

    const method = new Method(
      fakeServer as any,
      'test.cache-bounds',
      (params: { kind: string; payload?: string; id?: number }) => {
        invocations += 1
        if (params.kind === 'small') {
          return { id: params.id, seq: invocations }
        }
        if (params.kind === 'oversized-result') {
          return 'x'.repeat(17 * 1024 * 1024)
        }
        return `${params.id}:${'y'.repeat(6 * 1024 * 1024)}`
      },
      { cache: true, maxAge: 60_000 },
    )

    const node = createFakeNode()

    // Keys exceeding 16 KiB bypass cache lookup and storage.
    const largeKeyParams = { kind: 'small', payload: 'k'.repeat(17 * 1024) }
    const firstLarge = (await method.exec(largeKeyParams, node)) as { seq: number }
    const secondLarge = (await method.exec(largeKeyParams, node)) as { seq: number }
    expect(firstLarge.seq).toBe(1)
    expect(secondLarge.seq).toBe(2)

    // Populate a valid small entry, then return an oversized >16 MiB result.
    await method.exec({ kind: 'small', id: 1 }, node)
    expect(invocations).toBe(3)
    await method.exec({ kind: 'oversized-result' }, node)
    await method.exec({ kind: 'oversized-result' }, node)
    expect(invocations).toBe(5)

    // Valid small entry must remain cached after the oversized result miss.
    await method.exec({ kind: 'small', id: 1 }, node)
    expect(invocations).toBe(5)

    // Three 6 MiB entries exceed 16 MiB total and must evict the oldest (id=10).
    await method.exec({ kind: 'chunk', id: 10 }, node)
    await method.exec({ kind: 'chunk', id: 11 }, node)
    await method.exec({ kind: 'chunk', id: 12 }, node)
    expect(invocations).toBe(8)

    await method.exec({ kind: 'chunk', id: 12 }, node)
    expect(invocations).toBe(8)

    await method.exec({ kind: 'chunk', id: 10 }, node)
    expect(invocations).toBe(9)
  })
})
