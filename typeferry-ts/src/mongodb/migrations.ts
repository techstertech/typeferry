import { randomUUID } from 'node:crypto'

import type { Collection, Db, Filter, WithId } from 'mongodb'

export const DEFAULT_MIGRATION_COLLECTION_NAME = 'migration-state' as const
export const DEFAULT_MIGRATION_STATE_ID = 'application' as const
export const DEFAULT_MIGRATION_LOCK_DURATION_MS = 5 * 60 * 1_000

/**
 * Strategy used to record which migrations have already been applied.
 *
 * - `'applied-versions'`: records every applied version in an array set.
 * - `'high-water-mark'`: tracks the highest applied numeric version.
 */
export type MongoMigrationTrackingMode = 'applied-versions' | 'high-water-mark'

/**
 * Concurrency locking strategy for migration execution.
 *
 * - `'lease'`: acquires a time-bounded lease renewed automatically by a heartbeat.
 * - `'fail-closed'`: refuses execution whenever locked unless explicit recovery options match.
 */
export type MongoMigrationLockMode = 'lease' | 'fail-closed'

/**
 * One immutable, ordered MongoDB migration step.
 */
export interface MongoMigration {
  readonly version: number
  readonly name: string
  readonly up: (database: Db) => Promise<void>
}

/**
 * Persisted migration state returned by {@link getMongoMigrationState}.
 */
export interface MongoMigrationState {
  readonly _id: string
  readonly appliedVersions?: readonly number[] | undefined
  readonly version?: number | undefined
  readonly isLocked?: boolean | undefined
  readonly lockedAt?: Date | undefined
  readonly lockedUntil?: Date | undefined
}

/**
 * Options for {@link getMongoMigrationState}.
 */
export interface GetMongoMigrationStateOptions {
  readonly collectionName?: string | undefined
  readonly stateDocumentId?: string | undefined
}

/**
 * Configuration options for {@link runMongoMigrations}.
 */
export interface RunMongoMigrationsOptions {
  readonly collectionName?: string | undefined
  readonly stateDocumentId?: string | undefined
  readonly trackingMode?: MongoMigrationTrackingMode | undefined
  readonly lockMode?: MongoMigrationLockMode | undefined
  readonly lockDurationMs?: number | undefined
  readonly leaseRenewalIntervalMs?: number | undefined
  readonly recoverLocksBefore?: Date | undefined
  readonly recoverStaleLockAfterMs?: number | undefined
  readonly recoverLocksWithoutTimestamp?: boolean | undefined
  readonly onMigrationStart?: ((migration: MongoMigration) => void) | undefined
  readonly onMigrationComplete?:
    | ((migration: MongoMigration) => void)
    | undefined
}

interface MigrationStateDocument {
  readonly _id: string
  readonly appliedVersions?: number[]
  readonly version?: number
  readonly isLocked?: boolean
  readonly lockedAt?: Date
  readonly lockOwner?: string
  readonly lockedUntil?: Date
}

