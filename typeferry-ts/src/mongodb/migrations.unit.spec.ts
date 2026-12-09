import type { Db } from 'mongodb'
import { describe, expect, it, vi } from 'vitest'

import {
  assertMongoMigrationList,
  DEFAULT_MIGRATION_COLLECTION_NAME,
  DEFAULT_MIGRATION_STATE_ID,
  type MongoMigration,
  runMongoMigrations,
} from './migrations'

function migration(
  version: number,
  up: (database: Db) => Promise<void> = async () => {},
): MongoMigration {
  return {
    version,
    name: `migration-${version}`,
    up,
  }
}

interface FakeStateRecord {
  _id: string
  appliedVersions: number[]
  lockOwner?: string
  lockedUntil?: Date
}

function createFakeDb(initialState?: FakeStateRecord) {
  let state: FakeStateRecord | undefined = initialState
    ? {
        ...initialState,
        appliedVersions: [...initialState.appliedVersions],
      }
    : undefined
  let loseLockOnAddToSet = false
  let releaseError: Error | undefined

  const collection = {
    updateOne: vi.fn(
      async (
        filter: Record<string, unknown>,
        update: Record<string, unknown>,
        options?: { upsert?: boolean },
      ) => {
        if ('$setOnInsert' in update) {
          if (!state && options?.upsert) {
            const inserted = update.$setOnInsert as {
              appliedVersions: number[]
            }
            state = {
              _id: String(filter._id),
              appliedVersions: [...inserted.appliedVersions],
            }
          }
          return { matchedCount: state ? 1 : 0 }
        }

        if ('$addToSet' in update) {
          if (
            loseLockOnAddToSet ||
            !state ||
            state._id !== filter._id ||
            state.lockOwner !== filter.lockOwner
          ) {
            return { matchedCount: 0 }
          }

          const addition = update.$addToSet as { appliedVersions: number }
          if (!state.appliedVersions.includes(addition.appliedVersions)) {
            state.appliedVersions.push(addition.appliedVersions)
          }
          return { matchedCount: 1 }
        }

        if ('$unset' in update) {
          if (releaseError) throw releaseError
          if (state && state._id === filter._id && state.lockOwner === filter.lockOwner) {
            delete state.lockOwner
            delete state.lockedUntil
            return { matchedCount: 1 }
          }
          return { matchedCount: 0 }
        }

        return { matchedCount: 0 }
      },
    ),
    findOneAndUpdate: vi.fn(
      async (
        filter: Record<string, unknown>,
        update: { $set: { lockOwner: string; lockedUntil: Date } },
      ) => {
        if (!state || state._id !== filter._id) return null

        const now = new Date()
        const isUnlocked =
          state.lockedUntil === undefined || state.lockedUntil <= now

        if (!isUnlocked) return null

        state.lockOwner = update.$set.lockOwner
        state.lockedUntil = update.$set.lockedUntil

        return {
          ...state,
          appliedVersions: [...state.appliedVersions],
        }
      },
    ),
  }

  const db = {
    collection: vi.fn(() => collection),
  } as unknown as Db

  return {
    db,
    collection,
    getState: () => state,
    setLoseLockOnAddToSet: (value: boolean) => {
      loseLockOnAddToSet = value
    },
    setReleaseError: (error: Error | undefined) => {
      releaseError = error
    },
  }
}

describe('assertMongoMigrationList', () => {
  it('accepts empty and ascending positive migration lists', () => {
    expect(() => assertMongoMigrationList([])).not.toThrow()
    expect(() =>
      assertMongoMigrationList([migration(1), migration(2), migration(5)]),
    ).not.toThrow()
  })

  it('rejects duplicate, unordered, non-integer, and non-positive versions', () => {
    expect(() => assertMongoMigrationList([migration(1), migration(1)])).toThrow()
    expect(() => assertMongoMigrationList([migration(2), migration(1)])).toThrow()
    expect(() => assertMongoMigrationList([migration(0)])).toThrow()
    expect(() => assertMongoMigrationList([migration(-1)])).toThrow()
    expect(() => assertMongoMigrationList([migration(1.5)])).toThrow()
    expect(() => assertMongoMigrationList([migration(Number.NaN)])).toThrow()
  })
})

