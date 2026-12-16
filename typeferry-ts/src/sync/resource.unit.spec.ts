// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'

import {
  createMemorySyncStorage,
  createSyncedResource,
  SYNC_RECORD_VERSION,
} from './index'

interface TodoItem {
  readonly id: string
  readonly title: string
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((accept, fail) => {
    resolve = accept
    reject = fail
  })
  return { promise, resolve, reject }
}

describe('createSyncedResource', () => {
  it('hydrates cached state immediately and fences stale cache against faster server responses', async () => {
    const baseStorage = createMemorySyncStorage({ broadcastChannelName: null })
    await baseStorage.writeRecord<readonly TodoItem[]>('owner-1', {
      version: SYNC_RECORD_VERSION,
      key: 'todos',
      schemaVersion: 1,
      updatedAt: 1_000,
      payload: [{ id: '1', title: 'Cached item' }],
    })

    const loader = vi.fn(async () => [{ id: '1', title: 'Fresh item' }])
    const resource = createSyncedResource<readonly TodoItem[]>({
      key: 'todos',
      schemaVersion: 1,
      storage: baseStorage,
      ownerKey: 'owner-1',
      loader,
    })

    const hydrated = await resource.hydrate()
    expect(hydrated).toBe(true)
    expect(resource.getSnapshot()).toMatchObject({
      data: [{ id: '1', title: 'Cached item' }],
      loading: false,
      hydrated: true,
      source: 'cache',
    })

    // Ensure still refreshes cached snapshots in the background.
    await resource.ensure()
    expect(loader).toHaveBeenCalledTimes(1)
    expect(resource.getSnapshot()).toMatchObject({
      data: [{ id: '1', title: 'Fresh item' }],
      source: 'server',
    })

    // Now test delayed hydrate losing to an earlier server commit.
    const slowRead =
      deferred<Awaited<ReturnType<typeof baseStorage.readRecord<readonly TodoItem[]>>>>()
    const racingStorage: typeof baseStorage = {
      ...baseStorage,
      readRecord: vi.fn((_owner, _key) => slowRead.promise) as typeof baseStorage.readRecord,
    }
    const racingResource = createSyncedResource<readonly TodoItem[]>({
      key: 'todos',
      schemaVersion: 1,
      storage: racingStorage,
      ownerKey: 'owner-1',
      loader: async () => [{ id: '1', title: 'Winner' }],
    })

    const pendingHydrate = racingResource.hydrate()
    await racingResource.refresh()
    slowRead.resolve({
      version: SYNC_RECORD_VERSION,
      key: 'todos',
      schemaVersion: 1,
      updatedAt: 500,
      payload: [{ id: '1', title: 'Stale cache' }],
    })

    expect(await pendingHydrate).toBe(false)
    expect(racingResource.getSnapshot().data).toEqual([
      { id: '1', title: 'Winner' },
    ])
    expect(racingResource.getSnapshot().source).toBe('server')

    // Fast hydrate resolving while initial server refresh is in flight must not suppress server commit.
    const slowServer = deferred<readonly TodoItem[]>()
    const fastCacheResource = createSyncedResource<readonly TodoItem[]>({
      key: 'items',
      schemaVersion: 1,
      storage: baseStorage,
      ownerKey: 'owner-1',
      loader: () => slowServer.promise,
    })
    await baseStorage.writeRecord<readonly TodoItem[]>('owner-1', {
      version: SYNC_RECORD_VERSION,
      key: 'items',
      schemaVersion: 1,
      updatedAt: 1_000,
      payload: [{ id: '1', title: 'Fast cache' }],
    })
    const concurrentRefresh = fastCacheResource.refresh()
    expect(await fastCacheResource.hydrate()).toBe(true)
    expect(fastCacheResource.getSnapshot().data).toEqual([
      { id: '1', title: 'Fast cache' },
    ])
    slowServer.resolve([{ id: '1', title: 'Authoritative server' }])
    await concurrentRefresh
    expect(fastCacheResource.getSnapshot().data).toEqual([
      { id: '1', title: 'Authoritative server' },
    ])
    expect(fastCacheResource.getSnapshot().source).toBe('server')

    resource.dispose()
    racingResource.dispose()
    fastCacheResource.dispose()
    baseStorage.dispose?.()
  })

  it('stacks concurrent optimistic overlays, rebases across server commits, and rolls back surgically', async () => {
    const resource = createSyncedResource<readonly TodoItem[]>({
      key: 'todos',
      schemaVersion: 1,
      loader: async () => [{ id: 'server-1', title: 'Existing' }],
    })

    await resource.refresh()
    resource.applyOptimistic('m1', current => [
      ...(current ?? []),
      { id: 'temp-1', title: 'First optimistic' },
    ])
    resource.applyOptimistic('m2', current => [
      ...(current ?? []),
      { id: 'temp-2', title: 'Second optimistic' },
    ])

    expect(resource.getSnapshot().pendingMutationIds).toEqual(['m1', 'm2'])
    expect(resource.getSnapshot().data).toEqual([
      { id: 'server-1', title: 'Existing' },
      { id: 'temp-1', title: 'First optimistic' },
      { id: 'temp-2', title: 'Second optimistic' },
    ])

    // Server push updates baseline; both m1 and m2 remain rebased cleanly.
    resource.setBaseData([
      { id: 'server-1', title: 'Existing' },
      { id: 'server-2', title: 'Remote item' },
    ])
    expect(resource.getSnapshot().data).toEqual([
      { id: 'server-1', title: 'Existing' },
      { id: 'server-2', title: 'Remote item' },
      { id: 'temp-1', title: 'First optimistic' },
      { id: 'temp-2', title: 'Second optimistic' },
    ])

    // Roll back m2 while m1 stays intact.
    resource.rollbackOptimistic('m2')
    expect(resource.getSnapshot().pendingMutationIds).toEqual(['m1'])
    expect(resource.getSnapshot().data).toEqual([
      { id: 'server-1', title: 'Existing' },
      { id: 'server-2', title: 'Remote item' },
      { id: 'temp-1', title: 'First optimistic' },
    ])

    // Settle m1 atomically with authoritative server list.
    resource.settleOptimistic('m1', [
      { id: 'server-1', title: 'Existing' },
      { id: 'server-2', title: 'Remote item' },
      { id: 'real-1', title: 'First optimistic' },
    ])
    expect(resource.getSnapshot().pendingMutationIds).toEqual([])
    expect(resource.getSnapshot().data).toEqual([
      { id: 'server-1', title: 'Existing' },
      { id: 'server-2', title: 'Remote item' },
      { id: 'real-1', title: 'First optimistic' },
    ])
    resource.dispose()
  })

  it('evicts schema-mismatched cache entries and honors visibleOnly refreshes', async () => {
    const storage = createMemorySyncStorage({ broadcastChannelName: null })
    await storage.writeRecord('owner-1', {
      version: SYNC_RECORD_VERSION,
      key: 'items',
      schemaVersion: 1,
      updatedAt: 1_000,
      payload: ['old-schema'],
    })

    let visible = false
    const originalDesc = Object.getOwnPropertyDescriptor(
      document,
      'visibilityState',
    )
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => (visible ? 'visible' : 'hidden'),
    })

    const loader = vi.fn(async () => ['fresh'])
    const resource = createSyncedResource<readonly string[]>({
      key: 'items',
      schemaVersion: 2,
      storage,
      ownerKey: 'owner-1',
      visibleOnly: true,
      loader,
    })

    try {
      expect(await resource.hydrate()).toBe(false)
      expect(await storage.readRecord('owner-1', 'items')).toBeNull()

      await resource.refresh()
      expect(loader).not.toHaveBeenCalled()

      visible = true
      document.dispatchEvent(new Event('visibilitychange'))
      await vi.waitFor(() => {
        expect(loader).toHaveBeenCalledTimes(1)
      })
      expect(resource.getSnapshot().data).toEqual(['fresh'])
    } finally {
      resource.dispose()
      storage.dispose?.()
      if (originalDesc) {
        Object.defineProperty(document, 'visibilityState', originalDesc)
      } else {
        Reflect.deleteProperty(document, 'visibilityState')
      }
    }
  })

  it('fences obsolete completions on invalidate, lets queueRefresh publish first, and coalesces re-entrant subscriber refresh', async () => {
    const first = deferred<number>()
    const second = deferred<number>()
    let invalidatedCalls = 0
    const invalidated = createSyncedResource<number>({
      key: 'invalidated',
      schemaVersion: 1,
      loader: () => (++invalidatedCalls === 1 ? first.promise : second.promise),
    })

    const initialRead = invalidated.refresh()
    void invalidated.invalidate()
    void invalidated.invalidate()
    first.resolve(1)
    await Promise.resolve()
    expect(invalidated.getSnapshot().data).toBeNull()
    await vi.waitFor(() => expect(invalidatedCalls).toBe(2))
    second.resolve(2)
    await initialRead
    expect(invalidated.getSnapshot()).toMatchObject({
      data: 2,
      loading: false,
      refreshing: false,
      source: 'server',
    })

    const qFirst = deferred<number>()
    const qSecond = deferred<number>()
    let queuedCalls = 0
    const queued = createSyncedResource<number>({
      key: 'queued',
      schemaVersion: 1,
      loader: () => (++queuedCalls === 1 ? qFirst.promise : qSecond.promise),
    })

    const queuedRead = queued.refresh()
    void queued.queueRefresh()
    qFirst.resolve(1)
    await vi.waitFor(() => expect(queuedCalls).toBe(2))
    expect(queued.getSnapshot()).toMatchObject({
      data: 1,
      loading: false,
      refreshing: true,
    })
    qSecond.resolve(2)
    await queuedRead
    expect(queued.getSnapshot()).toMatchObject({
      data: 2,
      loading: false,
      refreshing: false,
    })

    const reentrantPending = deferred<number>()
    const reentrantLoader = vi.fn(() => reentrantPending.promise)
    const reentrant = createSyncedResource<number>({
      key: 'reentrant',
      schemaVersion: 1,
      loader: reentrantLoader,
    })
    let observedInitialLoading = false
    let observedLoadingState: { loading: boolean; refreshing: boolean } | null = null
    reentrant.subscribe(() => {
      const snap = reentrant.getSnapshot()
      if (!snap.loading || observedInitialLoading) return
      observedInitialLoading = true
      observedLoadingState = { loading: snap.loading, refreshing: snap.refreshing }
      void reentrant.refresh()
    })

    const joinedRead = reentrant.refresh()
    expect(reentrantLoader).toHaveBeenCalledTimes(1)
    expect(observedLoadingState).toEqual({ loading: true, refreshing: false })
    reentrantPending.resolve(9)
    await joinedRead
    expect(reentrant.getSnapshot()).toMatchObject({
      data: 9,
      loading: false,
      refreshing: false,
    })

    invalidated.dispose()
    queued.dispose()
    reentrant.dispose()
  })

  it('tracks explicit and commit-driven activation idempotently and resets on reset or owner change', async () => {
    const onActivate = vi.fn()
    const storage = createMemorySyncStorage({ broadcastChannelName: null })
    const resource = createSyncedResource<{ readonly revision: number; readonly label: string }>({
      key: 'stream-doc',
      schemaVersion: 1,
      storage,
      ownerKey: 'owner-a',
      activate: onActivate,
      loader: async () => ({ revision: 1, label: 'server' }),
    })

    expect(resource.getSnapshot().activated).toBe(false)
    expect(onActivate).not.toHaveBeenCalled()

    // Explicit activate() runs once and flips snapshot.activated.
    resource.activate()
    resource.activate()
    expect(onActivate).toHaveBeenCalledTimes(1)
    expect(resource.getSnapshot().activated).toBe(true)

    // Subsequent refresh() reuses the existing activation.
    await resource.refresh()
    expect(onActivate).toHaveBeenCalledTimes(1)

    // Changing owner resets activation so the next commit/settle re-activates cleanly.
    resource.setOwnerKey('owner-b')
    expect(resource.getSnapshot().activated).toBe(false)

    resource.applyOptimistic('m1', current => ({
      revision: current?.revision ?? 0,
      label: 'optimistic',
    }))
    resource.settleOptimistic(
      'm1',
      { revision: 2, label: 'committed' },
      { activate: true },
    )
    expect(onActivate).toHaveBeenCalledTimes(2)
    expect(resource.getSnapshot()).toMatchObject({
      activated: true,
      data: { revision: 2, label: 'committed' },
      source: 'server',
    })

    // reset() clears activated; setBaseData({ activate: true }) re-activates.
    resource.reset()
    expect(resource.getSnapshot().activated).toBe(false)
    resource.setBaseData({ revision: 3, label: 'direct' }, { activate: true })
    expect(onActivate).toHaveBeenCalledTimes(3)
    expect(resource.getSnapshot().activated).toBe(true)

    // After dispose(), activate() is a no-op.
    resource.dispose()
    resource.reset()
    resource.activate()
    expect(onActivate).toHaveBeenCalledTimes(3)
    storage.dispose?.()
  })
})
