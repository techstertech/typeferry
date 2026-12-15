import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ConnectionLostError } from '../utils/errors'
import {
  createMemorySyncStorage,
  createMutationOutbox,
  createSyncedResource,
  generateIdempotencyKey,
  type MutationDefinition,
  OfflineMutationRefusedError,
  optimisticPatch,
} from './index'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((accept, fail) => {
    resolve = accept
    reject = fail
  })
  return { promise, resolve, reject }
}

describe('createMutationOutbox', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('generates distinct CSPRNG idempotency keys and enforces online-only refusals', async () => {
    const keys = new Set(Array.from({ length: 20 }, () => generateIdempotencyKey()))
    expect(keys.size).toBe(20)

    let online = false
    const execute = vi.fn(async () => 'ok')
    const listResource = createSyncedResource<readonly string[]>({
      key: 'list',
      schemaVersion: 1,
      loader: async () => [],
    })
    listResource.setBaseData(['initial'])

    const outbox = createMutationOutbox({
      isOnline: () => online,
    })

    const startDef: MutationDefinition<{ readonly name: string }, string> = {
      kind: 'host.action',
      offlinePolicy: 'online-only',
      buildOptimistic: input => [
        optimisticPatch(listResource, current => [
          ...(current ?? []),
          input.name,
        ]),
      ],
      execute,
    }

    const refused = outbox.enqueue(startDef, { name: 'should-not-queue' })
    await expect(refused.completion).rejects.toBeInstanceOf(
      OfflineMutationRefusedError,
    )
    expect(listResource.getSnapshot().data).toEqual(['initial'])
    expect(execute).not.toHaveBeenCalled()

    online = true
    const failDef: MutationDefinition<{ readonly name: string }, string> = {
      ...startDef,
      execute: async () => {
        throw new Error('Capacity reached')
      },
    }
    const failing = outbox.enqueue(failDef, { name: 'optimistic-item' })
    // Optimistic state is applied synchronously before server settles.
    expect(listResource.getSnapshot().data).toEqual([
      'initial',
      'optimistic-item',
    ])

    await expect(failing.completion).rejects.toThrow('Capacity reached')
    expect(listResource.getSnapshot().data).toEqual(['initial'])

    outbox.dispose()
    listResource.dispose()
  })

  it('serializes same-lane mutations FIFO while allowing independent lanes concurrently', async () => {
    const outbox = createMutationOutbox({
      isOnline: () => true,
    })

    const started: string[] = []
    const gates = new Map<string, ReturnType<typeof deferred<string>>>()

    const def: MutationDefinition<
      { readonly lane: string; readonly step: string },
      string
    > = {
      kind: 'lane.op',
      offlinePolicy: 'online-only',
      queueKey: input => input.lane,
      execute: input => {
        started.push(input.step)
        const gate = deferred<string>()
        gates.set(input.step, gate)
        return gate.promise
      },
    }

    const hA1 = outbox.enqueue(def, { lane: 'A', step: 'A1' })
    const hA2 = outbox.enqueue(def, { lane: 'A', step: 'A2' })
    const hB1 = outbox.enqueue(def, { lane: 'B', step: 'B1' })

    // B1 starts concurrently with A1, while A2 waits behind A1.
    expect(started).toEqual(['A1', 'B1'])

    gates.get('A1')?.resolve('done-A1')
    await expect(hA1.completion).resolves.toBe('done-A1')
    await vi.waitFor(() => {
      expect(started).toEqual(['A1', 'B1', 'A2'])
    })

    gates.get('B1')?.resolve('done-B1')
    gates.get('A2')?.resolve('done-A2')
    await expect(hB1.completion).resolves.toBe('done-B1')
    await expect(hA2.completion).resolves.toBe('done-A2')
    outbox.dispose()
  })

  it('persists queue-durable mutations across reload, preserves idempotencyKey, and drops unregistered kinds cleanly', async () => {
    const storage = createMemorySyncStorage({ broadcastChannelName: null })
    let online = false

    const makeOrderResource = () =>
      createSyncedResource<readonly string[]>({
        key: 'order',
        schemaVersion: 1,
        storage,
        ownerKey: 'owner-1',
        loader: async () => ['a', 'b'],
      })

    const orderBeforeReload = makeOrderResource()
    orderBeforeReload.setBaseData(['a', 'b'], { source: 'server', persist: true })

    const executedMeta: Array<{ key: string; attempt: number }> = []
    const reorderDef1: MutationDefinition<readonly string[], readonly string[]> =
      {
        kind: 'order.save',
        offlinePolicy: 'queue-durable',
        queueKey: () => 'order',
        buildOptimistic: nextOrder => [
          optimisticPatch(orderBeforeReload, () => nextOrder),
        ],
        execute: async (input, meta) => {
          executedMeta.push({ key: meta.idempotencyKey, attempt: meta.attempt })
          return input
        },
        onCommit: result => {
          orderBeforeReload.setBaseData(result)
        },
      }

    const outbox1 = createMutationOutbox({
      storage,
      ownerKey: 'owner-1',
      isOnline: () => online,
      definitions: [reorderDef1],
    })
    const handle = outbox1.enqueue(reorderDef1, ['b', 'a'])
    expect(orderBeforeReload.getSnapshot().data).toEqual(['b', 'a'])
    expect(executedMeta).toHaveLength(0)

    // Simulate reload: drop in-memory instances cleanly before creating new ones.
    outbox1.dispose()
    orderBeforeReload.dispose()
    await expect(handle.completion).rejects.toThrow(/disposed/i)

    const orderAfterReload = makeOrderResource()
    await orderAfterReload.hydrate()
    const executedAfterReload: Array<{ key: string; attempt: number }> = []
    const committed = deferred<void>()

    const reorderDef2: MutationDefinition<readonly string[], readonly string[]> =
      {
        kind: 'order.save',
        offlinePolicy: 'queue-durable',
        queueKey: () => 'order',
        buildOptimistic: nextOrder => [
          optimisticPatch(orderAfterReload, () => nextOrder),
        ],
        execute: async (input, meta) => {
          executedAfterReload.push({
            key: meta.idempotencyKey,
            attempt: meta.attempt,
          })
          return input
        },
        onCommit: result => {
          orderAfterReload.setBaseData(result)
          committed.resolve()
        },
      }

    const outbox2 = createMutationOutbox({
      storage,
      ownerKey: 'owner-1',
      isOnline: () => online,
      definitions: [reorderDef2],
    })
    await outbox2.hydrate()
    expect(orderAfterReload.getSnapshot().data).toEqual(['b', 'a'])
    expect(outbox2.getSnapshot().pendingCount).toBe(1)

    online = true
    outbox2.setOnline(true)
    await committed.promise

    expect(executedAfterReload).toEqual([
      { key: handle.idempotencyKey, attempt: 1 },
    ])
    expect(orderAfterReload.getSnapshot().pendingMutationIds).toEqual([])
    expect(outbox2.getSnapshot().pendingCount).toBe(0)

    // Dead-letter handling when a persisted kind has no registered definition.
    await storage.writeOutbox('owner-1', [
      {
        id: 'dead-1',
        kind: 'legacy.removed',
        queueKey: 'dead-1',
        idempotencyKey: 'idem-dead',
        input: {},
        createdAt: Date.now(),
        attempts: 0,
        lastError: null,
        status: 'pending',
      },
    ])
    const deadLetters: string[] = []
    const outbox3 = createMutationOutbox({
      storage,
      ownerKey: 'owner-1',
      isOnline: () => true,
      onDeadLetter: entry => deadLetters.push(entry.kind),
    })
    await outbox3.hydrate()
    expect(deadLetters).toEqual(['legacy.removed'])
    expect(await storage.readOutbox('owner-1')).toEqual([])

    outbox2.dispose()
    outbox3.dispose()
    orderAfterReload.dispose()
    storage.dispose?.()
  })

  it('retries transient transport errors with backoff and exposes retry/discard for failed durable mutations', async () => {
    const outbox = createMutationOutbox({
      isOnline: () => true,
      random: () => 0,
    })
    const resource = createSyncedResource<string>({
      key: 'pref',
      schemaVersion: 1,
      loader: async () => 'default',
    })
    resource.setBaseData('default')

    let attempts = 0
    const transientThenOk: MutationDefinition<string, string> = {
      kind: 'pref.set',
      offlinePolicy: 'retry-in-memory',
      maxAttempts: 3,
      baseRetryDelayMs: 100,
      buildOptimistic: val => [optimisticPatch(resource, () => val)],
      execute: async val => {
        attempts += 1
        if (attempts < 3) throw new ConnectionLostError('Socket dropped')
        return val
      },
      onCommit: result => resource.setBaseData(result),
    }

    const h1 = outbox.enqueue(transientThenOk, 'dark')
    await vi.advanceTimersByTimeAsync(100)
    await vi.advanceTimersByTimeAsync(200)
    await expect(h1.completion).resolves.toBe('dark')
    expect(attempts).toBe(3)
    expect(resource.getSnapshot().data).toBe('dark')

    // Terminal failure marks durable entry failed, rolls back patch, and allows retry().
    let shouldFail = true
    const durableToggle: MutationDefinition<string, string> = {
      kind: 'durable.set',
      offlinePolicy: 'queue-durable',
      buildOptimistic: val => [optimisticPatch(resource, () => val)],
      execute: async val => {
        if (shouldFail) throw new Error('422 Invalid preference')
        return val
      },
      onCommit: result => resource.setBaseData(result),
    }

    const h2 = outbox.enqueue(durableToggle, 'light')
    await expect(h2.completion).rejects.toThrow('422 Invalid preference')
    expect(resource.getSnapshot().data).toBe('dark')
    expect(outbox.getSnapshot().failedCount).toBe(1)

    const failedId = outbox.getSnapshot().entries[0]?.id
    if (!failedId) throw new Error('Expected failed entry id')

    shouldFail = false
    await outbox.retry(failedId)
    expect(resource.getSnapshot().data).toBe('light')
    expect(outbox.getSnapshot().failedCount).toBe(0)

    // Reconnecting online wakes long backoff timers immediately instead of waiting.
    let shouldDrop = true
    const slowBackoffDef: MutationDefinition<string, string> = {
      kind: 'slow.backoff',
      offlinePolicy: 'retry-in-memory',
      baseRetryDelayMs: 10_000,
      maxAttempts: 3,
      buildOptimistic: val => [optimisticPatch(resource, () => val)],
      execute: async val => {
        if (shouldDrop) throw new ConnectionLostError('Temporary drop')
        return val
      },
      onCommit: val => resource.setBaseData(val),
    }
    const h3 = outbox.enqueue(slowBackoffDef, 'reconnected')
    await vi.waitFor(() => {
      expect(outbox.getSnapshot().entries[0]?.status).toBe('waiting-retry')
    })
    outbox.setOnline(false)
    shouldDrop = false
    outbox.setOnline(true)
    await expect(h3.completion).resolves.toBe('reconnected')

    outbox.dispose()
    resource.dispose()
  })

  it('clears in-memory entries on cross-tab owner-purged events and bounds retry-in-memory queues', async () => {
    const channel = 'outbox-cross-tab-test'
    const storageA = createMemorySyncStorage({
      broadcastChannelName: channel,
      senderId: 'tab-a',
    })
    const storageB = createMemorySyncStorage({
      broadcastChannelName: channel,
      senderId: 'tab-b',
    })

    const outboxA = createMutationOutbox({
      storage: storageA,
      ownerKey: 'user-shared',
      isOnline: () => false,
      maxPendingEntries: 1,
    })

    const memDef: MutationDefinition<string, string> = {
      kind: 'mem.op',
      offlinePolicy: 'retry-in-memory',
      execute: async x => x,
    }
    const pendingHandle = outboxA.enqueue(memDef, 'first')
    const overflowHandle = outboxA.enqueue(memDef, 'second')
    await expect(overflowHandle.completion).rejects.toThrow(/outbox limit/i)

    await storageB.purgeOwner('user-shared')
    await expect(pendingHandle.completion).rejects.toThrow(/purged/i)
    expect(outboxA.getSnapshot().pendingCount).toBe(0)

    outboxA.dispose()
    storageA.dispose?.()
    storageB.dispose?.()
  })
})