describe('runMongoMigrations', () => {
  it('validates options before acquiring a lease', async () => {
    const { db, collection } = createFakeDb()

    await expect(
      runMongoMigrations(db, [], { collectionName: '   ' }),
    ).rejects.toThrow('collection name')
    await expect(
      runMongoMigrations(db, [], { stateDocumentId: '' }),
    ).rejects.toThrow('state document ID')
    await expect(
      runMongoMigrations(db, [], { lockDurationMs: 0 }),
    ).rejects.toThrow('lock duration')
    await expect(
      runMongoMigrations(db, [], { lockDurationMs: 1.5 }),
    ).rejects.toThrow('lock duration')
    expect(collection.updateOne).not.toHaveBeenCalled()
  })

  it('applies only pending migrations in order, invokes hook, and releases lease', async () => {
    const { db, getState } = createFakeDb({
      _id: DEFAULT_MIGRATION_STATE_ID,
      appliedVersions: [1],
    })
    const started: number[] = []
    const executed: number[] = []

    const applied = await runMongoMigrations(
      db,
      [
        migration(1, async () => {
          executed.push(1)
        }),
        migration(2, async () => {
          executed.push(2)
        }),
        migration(3, async () => {
          executed.push(3)
        }),
      ],
      {
        onMigrationStart: entry => started.push(entry.version),
      },
    )

    expect(db.collection).toHaveBeenCalledWith(DEFAULT_MIGRATION_COLLECTION_NAME)
    expect(applied).toEqual([2, 3])
    expect(started).toEqual([2, 3])
    expect(executed).toEqual([2, 3])
    expect(getState()).toEqual({
      _id: DEFAULT_MIGRATION_STATE_ID,
      appliedVersions: [1, 2, 3],
    })
  })

  it('throws when an active lease is held by another runner', async () => {
    const { db } = createFakeDb({
      _id: DEFAULT_MIGRATION_STATE_ID,
      appliedVersions: [],
      lockOwner: 'other-runner',
      lockedUntil: new Date(Date.now() + 60_000),
    })

    await expect(runMongoMigrations(db, [migration(1)])).rejects.toThrow(
      'Database migrations are already running.',
    )
  })

  it('reclaims expired leases and supports custom collection/document options', async () => {
    const { db, getState } = createFakeDb({
      _id: 'custom-id',
      appliedVersions: [],
      lockOwner: 'stale-runner',
      lockedUntil: new Date(Date.now() - 1_000),
    })

    const applied = await runMongoMigrations(db, [migration(1)], {
      collectionName: 'custom-migrations',
      stateDocumentId: 'custom-id',
      lockDurationMs: 10_000,
    })

    expect(db.collection).toHaveBeenCalledWith('custom-migrations')
    expect(applied).toEqual([1])
    expect(getState()).toEqual({
      _id: 'custom-id',
      appliedVersions: [1],
    })
  })

  it('throws and releases lease if lock ownership is lost mid-run', async () => {
    const { db, getState, setLoseLockOnAddToSet } = createFakeDb()
    setLoseLockOnAddToSet(true)

    await expect(runMongoMigrations(db, [migration(1)])).rejects.toThrow(
      'Database migration lock ownership was lost.',
    )
    expect(getState()?.lockOwner).toBeUndefined()
    expect(getState()?.lockedUntil).toBeUndefined()
  })

  it('releases lease when a migration fails', async () => {
    const { db, getState } = createFakeDb()

    await expect(
      runMongoMigrations(db, [
        migration(1, async () => {
          throw new Error('boom')
        }),
      ]),
    ).rejects.toThrow('boom')
    expect(getState()).toEqual({
      _id: DEFAULT_MIGRATION_STATE_ID,
      appliedVersions: [],
    })
  })

  it('preserves the primary migration error when lease release also fails', async () => {
    const { db, setReleaseError } = createFakeDb()
    setReleaseError(new Error('disconnect during release'))

    await expect(
      runMongoMigrations(db, [
        migration(1, async () => {
          throw new Error('primary failure')
        }),
      ]),
    ).rejects.toThrow('primary failure')
  })

  it('propagates lease release errors when migrations otherwise succeed', async () => {
    const { db, setReleaseError } = createFakeDb()
    setReleaseError(new Error('disconnect during release'))

    await expect(runMongoMigrations(db, [migration(1)])).rejects.toThrow(
      'disconnect during release',
    )
  })
})
