import { describe, expect, it, vi } from 'vitest'

import { createOfflineAccessStore } from '../offline'
import {
  createIndexedDbSyncStorage,
  createMemorySyncStorage,
  SYNC_RECORD_VERSION,
} from './index'

describe('sync storage adapters', () => {
  it('round-trips EJSON Date and Uint8Array payloads partitioned by ownerKey', async () => {
    const now = 1_700_000_000_000
    const storage = createMemorySyncStorage({
      broadcastChannelName: null,
      now: () => now,
    })

    const createdAt = new Date('2026-12-13T10:00:00.000Z')
    const digest = new Uint8Array([1, 2, 3, 255])

    await storage.writeRecord('owner-a', {
      version: SYNC_RECORD_VERSION,
      key: 'items',
      schemaVersion: 2,
      updatedAt: now,
      payload: { createdAt, digest, label: 'alpha' },
      etag: 'etag-1',
    })
    await storage.writeRecord('owner-b', {
      version: SYNC_RECORD_VERSION,
      key: 'items',
      schemaVersion: 2,
      updatedAt: now,
      payload: { createdAt, digest: new Uint8Array([9]), label: 'beta' },
    })

    const ownerA = await storage.readRecord<{
      createdAt: Date
      digest: Uint8Array
      label: string
    }>('owner-a', 'items')
    const ownerB = await storage.readRecord<{
      createdAt: Date
      digest: Uint8Array
      label: string
    }>('owner-b', 'items')

    expect(ownerA?.payload.createdAt).toBeInstanceOf(Date)
    expect(ownerA?.payload.createdAt.toISOString()).toBe(
      createdAt.toISOString(),
    )
    expect(ownerA?.payload.digest).toBeInstanceOf(Uint8Array)
    expect(Array.from(ownerA?.payload.digest ?? [])).toEqual([1, 2, 3, 255])
    expect(ownerA?.etag).toBe('etag-1')
    expect(ownerB?.payload.label).toBe('beta')

    await storage.purgeOwner('owner-a')
    expect(await storage.readRecord('owner-a', 'items')).toBeNull()
    expect(await storage.readRecord('owner-b', 'items')).not.toBeNull()

    storage.dispose?.()
  })

  it('evicts expired records, enforces byte caps, and integrates with OfflineAccessStore cleanup', async () => {
    let clock = 10_000
    const storage = createMemorySyncStorage({
      maxRecordBytes: 180,
      maxAgeMs: 1_000,
      broadcastChannelName: null,
      now: () => clock,
    })

    await storage.writeRecord('owner-x', {
      version: SYNC_RECORD_VERSION,
      key: 'short',
      schemaVersion: 1,
      updatedAt: clock,
      payload: { ok: true },
    })
    clock += 1_500
    expect(await storage.readRecord('owner-x', 'short')).toBeNull()

    await expect(
      storage.writeRecord('owner-x', {
        version: SYNC_RECORD_VERSION,
        key: 'oversized',
        schemaVersion: 1,
        updatedAt: clock,
        payload: { blob: 'x'.repeat(300) },
      }),
    ).rejects.toThrow(/exceeds maxRecordBytes/i)

    const values = new Map<string, string>()
    const offlineStore = createOfflineAccessStore({
      storage: {
        getItem: key => values.get(key) ?? null,
        setItem: (key, value) => values.set(key, value),
        removeItem: key => values.delete(key),
      },
      now: () => clock,
    })
    offlineStore.grantProfile({ userId: 'owner-purge' })
    await storage.writeRecord('owner-purge', {
      version: SYNC_RECORD_VERSION,
      key: 'summary',
      schemaVersion: 1,
      updatedAt: clock,
      payload: { ok: true },
    })
    offlineStore.revokeProfile()
    offlineStore.queuePendingCleanup('owner-purge')

    const flushResult = await offlineStore.flushPendingCleanups(owner =>
      storage.purgeOwner(owner),
    )
    expect(flushResult).toEqual({ cleared: ['owner-purge'], failed: [] })
    expect(await storage.readRecord('owner-purge', 'summary')).toBeNull()
    storage.dispose?.()
  })

  it('falls back cleanly to in-memory storage when indexedDB is missing or open throws', async () => {
    const noIdb = createIndexedDbSyncStorage({
      indexedDB: null,
      broadcastChannelName: null,
    })
    await noIdb.writeRecord('owner-1', {
      version: SYNC_RECORD_VERSION,
      key: 'cfg',
      schemaVersion: 1,
      updatedAt: Date.now(),
      payload: { mode: 'fast' },
    })
    expect((await noIdb.readRecord<{ mode: string }>('owner-1', 'cfg'))?.payload).toEqual({
      mode: 'fast',
    })
    noIdb.dispose?.()

    const failingFactory = {
      open: vi.fn(() => {
        throw new Error('Blocked by privacy policy')
      }),
    } as unknown as IDBFactory
    const failingIdb = createIndexedDbSyncStorage({
      indexedDB: failingFactory,
      broadcastChannelName: null,
    })
    await failingIdb.writeRecord('owner-2', {
      version: SYNC_RECORD_VERSION,
      key: 'cfg',
      schemaVersion: 1,
      updatedAt: Date.now(),
      payload: { mode: 'fallback' },
    })
    expect(
      (await failingIdb.readRecord<{ mode: string }>('owner-2', 'cfg'))?.payload,
    ).toEqual({ mode: 'fallback' })
    failingIdb.dispose?.()
  })

  it('propagates IndexedDB deletion errors in purgeOwner instead of falling back silently', async () => {
    const fakeTx = {
      objectStore: () => ({
        index: () => ({
          getAllKeys: () => {
            throw new Error('IDB transaction aborted')
          },
        }),
        delete: () => undefined,
      }),
    }
    const fakeDb = {
      addEventListener: () => undefined,
      transaction: () => fakeTx,
      close: () => undefined,
    }
    const fakeFactory = {
      open: () => {
        const listeners = new Map<string, Set<(e: unknown) => void>>()
        const req: Record<string, unknown> = {
          result: fakeDb,
          addEventListener: (type: string, fn: (e: unknown) => void) => {
            let set = listeners.get(type)
            if (!set) {
              set = new Set()
              listeners.set(type, set)
            }
            set.add(fn)
          },
          removeEventListener: (type: string, fn: (e: unknown) => void) => {
            listeners.get(type)?.delete(fn)
          },
        }
        queueMicrotask(() => {
          for (const fn of listeners.get('success') ?? []) fn({})
          ;(req.onsuccess as ((e: unknown) => void) | undefined)?.({})
        })
        return req
      },
    } as unknown as IDBFactory

    vi.stubGlobal('IDBKeyRange', { only: (k: unknown) => k })
    try {
      const idbStorage = createIndexedDbSyncStorage({
        indexedDB: fakeFactory,
        broadcastChannelName: null,
      })
      await expect(idbStorage.purgeOwner('user-x')).rejects.toThrow(
        'IDB transaction aborted',
      )
      idbStorage.dispose?.()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
