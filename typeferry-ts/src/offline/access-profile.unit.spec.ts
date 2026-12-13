import { describe, expect, it, vi } from 'vitest'

import { createOfflineAccessStore } from './access-profile'

function createMemoryStorage() {
  const map = new Map<string, string>()

  return {
    map,
    getItem(key: string) {
      return map.get(key) ?? null
    },
    setItem(key: string, value: string) {
      map.set(key, value)
    },
    removeItem(key: string) {
      map.delete(key)
    },
  }
}

describe('createOfflineAccessStore', () => {
  it('writes and reads a valid versioned profile and preserves snapshot identity', () => {
    const storage = createMemoryStorage()
    let time = 1_700_000_000_000
    const store = createOfflineAccessStore({
      profileKey: 'app:profile',
      tombstoneKey: 'app:tombstones',
      storage,
      now: () => time,
    })

    expect(store.readProfile()).toBeNull()

    const granted = store.grantProfile({
      userId: 'user-1',
      name: 'Ada Lovelace',
      email: 'ada@example.test',
    })

    expect(granted).toEqual({
      version: 1,
      userId: 'user-1',
      name: 'Ada Lovelace',
      email: 'ada@example.test',
      grantedAt: 1_700_000_000_000,
      lastActiveAt: 1_700_000_000_000,
    })

    const firstRead = store.readProfile()
    const secondRead = store.readProfile()
    expect(firstRead).toEqual(granted)
    expect(firstRead).toBe(secondRead)

    time += 500
    store.revokeProfile()
    expect(store.readProfile()).toBeNull()
  })

  it('rejects corrupt or incompatible profile versions without throwing', () => {
    const storage = createMemoryStorage()
    const store = createOfflineAccessStore({
      profileKey: 'app:profile',
      storage,
    })

    storage.setItem('app:profile', '{bad-json')
    expect(store.readProfile()).toBeNull()

    storage.setItem(
      'app:profile',
      JSON.stringify({
        version: 2,
        userId: 'user-1',
        name: 'Ada',
        email: 'ada@example.test',
        grantedAt: 1,
        lastActiveAt: 1,
      }),
    )
    expect(store.readProfile()).toBeNull()

    storage.setItem(
      'app:profile',
      JSON.stringify({
        version: 1,
        userId: '',
        name: 'Ada',
        email: 'ada@example.test',
        grantedAt: 1,
        lastActiveAt: 1,
      }),
    )
    expect(store.readProfile()).toBeNull()
  })

  it('retains pending cleanup tombstones on failed purge until a later recovery succeeds', async () => {
    const storage = createMemoryStorage()
    const store = createOfflineAccessStore({
      tombstoneKey: 'app:tombstones',
      storage,
      now: () => 42,
    })

    store.queuePendingCleanup('owner-a')
    store.queuePendingCleanup('owner-a')
    store.queuePendingCleanup('owner-b')

    expect(store.readPendingCleanups()).toEqual([
      { ownerKey: 'owner-a', createdAt: 42 },
      { ownerKey: 'owner-b', createdAt: 42 },
    ])

    const purge = vi
      .fn<(ownerKey: string) => Promise<void>>()
      .mockRejectedValueOnce(new Error('storage busy'))
      .mockResolvedValueOnce(undefined)

    const firstAttempt = await store.flushPendingCleanups(purge)
    expect(firstAttempt.cleared).toEqual(['owner-b'])
    expect(firstAttempt.failed).toHaveLength(1)
    expect(store.readPendingCleanups()).toEqual([
      { ownerKey: 'owner-a', createdAt: 42 },
    ])

    const secondAttempt = await store.flushPendingCleanups(async () => {})
    expect(secondAttempt.cleared).toEqual(['owner-a'])
    expect(secondAttempt.failed).toEqual([])
    expect(store.readPendingCleanups()).toEqual([])
  })
})
