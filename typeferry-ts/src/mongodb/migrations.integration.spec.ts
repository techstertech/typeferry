import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import {
  createMigrationRegistry,
  DEFAULT_MIGRATION_COLLECTION_NAME,
  DEFAULT_MIGRATION_STATE_ID,
  getMongoMigrationState,
  runMongoMigrations,
} from './migrations'
import type { MongoIntegrationHarness } from './test/mongodb-test-utility'
import { createMongoIntegrationHarness } from './test/mongodb-test-utility'

describe('mongodb migrations integration', () => {
  let harness: MongoIntegrationHarness

  beforeAll(async () => {
    harness = await createMongoIntegrationHarness('migrations.integration.spec')
  })

  beforeEach(async () => {
    await harness.reset()
  })

  afterAll(async () => {
    await harness.close()
  })

  it('applies ordered migrations once and skips them on subsequent runs', async () => {
    const targetCollection = harness.collectionName('messages')
    const executions: number[] = []
    const migrations = [
      {
        version: 1,
        name: 'create messages collection and index',
        async up(database: typeof harness.db): Promise<void> {
          executions.push(1)
          await database.createCollection(targetCollection)
          await database.collection(targetCollection).createIndex({ createdAt: -1 })
        },
      },
      {
        version: 2,
        name: 'seed migration marker',
        async up(database: typeof harness.db): Promise<void> {
          executions.push(2)
          await database.collection(targetCollection).insertOne({
            seeded: true,
            createdAt: new Date('2026-12-08T00:00:00.000Z'),
          })
        },
      },
    ]

    const firstApplied = await runMongoMigrations(harness.db, migrations)
    expect(firstApplied).toEqual([1, 2])
    expect(executions).toEqual([1, 2])

    const stateDoc = await getMongoMigrationState(harness.db)
    expect(stateDoc).toEqual({
      _id: DEFAULT_MIGRATION_STATE_ID,
      appliedVersions: [1, 2],
      isLocked: false,
    })

    const indexes = await harness.db.collection(targetCollection).indexes()
    expect(indexes.some(index => 'createdAt' in index.key)).toBe(true)

    const secondApplied = await runMongoMigrations(harness.db, migrations)
    expect(secondApplied).toEqual([])
    expect(executions).toEqual([1, 2])
  })

  it('keeps long-running leases alive past initial lockDurationMs via heartbeat', async () => {
    let releaseFirst: (() => void) | undefined
    const firstRunning = new Promise<void>(resolve => {
      releaseFirst = resolve
    })

    const firstRun = runMongoMigrations(
      harness.db,
      [
        {
          version: 1,
          name: 'slow backfill',
          async up(): Promise<void> {
            await new Promise(resolve => setTimeout(resolve, 260))
            releaseFirst?.()
          },
        },
      ],
      {
        lockDurationMs: 150,
        leaseRenewalIntervalMs: 40,
      },
    )

    // Wait past initial lockDurationMs (150ms) so a second runner would steal if heartbeat did not renew.
    await new Promise(resolve => setTimeout(resolve, 180))

    await expect(
      runMongoMigrations(harness.db, [
        { version: 1, name: 'slow backfill', async up(): Promise<void> {} },
      ]),
    ).rejects.toThrow(`Migrations are locked for "${DEFAULT_MIGRATION_STATE_ID}"`)

    await firstRunning
    expect(await firstRun).toEqual([1])
  })

  it('enforces fail-closed locks, opt-in stale recovery, and mid-run fencing in high-water-mark mode', async () => {
    const lockedAt = new Date(Date.now() - 15 * 60_000)

    await harness.db
      .collection<{
        _id: string
        version: number
        isLocked: boolean
        lockedAt: Date
      }>('migrations')
      .insertOne({
        _id: 'default',
        version: 1000,
        isLocked: true,
        lockedAt,
      })

    const pending = [
      { version: 1000, name: 'already applied', async up(): Promise<void> {} },
      { version: 2000, name: 'pending', async up(): Promise<void> {} },
    ]

    await expect(
      runMongoMigrations(harness.db, pending, {
        collectionName: 'migrations',
        stateDocumentId: 'default',
        trackingMode: 'high-water-mark',
        lockMode: 'fail-closed',
      }),
    ).rejects.toThrow(lockedAt.toISOString())

    const recovered = await runMongoMigrations(harness.db, pending, {
      collectionName: 'migrations',
      stateDocumentId: 'default',
      trackingMode: 'high-water-mark',
      lockMode: 'fail-closed',
      recoverLocksBefore: new Date(Date.now() - 10 * 60_000),
    })

    expect(recovered).toEqual([2000])
    expect(
      await getMongoMigrationState(harness.db, {
        collectionName: 'migrations',
        stateDocumentId: 'default',
      }),
    ).toEqual({
      _id: 'default',
      version: 2000,
      isLocked: false,
    })

    // Also verify active-runner fencing if another caller steals a stale fail-closed lock mid-flight.
    let releaseFirst: (() => void) | undefined
    let releaseSecond: (() => void) | undefined
    let firstStarted!: () => void
    const firstEntered = new Promise<void>(resolve => {
      firstStarted = resolve
    })
    const firstBlocked = new Promise<void>(resolve => {
      releaseFirst = resolve
    })
    const secondBlocked = new Promise<void>(resolve => {
      releaseSecond = resolve
    })

    const firstRun = runMongoMigrations(
      harness.db,
      [
        {
          version: 3000,
          name: 'fenced step',
          async up(): Promise<void> {
            firstStarted()
            await firstBlocked
          },
        },
      ],
      {
        collectionName: 'migrations',
        stateDocumentId: 'default',
        trackingMode: 'high-water-mark',
        lockMode: 'fail-closed',
      },
    )

    await firstEntered
    await harness.db
      .collection<{ _id: string; lockedAt: Date }>('migrations')
      .updateOne(
        { _id: 'default' },
        { $set: { lockedAt: new Date(Date.now() - 15 * 60_000) } },
      )

    let secondStarted!: () => void
    const secondEntered = new Promise<void>(resolve => {
      secondStarted = resolve
    })

    const secondRun = runMongoMigrations(
      harness.db,
      [
        {
          version: 3000,
          name: 'fenced step',
          async up(): Promise<void> {
            secondStarted()
            await secondBlocked
          },
        },
      ],
      {
        collectionName: 'migrations',
        stateDocumentId: 'default',
        trackingMode: 'high-water-mark',
        lockMode: 'fail-closed',
        recoverLocksBefore: new Date(Date.now() - 10 * 60_000),
      },
    )

    await secondEntered
    releaseFirst?.()
    await expect(firstRun).rejects.toThrow('lock ownership was lost for "default"')

    releaseSecond?.()
    expect(await secondRun).toEqual([3000])
    expect(
      await harness.db
        .collection<{ _id: string }>(DEFAULT_MIGRATION_COLLECTION_NAME)
        .countDocuments(),
    ).toBe(0)
  })

  it('executes registered high-water-mark migrations and recovers stale locks via recoverStaleLockAfterMs', async () => {
    const registry = createMigrationRegistry({
      collectionName: 'migrations',
      stateDocumentId: 'default',
      trackingMode: 'high-water-mark',
      lockMode: 'fail-closed',
    })

    const executed: number[] = []
    registry.addMigration(2000, 'second step', async () => {
      executed.push(2000)
    })
    registry.addMigration(1000, 'first step', async () => {
      executed.push(1000)
    })

    await harness.db
      .collection<{ _id: string; version: number; isLocked: boolean; lockedAt: Date }>(
        'migrations',
      )
      .insertOne({
        _id: 'default',
        version: 1000,
        isLocked: true,
        lockedAt: new Date(Date.now() - 12 * 60_000),
      })

    await expect(
      registry.run(harness.db, { recoverStaleLockAfterMs: 10 * 60_000 }),
    ).resolves.toEqual([2000])
    expect(executed).toEqual([2000])

    const state = await registry.getState(harness.db)
    expect(state).toMatchObject({
      _id: 'default',
      version: 2000,
      isLocked: false,
    })
  })
})
