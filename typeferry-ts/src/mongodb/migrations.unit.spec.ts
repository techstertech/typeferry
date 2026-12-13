import type { Db } from 'mongodb'
import { describe, expect, it, vi } from 'vitest'

import {
  assertMongoMigrationList,
  createMigrationRegistry,
  DEFAULT_MIGRATION_COLLECTION_NAME,
  DEFAULT_MIGRATION_STATE_ID,
  getMongoMigrationState,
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
  appliedVersions?: number[]
  version?: number
  isLocked?: boolean
  lockedAt?: Date
  lockOwner?: string
  lockedUntil?: Date
}

function matchesCondition(
  state: FakeStateRecord,
  condition: Record<string, unknown>,
  now: Date,
): boolean {
  if ('$or' in condition && Array.isArray(condition.$or)) {
    const clauses = condition.$or as Record<string, unknown>[]
    if (!clauses.some(clause => matchesCondition(state, clause, now))) {
      return false
    }
  }

  for (const [key, expected] of Object.entries(condition)) {
    if (key === '$or') continue
    const actual = (state as unknown as Record<string, unknown>)[key]

    if (
      typeof expected === 'object' &&
      expected !== null &&
      !(expected instanceof Date)
    ) {
      const operators = expected as Record<string, unknown>
      if ('$ne' in operators && actual === operators.$ne) return false
      if ('$exists' in operators) {
        const exists = actual !== undefined
        if (exists !== operators.$exists) return false
      }
      if ('$lte' in operators) {
        const cutoff = operators.$lte as Date
        if (!(actual instanceof Date) || actual.getTime() > cutoff.getTime()) {
          return false
        }
      }
    } else if (actual !== expected) {
      return false
    }
  }

  return true
}

