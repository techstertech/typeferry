import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import {
  DEFAULT_MIGRATION_COLLECTION_NAME,
  DEFAULT_MIGRATION_STATE_ID,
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

    const stateDoc = await harness.db
      .collection<{ _id: string; appliedVersions: number[]; lockOwner?: string; lockedUntil?: Date }>(
        DEFAULT_MIGRATION_COLLECTION_NAME,
      )
      .findOne({ _id: DEFAULT_MIGRATION_STATE_ID })

    expect(stateDoc).toEqual({
      _id: DEFAULT_MIGRATION_STATE_ID,
      appliedVersions: [1, 2],
    })

    const indexes = await harness.db.collection(targetCollection).indexes()
    expect(indexes.some(index => 'createdAt' in index.key)).toBe(true)

    const secondApplied = await runMongoMigrations(harness.db, migrations)
    expect(secondApplied).toEqual([])
    expect(executions).toEqual([1, 2])
  })

  it('rejects concurrent runs while an active lease exists and reclaims expired leases', async () => {
    await harness.db
      .collection<{
        _id: string
        appliedVersions: number[]
        lockOwner: string
        lockedUntil: Date
      }>(DEFAULT_MIGRATION_COLLECTION_NAME)
      .insertOne({
        _id: DEFAULT_MIGRATION_STATE_ID,
        appliedVersions: [1],
        lockOwner: 'active-owner',
        lockedUntil: new Date(Date.now() + 60_000),
      })

    await expect(
      runMongoMigrations(harness.db, [
        {
          version: 1,
          name: 'already applied',
          async up(): Promise<void> {},
        },
        {
          version: 2,
          name: 'pending',
          async up(): Promise<void> {},
        },
      ]),
    ).rejects.toThrow('Database migrations are already running.')

    await harness.db
      .collection<{ _id: string; lockedUntil: Date }>(
        DEFAULT_MIGRATION_COLLECTION_NAME,
      )
      .updateOne(
        { _id: DEFAULT_MIGRATION_STATE_ID },
        { $set: { lockedUntil: new Date(Date.now() - 1_000) } },
      )

    const applied = await runMongoMigrations(harness.db, [
      {
        version: 1,
        name: 'already applied',
        async up(): Promise<void> {},
      },
      {
        version: 2,
        name: 'pending',
        async up(): Promise<void> {},
      },
    ])

    expect(applied).toEqual([2])
  })
})
