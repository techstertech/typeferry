import { randomUUID } from 'node:crypto'

import type { Collection, Db, WithId } from 'mongodb'

export const DEFAULT_MIGRATION_COLLECTION_NAME = 'migration-state' as const
export const DEFAULT_MIGRATION_STATE_ID = 'application' as const
export const DEFAULT_MIGRATION_LOCK_DURATION_MS = 5 * 60 * 1_000

/**
 * One immutable, ordered MongoDB migration step.
 */
export interface MongoMigration {
  readonly version: number
  readonly name: string
  readonly up: (database: Db) => Promise<void>
}

/**
 * Configuration options for {@link runMongoMigrations}.
 */
export interface RunMongoMigrationsOptions {
  readonly collectionName?: string | undefined
  readonly stateDocumentId?: string | undefined
  readonly lockDurationMs?: number | undefined
  readonly onMigrationStart?: ((migration: MongoMigration) => void) | undefined
}

interface MigrationStateDocument {
  readonly _id: string
  readonly appliedVersions: number[]
  readonly lockOwner?: string
  readonly lockedUntil?: Date
}

/**
 * Rejects unordered, duplicate, or non-positive migration versions before
 * database state is inspected or modified.
 */
export function assertMongoMigrationList(
  entries: readonly MongoMigration[],
): void {
  let previousVersion = 0

  for (const entry of entries) {
    if (
      !Number.isSafeInteger(entry.version) ||
      entry.version <= previousVersion
    ) {
      throw new Error(
        'Migrations must have unique, positive versions in ascending order.',
      )
    }

    previousVersion = entry.version
  }
}

async function acquireMigrationLease(
  collection: Collection<MigrationStateDocument>,
  stateDocumentId: string,
  owner: string,
  lockDurationMs: number,
): Promise<WithId<MigrationStateDocument>> {
  await collection.updateOne(
    { _id: stateDocumentId },
    { $setOnInsert: { appliedVersions: [] } },
    { upsert: true },
  )

  const now = new Date()
  const state = await collection.findOneAndUpdate(
    {
      _id: stateDocumentId,
      $or: [
        { lockedUntil: { $exists: false } },
        { lockedUntil: { $lte: now } },
      ],
    },
    {
      $set: {
        lockOwner: owner,
        lockedUntil: new Date(now.getTime() + lockDurationMs),
      },
    },
    { returnDocument: 'after' },
  )

  if (!state) {
    throw new Error('Database migrations are already running.')
  }

  return state
}

async function releaseMigrationLease(
  collection: Collection<MigrationStateDocument>,
  stateDocumentId: string,
  owner: string,
): Promise<void> {
  await collection.updateOne(
    { _id: stateDocumentId, lockOwner: owner },
    { $unset: { lockOwner: '', lockedUntil: '' } },
  )
}

/**
 * Executes pending MongoDB migrations in ascending version order while holding
 * a database-backed lease, and returns the newly applied version numbers.
 */
export async function runMongoMigrations(
  database: Db,
  entries: readonly MongoMigration[],
  options?: RunMongoMigrationsOptions,
): Promise<readonly number[]> {
  assertMongoMigrationList(entries)

  const collectionName =
    options?.collectionName ?? DEFAULT_MIGRATION_COLLECTION_NAME
  const stateDocumentId =
    options?.stateDocumentId ?? DEFAULT_MIGRATION_STATE_ID
  const lockDurationMs =
    options?.lockDurationMs ?? DEFAULT_MIGRATION_LOCK_DURATION_MS

  if (collectionName.trim().length === 0) {
    throw new Error('Migration collection name must not be empty.')
  }

  if (stateDocumentId.trim().length === 0) {
    throw new Error('Migration state document ID must not be empty.')
  }

  if (!Number.isSafeInteger(lockDurationMs) || lockDurationMs <= 0) {
    throw new Error('Migration lock duration must be a positive integer.')
  }

  const collection =
    database.collection<MigrationStateDocument>(collectionName)
  const owner = randomUUID()
  const state = await acquireMigrationLease(
    collection,
    stateDocumentId,
    owner,
    lockDurationMs,
  )
  const appliedVersions = new Set(state.appliedVersions)
  const newlyApplied: number[] = []

  try {
    for (const migration of entries) {
      if (appliedVersions.has(migration.version)) continue

      options?.onMigrationStart?.(migration)
      await migration.up(database)

      const result = await collection.updateOne(
        { _id: stateDocumentId, lockOwner: owner },
        { $addToSet: { appliedVersions: migration.version } },
      )

      if (result.matchedCount !== 1) {
        throw new Error('Database migration lock ownership was lost.')
      }

      appliedVersions.add(migration.version)
      newlyApplied.push(migration.version)
    }
  } catch (error: unknown) {
    try {
      await releaseMigrationLease(collection, stateDocumentId, owner)
    } catch {
      // Preserve the primary migration failure when cleanup also fails.
    }
    throw error
  }

  await releaseMigrationLease(collection, stateDocumentId, owner)
  return newlyApplied
}
