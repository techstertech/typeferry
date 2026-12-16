// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react'
import { StrictMode } from 'react'
import { describe, expect, it, vi } from 'vitest'

import {
  createMemorySyncStorage,
  createMutationOutbox,
  createSyncedResource,
  optimisticPatch,
  SYNC_RECORD_VERSION,
} from '../../sync'
import { useOptimisticMutation } from './use-optimistic-mutation'
import { useSyncOutbox } from './use-sync-outbox'
import { useSyncedResource } from './use-synced-resource'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((accept, fail) => {
    resolve = accept
    reject = fail
  })
  return { promise, resolve, reject }
}

describe('typeferry sync React hooks', () => {
  it('hydrates cache, refreshes in background, and drives optimistic mutations under StrictMode', async () => {
    const storage = createMemorySyncStorage({ broadcastChannelName: null })
    await storage.writeRecord('owner-1', {
      version: SYNC_RECORD_VERSION,
      key: 'items',
      schemaVersion: 1,
      updatedAt: 1_000,
      payload: ['cached'],
    })

    const refreshGate = deferred<readonly string[]>()
    const resource = createSyncedResource<readonly string[]>({
      key: 'items',
      schemaVersion: 1,
      storage,
      ownerKey: 'owner-1',
      loader: () => refreshGate.promise,
    })
    const outbox = createMutationOutbox({
      storage,
      ownerKey: 'owner-1',
      isOnline: () => true,
    })

    const mutationGate = deferred<readonly string[]>()
    const addItemDef = {
      kind: 'items.add',
      offlinePolicy: 'online-only' as const,
      buildOptimistic: (item: string) => [
        optimisticPatch(resource, current => [...(current ?? []), item]),
      ],
      execute: vi.fn(() => mutationGate.promise),
      onCommit: (next: readonly string[]) => resource.setBaseData(next),
    }

    const { result, unmount } = renderHook(
      () => ({
        list: useSyncedResource(resource),
        outbox: useSyncOutbox(outbox),
        addItem: useOptimisticMutation(outbox, addItemDef),
      }),
      { wrapper: StrictMode },
    )

    await waitFor(() => {
      expect(result.current.list.source).toBe('cache')
    })
    expect(result.current.list.data).toEqual(['cached'])
    expect(result.current.list.loading).toBe(false)

    refreshGate.resolve(['cached', 'server'])
    await waitFor(() => {
      expect(result.current.list.source).toBe('server')
    })

    let pendingPromise!: Promise<readonly string[]>
    act(() => {
      pendingPromise = result.current.addItem.mutate('optimistic')
    })

    expect(result.current.list.data).toEqual([
      'cached',
      'server',
      'optimistic',
    ])
    expect(result.current.addItem.pending).toBe(true)
    expect(result.current.outbox.pendingCount).toBe(1)

    mutationGate.reject(new Error('Validation rejected'))
    await act(async () => {
      await expect(pendingPromise).rejects.toThrow('Validation rejected')
    })

    expect(result.current.addItem.pending).toBe(false)
    expect(result.current.addItem.error).toBeInstanceOf(Error)
    expect(result.current.list.data).toEqual(['cached', 'server'])

    act(() => {
      result.current.addItem.reset()
    })
    expect(result.current.addItem.error).toBeNull()

    unmount()
    outbox.dispose()
    resource.dispose()
    storage.dispose?.()
  })

  it('exposes activated state through useSyncedResource across commit and reset', () => {
    const onActivate = vi.fn()
    const resource = createSyncedResource<{ readonly count: number }>({
      key: 'counter',
      schemaVersion: 1,
      activate: onActivate,
      loader: async () => ({ count: 1 }),
    })

    const { result, unmount } = renderHook(() => useSyncedResource(resource), {
      wrapper: StrictMode,
    })

    expect(result.current.activated).toBe(false)

    act(() => {
      resource.setBaseData({ count: 2 }, { activate: true })
    })
    expect(result.current.activated).toBe(true)
    expect(result.current.data).toEqual({ count: 2 })
    expect(onActivate).toHaveBeenCalledTimes(1)

    act(() => {
      resource.reset()
    })
    expect(result.current.activated).toBe(false)

    unmount()
    resource.dispose()
  })
})