function createFakeDb(initialState?: FakeStateRecord) {
  let state: FakeStateRecord | undefined = initialState
    ? {
        ...initialState,
        ...(initialState.appliedVersions
          ? { appliedVersions: [...initialState.appliedVersions] }
          : {}),
      }
    : undefined
  let loseLockOnProgress = false
  let releaseError: Error | undefined
  let renewalCount = 0

  const collection = {
    findOne: vi.fn(async (filter: Record<string, unknown>) => {
      if (!state || state._id !== filter._id) return null
      return {
        ...state,
        ...(state.appliedVersions
          ? { appliedVersions: [...state.appliedVersions] }
          : {}),
      }
    }),
    updateOne: vi.fn(
      async (
        filter: Record<string, unknown>,
        update: Record<string, unknown>,
        options?: { upsert?: boolean },
      ) => {
        if ('$setOnInsert' in update) {
          if (!state && options?.upsert) {
            const inserted = update.$setOnInsert as Partial<FakeStateRecord>
            state = {
              _id: String(filter._id),
              ...(inserted.appliedVersions
                ? { appliedVersions: [...inserted.appliedVersions] }
                : {}),
              ...(inserted.version !== undefined
                ? { version: inserted.version }
                : {}),
            }
          }
          return { matchedCount: state ? 1 : 0 }
        }

        if ('$addToSet' in update || ('$set' in update && 'version' in (update.$set as object))) {
          if (
            loseLockOnProgress ||
            !state ||
            !matchesCondition(state, filter, new Date())
          ) {
            return { matchedCount: 0 }
          }

          if ('$addToSet' in update) {
            const addition = update.$addToSet as { appliedVersions: number }
            state.appliedVersions ??= []
            if (!state.appliedVersions.includes(addition.appliedVersions)) {
              state.appliedVersions.push(addition.appliedVersions)
            }
          } else {
            const setUpdate = update.$set as { version: number }
            state.version = setUpdate.version
          }
          return { matchedCount: 1 }
        }

        if ('$set' in update && 'lockedUntil' in (update.$set as object)) {
          if (!state || !matchesCondition(state, filter, new Date())) {
            return { matchedCount: 0 }
          }

          renewalCount += 1
          state.lockedUntil = (update.$set as { lockedUntil: Date }).lockedUntil
          return { matchedCount: 1 }
        }

        if ('$unset' in update) {
          if (releaseError) throw releaseError
          if (state && state._id === filter._id && state.lockOwner === filter.lockOwner) {
            state.isLocked = false
            delete state.lockedAt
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
        update: { $set?: Partial<FakeStateRecord>; $unset?: Record<string, unknown> },
      ) => {
        if (!state || !matchesCondition(state, filter, new Date())) {
          return null
        }

        if (update.$set) {
          Object.assign(state, update.$set)
        }
        if (update.$unset) {
          for (const key of Object.keys(update.$unset)) {
            Reflect.deleteProperty(state, key)
          }
        }

        return {
          ...state,
          ...(state.appliedVersions
            ? { appliedVersions: [...state.appliedVersions] }
            : {}),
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
    getRenewalCount: () => renewalCount,
    setLoseLockOnProgress: (value: boolean) => {
      loseLockOnProgress = value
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

describe('getMongoMigrationState', () => {
  it('validates target names and returns projected state or null', async () => {
    const empty = createFakeDb()
    await expect(
      getMongoMigrationState(empty.db, { collectionName: '' }),
    ).rejects.toThrow('collection name')
    await expect(
      getMongoMigrationState(empty.db, { stateDocumentId: '  ' }),
    ).rejects.toThrow('state document ID')
    expect(await getMongoMigrationState(empty.db)).toBeNull()

    const lockedAt = new Date('2026-12-08T00:00:00.000Z')
    const populated = createFakeDb({
      _id: 'default',
      version: 2000,
      isLocked: true,
      lockedAt,
      lockOwner: 'secret-token',
    })

    const result = await getMongoMigrationState(populated.db, {
      collectionName: 'migrations',
      stateDocumentId: 'default',
    })

    expect(result).toEqual({
      _id: 'default',
      version: 2000,
      isLocked: true,
      lockedAt,
    })
  })
})

describe('runMongoMigrations', () => {
  it('validates options before acquiring a lock', async () => {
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
      runMongoMigrations(db, [], {
        lockDurationMs: 1_000,
        leaseRenewalIntervalMs: 1_000,
      }),
    ).rejects.toThrow('lease renewal interval')
    await expect(
      runMongoMigrations(db, [], { recoverLocksBefore: new Date('invalid') }),
    ).rejects.toThrow('recoverLocksBefore')
    expect(collection.updateOne).not.toHaveBeenCalled()
  })

  it('applies pending migrations in applied-versions mode, invokes hooks, and releases lock', async () => {
    const { db, getState } = createFakeDb({
      _id: DEFAULT_MIGRATION_STATE_ID,
      appliedVersions: [1],
    })
    const started: number[] = []
    const completed: number[] = []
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
        onMigrationComplete: entry => completed.push(entry.version),
      },
    )

    expect(db.collection).toHaveBeenCalledWith(DEFAULT_MIGRATION_COLLECTION_NAME)
    expect(applied).toEqual([2, 3])
    expect(started).toEqual([2, 3])
    expect(completed).toEqual([2, 3])
    expect(executed).toEqual([2, 3])
    expect(getState()).toEqual({
      _id: DEFAULT_MIGRATION_STATE_ID,
      appliedVersions: [1, 2, 3],
      isLocked: false,
    })
  })

  it('tracks progress via high-water-mark mode without creating appliedVersions', async () => {
    const { db, getState } = createFakeDb({
      _id: 'default',
      version: 1000,
      isLocked: false,
    })

    const applied = await runMongoMigrations(
      db,
      [migration(1000), migration(2000), migration(3000)],
      {
        collectionName: 'migrations',
        stateDocumentId: 'default',
        trackingMode: 'high-water-mark',
        lockMode: 'fail-closed',
      },
    )

    expect(applied).toEqual([2000, 3000])
    expect(getState()).toEqual({
      _id: 'default',
      version: 3000,
      isLocked: false,
    })
  })

  it('renews lease via heartbeat during slow migrations and stops renewing afterward', async () => {
    const { db, getRenewalCount } = createFakeDb()

    await runMongoMigrations(
      db,
      [
        migration(1, async () => {
          await new Promise(resolve => setTimeout(resolve, 90))
        }),
      ],
      {
        lockDurationMs: 120,
        leaseRenewalIntervalMs: 25,
      },
    )

    const countAfterFinish = getRenewalCount()
    expect(countAfterFinish).toBeGreaterThanOrEqual(2)

    await new Promise(resolve => setTimeout(resolve, 60))
    expect(getRenewalCount()).toBe(countAfterFinish)
  })

  it('throws descriptive lock details including lockedAt and expiry when locked', async () => {
    const lockedAt = new Date('2026-12-08T10:00:00.000Z')
    const lockedUntil = new Date(Date.now() + 60_000)
    const { db } = createFakeDb({
      _id: 'default',
      appliedVersions: [],
      isLocked: true,
      lockedAt,
      lockOwner: 'other-runner',
      lockedUntil,
    })

    await expect(runMongoMigrations(db, [migration(1)], { stateDocumentId: 'default' })).rejects.toThrow(
      `Migrations are locked for "default" since ${lockedAt.toISOString()} (lease expires ${lockedUntil.toISOString()}).`,
    )
  })

  it('keeps fail-closed locks unless explicit stale recovery options match', async () => {
    const staleAt = new Date(Date.now() - 15 * 60_000)
    const cutoff = new Date(Date.now() - 10 * 60_000)

    const staleWithoutOptIn = createFakeDb({
      _id: 'default',
      version: 0,
      isLocked: true,
      lockedAt: staleAt,
    })
    await expect(
      runMongoMigrations(staleWithoutOptIn.db, [migration(1)], {
        stateDocumentId: 'default',
        trackingMode: 'high-water-mark',
        lockMode: 'fail-closed',
      }),
    ).rejects.toThrow(staleAt.toISOString())

    const staleWithOptIn = createFakeDb({
      _id: 'default',
      version: 0,
      isLocked: true,
      lockedAt: staleAt,
    })
    expect(
      await runMongoMigrations(staleWithOptIn.db, [migration(1)], {
        stateDocumentId: 'default',
        trackingMode: 'high-water-mark',
        lockMode: 'fail-closed',
        recoverLocksBefore: cutoff,
      }),
    ).toEqual([1])

    const legacyNoTimestamp = createFakeDb({
      _id: 'default',
      version: 0,
      isLocked: true,
    })
    await expect(
      runMongoMigrations(legacyNoTimestamp.db, [migration(1)], {
        stateDocumentId: 'default',
        trackingMode: 'high-water-mark',
        lockMode: 'fail-closed',
        recoverLocksBefore: cutoff,
      }),
    ).rejects.toThrow('unknown time')

    expect(
      await runMongoMigrations(legacyNoTimestamp.db, [migration(1)], {
        stateDocumentId: 'default',
        trackingMode: 'high-water-mark',
        lockMode: 'fail-closed',
        recoverLocksBefore: cutoff,
        recoverLocksWithoutTimestamp: true,
      }),
    ).toEqual([1])
  })

  it('throws and releases lock if ownership is lost mid-run', async () => {
    const { db, getState, setLoseLockOnProgress } = createFakeDb()
    setLoseLockOnProgress(true)

    await expect(runMongoMigrations(db, [migration(1)])).rejects.toThrow(
      `Database migration lock ownership was lost for "${DEFAULT_MIGRATION_STATE_ID}".`,
    )
    expect(getState()?.isLocked).toBe(false)
    expect(getState()?.lockOwner).toBeUndefined()
    expect(getState()?.lockedUntil).toBeUndefined()
  })

  it('preserves the primary migration error when lock release also fails', async () => {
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

  it('propagates lock release errors when migrations otherwise succeed', async () => {
    const { db, setReleaseError } = createFakeDb()
    setReleaseError(new Error('disconnect during release'))

    await expect(runMongoMigrations(db, [migration(1)])).rejects.toThrow(
      'disconnect during release',
    )
  })

  it('validates recoverStaleLockAfterMs and rejects simultaneous recoverLocksBefore', async () => {
    const { db } = createFakeDb()

    await expect(
      runMongoMigrations(db, [migration(1)], { recoverStaleLockAfterMs: 0 }),
    ).rejects.toThrow('Migration recoverStaleLockAfterMs must be a positive integer.')

    await expect(
      runMongoMigrations(db, [migration(1)], {
        recoverLocksBefore: new Date(),
        recoverStaleLockAfterMs: 60_000,
      }),
    ).rejects.toThrow(
      'Cannot specify both recoverLocksBefore and recoverStaleLockAfterMs.',
    )

    const stale = createFakeDb({
      _id: 'default',
      version: 0,
      isLocked: true,
      lockedAt: new Date(Date.now() - 120_000),
    })

    expect(
      await runMongoMigrations(stale.db, [migration(1)], {
        stateDocumentId: 'default',
        trackingMode: 'high-water-mark',
        lockMode: 'fail-closed',
        recoverStaleLockAfterMs: 60_000,
      }),
    ).toEqual([1])
  })

  it('registers, sorts, overwrites, resets, and executes migrations via createMigrationRegistry', async () => {
    const order: number[] = []
    const registry = createMigrationRegistry({
      collectionName: 'migrations',
      stateDocumentId: 'default',
      trackingMode: 'high-water-mark',
      lockMode: 'fail-closed',
    })

    registry.addMigration(3000, 'third', () => {
      order.push(3000)
    })
    registry.addMigration(1000, 'first', async () => {
      order.push(1000)
    })
    registry.addMigration(1000, 'first-replaced', async () => {
      order.push(1001)
    })

    expect(registry.migrationList.size).toBe(2)
    expect(registry.getMigrations().map(entry => [entry.version, entry.name])).toEqual([
      [1000, 'first-replaced'],
      [3000, 'third'],
    ])

    const { db } = createFakeDb()
    await expect(registry.run(db)).resolves.toEqual([1000, 3000])
    expect(order).toEqual([1001, 3000])

    const state = await registry.getState(db)
    expect(state).toMatchObject({ _id: 'default', version: 3000, isLocked: false })

    registry.reset()
    expect(registry.migrationList.size).toBe(0)
  })
})