function validateStateTarget(
  collectionName: string,
  stateDocumentId: string,
): void {
  if (collectionName.trim().length === 0) {
    throw new Error('Migration collection name must not be empty.')
  }

  if (stateDocumentId.trim().length === 0) {
    throw new Error('Migration state document ID must not be empty.')
  }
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

/**
 * Reads the persisted migration state document without acquiring a lock.
 */
export async function getMongoMigrationState(
  database: Db,
  options?: GetMongoMigrationStateOptions,
): Promise<MongoMigrationState | null> {
  const collectionName =
    options?.collectionName ?? DEFAULT_MIGRATION_COLLECTION_NAME
  const stateDocumentId =
    options?.stateDocumentId ?? DEFAULT_MIGRATION_STATE_ID

  validateStateTarget(collectionName, stateDocumentId)

  const collection =
    database.collection<MigrationStateDocument>(collectionName)
  const state = await collection.findOne(
    { _id: stateDocumentId },
    {
      projection: {
        _id: 1,
        appliedVersions: 1,
        version: 1,
        isLocked: 1,
        lockedAt: 1,
        lockedUntil: 1,
      },
    },
  )

  if (!state) return null

  return {
    _id: state._id,
    ...(state.appliedVersions !== undefined
      ? { appliedVersions: [...state.appliedVersions] }
      : {}),
    ...(state.version !== undefined ? { version: state.version } : {}),
    ...(state.isLocked !== undefined ? { isLocked: state.isLocked } : {}),
    ...(state.lockedAt !== undefined ? { lockedAt: state.lockedAt } : {}),
    ...(state.lockedUntil !== undefined
      ? { lockedUntil: state.lockedUntil }
      : {}),
  }
}

function buildLockFilter(
  stateDocumentId: string,
  lockMode: MongoMigrationLockMode,
  now: Date,
  recoverLocksBefore: Date | undefined,
  recoverLocksWithoutTimestamp: boolean,
): Filter<MigrationStateDocument> {
  if (lockMode === 'lease') {
    return {
      _id: stateDocumentId,
      $or: [
        { lockedUntil: { $exists: false }, isLocked: { $ne: true } },
        { lockedUntil: { $lte: now } },
      ],
    }
  }

  if (!recoverLocksBefore) {
    return {
      _id: stateDocumentId,
      isLocked: { $ne: true },
    }
  }

  const recoverable: Filter<MigrationStateDocument>[] = [
    { isLocked: { $ne: true } },
    { isLocked: true, lockedAt: { $lte: recoverLocksBefore } },
  ]

  if (recoverLocksWithoutTimestamp) {
    recoverable.push({ isLocked: true, lockedAt: { $exists: false } })
  }

  return {
    _id: stateDocumentId,
    $or: recoverable,
  }
}

async function acquireMigrationLock(
  collection: Collection<MigrationStateDocument>,
  stateDocumentId: string,
  owner: string,
  trackingMode: MongoMigrationTrackingMode,
  lockMode: MongoMigrationLockMode,
  lockDurationMs: number,
  recoverLocksBefore: Date | undefined,
  recoverLocksWithoutTimestamp: boolean,
): Promise<WithId<MigrationStateDocument>> {
  const initialProgress =
    trackingMode === 'high-water-mark'
      ? { version: 0 }
      : { appliedVersions: [] }

  await collection.updateOne(
    { _id: stateDocumentId },
    { $setOnInsert: initialProgress },
    { upsert: true },
  )

  const now = new Date()
  const filter = buildLockFilter(
    stateDocumentId,
    lockMode,
    now,
    recoverLocksBefore,
    recoverLocksWithoutTimestamp,
  )
  const update =
    lockMode === 'lease'
      ? {
          $set: {
            isLocked: true,
            lockedAt: now,
            lockOwner: owner,
            lockedUntil: new Date(now.getTime() + lockDurationMs),
          },
        }
      : {
          $set: {
            isLocked: true,
            lockedAt: now,
            lockOwner: owner,
          },
          $unset: { lockedUntil: '' as const },
        }

  const state = await collection.findOneAndUpdate(filter, update, {
    returnDocument: 'after',
  })

  if (!state) {
    const current = await collection.findOne(
      { _id: stateDocumentId },
      { projection: { lockedAt: 1, lockedUntil: 1 } },
    )
    const timestamp =
      current?.lockedAt instanceof Date
        ? current.lockedAt.toISOString()
        : 'unknown time'
    const expirySuffix =
      current?.lockedUntil instanceof Date
        ? ` (lease expires ${current.lockedUntil.toISOString()})`
        : ''

    throw new Error(
      `Migrations are locked for "${stateDocumentId}" since ${timestamp}${expirySuffix}.`,
    )
  }

  return state
}

async function releaseMigrationLock(
  collection: Collection<MigrationStateDocument>,
  stateDocumentId: string,
  owner: string,
): Promise<void> {
  await collection.updateOne(
    { _id: stateDocumentId, lockOwner: owner },
    {
      $set: { isLocked: false },
      $unset: { lockedAt: '', lockOwner: '', lockedUntil: '' },
    },
  )
}

function startLeaseHeartbeat(
  collection: Collection<MigrationStateDocument>,
  stateDocumentId: string,
  owner: string,
  lockDurationMs: number,
  renewalIntervalMs: number,
): () => void {
  if (renewalIntervalMs <= 0) {
    return () => {}
  }

  let stopped = false
  const timer = setInterval(() => {
    if (stopped) return

    void collection
      .updateOne(
        { _id: stateDocumentId, isLocked: true, lockOwner: owner },
        { $set: { lockedUntil: new Date(Date.now() + lockDurationMs) } },
      )
      .catch(() => {
        // Renewal failures surface through lock fencing on the next step.
      })
  }, renewalIntervalMs)
  timer.unref()

  return () => {
    if (stopped) return
    stopped = true
    clearInterval(timer)
  }
}

function isMigrationApplied(
  trackingMode: MongoMigrationTrackingMode,
  appliedVersions: ReadonlySet<number>,
  highWaterMark: number,
  version: number,
): boolean {
  return trackingMode === 'high-water-mark'
    ? version <= highWaterMark
    : appliedVersions.has(version)
}

/**
 * Executes pending MongoDB migrations in ascending version order while holding
 * a database-backed lock or lease, and returns the newly applied versions.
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
  const trackingMode = options?.trackingMode ?? 'applied-versions'
  const lockMode = options?.lockMode ?? 'lease'
  const lockDurationMs =
    options?.lockDurationMs ?? DEFAULT_MIGRATION_LOCK_DURATION_MS
  const recoverLocksWithoutTimestamp =
    options?.recoverLocksWithoutTimestamp ?? false

  validateStateTarget(collectionName, stateDocumentId)

  if (!Number.isSafeInteger(lockDurationMs) || lockDurationMs <= 0) {
    throw new Error('Migration lock duration must be a positive integer.')
  }

  if (options?.leaseRenewalIntervalMs !== undefined) {
    if (
      !Number.isSafeInteger(options.leaseRenewalIntervalMs) ||
      options.leaseRenewalIntervalMs <= 0 ||
      options.leaseRenewalIntervalMs >= lockDurationMs
    ) {
      throw new Error(
        'Migration lease renewal interval must be a positive integer smaller than lockDurationMs.',
      )
    }
  }

  if (
    options?.recoverLocksBefore !== undefined &&
    (!(options.recoverLocksBefore instanceof Date) ||
      Number.isNaN(options.recoverLocksBefore.getTime()))
  ) {
    throw new Error('Migration recoverLocksBefore must be a valid Date.')
  }

  if (options?.recoverStaleLockAfterMs !== undefined) {
    if (
      !Number.isSafeInteger(options.recoverStaleLockAfterMs) ||
      options.recoverStaleLockAfterMs <= 0
    ) {
      throw new Error(
        'Migration recoverStaleLockAfterMs must be a positive integer.',
      )
    }
  }

  if (
    options?.recoverLocksBefore !== undefined &&
    options?.recoverStaleLockAfterMs !== undefined
  ) {
    throw new Error(
      'Cannot specify both recoverLocksBefore and recoverStaleLockAfterMs.',
    )
  }

  const recoverLocksBefore =
    options?.recoverLocksBefore ??
    (options?.recoverStaleLockAfterMs !== undefined
      ? new Date(Date.now() - options.recoverStaleLockAfterMs)
      : undefined)

  const effectiveRenewalIntervalMs =
    lockMode === 'lease'
      ? (options?.leaseRenewalIntervalMs ?? Math.floor(lockDurationMs / 3))
      : 0

  const collection =
    database.collection<MigrationStateDocument>(collectionName)
  const owner = randomUUID()
  const state = await acquireMigrationLock(
    collection,
    stateDocumentId,
    owner,
    trackingMode,
    lockMode,
    lockDurationMs,
    recoverLocksBefore,
    recoverLocksWithoutTimestamp,
  )

  const appliedVersions = new Set(state.appliedVersions ?? [])
  const highWaterMark = state.version ?? 0
  const newlyApplied: number[] = []
  const stopHeartbeat = startLeaseHeartbeat(
    collection,
    stateDocumentId,
    owner,
    lockDurationMs,
    effectiveRenewalIntervalMs,
  )

  try {
    for (const migration of entries) {
      if (
        isMigrationApplied(
          trackingMode,
          appliedVersions,
          highWaterMark,
          migration.version,
        )
      ) {
        continue
      }

      options?.onMigrationStart?.(migration)
      await migration.up(database)

      const progressUpdate =
        trackingMode === 'high-water-mark'
          ? { $set: { version: migration.version } }
          : { $addToSet: { appliedVersions: migration.version } }
      const result = await collection.updateOne(
        { _id: stateDocumentId, isLocked: true, lockOwner: owner },
        progressUpdate,
      )

      if (result.matchedCount !== 1) {
        throw new Error(
          `Database migration lock ownership was lost for "${stateDocumentId}".`,
        )
      }

      appliedVersions.add(migration.version)
      newlyApplied.push(migration.version)
      options?.onMigrationComplete?.(migration)
    }
  } catch (error: unknown) {
    stopHeartbeat()
    try {
      await releaseMigrationLock(collection, stateDocumentId, owner)
    } catch {
      // Preserve the primary migration failure when cleanup also fails.
    }
    throw error
  }

  stopHeartbeat()
  await releaseMigrationLock(collection, stateDocumentId, owner)
  return newlyApplied
}

export type MongoMigrationHandler = (database: Db) => Promise<void> | void

export interface RegisteredMongoMigration {
  readonly version: number
  readonly name: string
  readonly up: MongoMigrationHandler
}

export interface MigrationRegistry {
  readonly migrationList: ReadonlyMap<number, RegisteredMongoMigration>
  addMigration(version: number, name: string, up: MongoMigrationHandler): void
  getMigrations(): readonly MongoMigration[]
  reset(): void
  run(
    database: Db,
    options?: RunMongoMigrationsOptions,
  ): Promise<readonly number[]>
  getState(
    database: Db,
    options?: GetMongoMigrationStateOptions,
  ): Promise<MongoMigrationState | null>
}

/**
 * Creates a declarative registry for timestamped MongoDB migrations backed by
 * {@link runMongoMigrations}.
 */
export function createMigrationRegistry(
  defaultOptions?:
    | RunMongoMigrationsOptions
    | (() => RunMongoMigrationsOptions),
): MigrationRegistry {
  const entries = new Map<number, RegisteredMongoMigration>()

  const resolveDefaults = (): RunMongoMigrationsOptions =>
    typeof defaultOptions === 'function'
      ? defaultOptions()
      : (defaultOptions ?? {})

  return {
    migrationList: entries,

    addMigration(
      version: number,
      name: string,
      up: MongoMigrationHandler,
    ): void {
      if (!Number.isSafeInteger(version) || version <= 0) {
        throw new Error('Migration version must be a positive safe integer.')
      }

      const trimmedName = name.trim()
      if (trimmedName.length === 0) {
        throw new Error('Migration name must not be empty.')
      }

      if (typeof up !== 'function') {
        throw new Error('Migration handler must be a function.')
      }

      entries.set(version, {
        version,
        name: trimmedName,
        up,
      })
    },

    getMigrations(): readonly MongoMigration[] {
      return Array.from(entries.values())
        .sort((left, right) => left.version - right.version)
        .map(entry => ({
          version: entry.version,
          name: entry.name,
          up: async (database: Db) => {
            await entry.up(database)
          },
        }))
    },

    reset(): void {
      entries.clear()
    },

    async run(
      database: Db,
      options?: RunMongoMigrationsOptions,
    ): Promise<readonly number[]> {
      const mergedOptions: RunMongoMigrationsOptions = {
        ...resolveDefaults(),
        ...options,
      }

      return await runMongoMigrations(
        database,
        this.getMigrations(),
        mergedOptions,
      )
    },

    async getState(
      database: Db,
      options?: GetMongoMigrationStateOptions,
    ): Promise<MongoMigrationState | null> {
      const defaults = resolveDefaults()
      return await getMongoMigrationState(database, {
        ...(defaults.collectionName !== undefined
          ? { collectionName: defaults.collectionName }
          : {}),
        ...(defaults.stateDocumentId !== undefined
          ? { stateDocumentId: defaults.stateDocumentId }
          : {}),
        ...options,
      })
    },
  }
}
