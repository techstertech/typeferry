/** Current wire version stored in persisted sync envelopes. */
export const SYNC_RECORD_VERSION = 1 as const

/** Default IndexedDB database name used by `createIndexedDbSyncStorage`. */
export const DEFAULT_SYNC_DB_NAME = 'typeferry:sync'

/** Default BroadcastChannel name used to signal cross-tab cache updates. */
export const DEFAULT_SYNC_BROADCAST_CHANNEL = 'typeferry:sync'

/** Default maximum number of durable mutations retained per owner partition. */
export const DEFAULT_OUTBOX_MAX_ENTRIES = 100

/** Default maximum EJSON-serialized byte size of a single durable mutation. */
export const DEFAULT_OUTBOX_MAX_ENTRY_BYTES = 256 * 1024

/** Default maximum retry attempts for retryable errors before rollback. */
export const DEFAULT_OUTBOX_MAX_ATTEMPTS = 4

/** Default initial backoff delay in milliseconds before retrying a transient failure. */
export const DEFAULT_OUTBOX_BASE_RETRY_DELAY_MS = 500

/** Default upper backoff cap in milliseconds between outbox retry attempts. */
export const DEFAULT_OUTBOX_MAX_RETRY_DELAY_MS = 15_000

/** Default max age in milliseconds for in-memory transient retries. */
export const DEFAULT_OUTBOX_RETRY_IN_MEMORY_MAX_AGE_MS = 30_000

/** Origin of the currently committed `baseData` inside a `SyncedResource`. */
export type SyncResourceSource = 'empty' | 'cache' | 'server'

/** Offline handling contract selected explicitly by each mutation definition. */
export type OfflineMutationPolicy =
  | 'queue-durable'
  | 'retry-in-memory'
  | 'online-only'

/** Lifecycle state of one queued mutation tracked by `MutationOutbox`. */
export type OutboxEntryStatus =
  | 'pending'
  | 'in-flight'
  | 'waiting-retry'
  | 'failed'

/** Serialized cache envelope persisted inside IndexedDB or memory adapters. */
export interface StoredSyncRecord<T> {
  readonly version: typeof SYNC_RECORD_VERSION
  readonly key: string
  readonly schemaVersion: number
  readonly updatedAt: number
  readonly payload: T
  readonly etag?: string | undefined
}

/** Durable record written to IndexedDB for `'queue-durable'` mutations. */
export interface PersistedOutboxMutation {
  readonly id: string
  readonly kind: string
  readonly queueKey: string
  readonly idempotencyKey: string
  readonly input: unknown
  readonly createdAt: number
  readonly attempts: number
  readonly lastError: string | null
  readonly status: OutboxEntryStatus
}

/** Cross-tab notification emitted after cache writes, outbox updates, or purges. */
export type SyncBroadcastEvent =
  | {
      readonly type: 'record-written'
      readonly ownerKey: string
      readonly key: string
      readonly senderId: string
    }
  | {
      readonly type: 'record-removed'
      readonly ownerKey: string
      readonly key: string
      readonly senderId: string
    }
  | {
      readonly type: 'outbox-updated'
      readonly ownerKey: string
      readonly senderId: string
    }
  | {
      readonly type: 'owner-purged'
      readonly ownerKey: string
      readonly senderId: string
    }

/** Shared adapter contract implemented by IndexedDB and memory sync storage. */
export interface SyncStorageAdapter {
  readRecord<T>(
    ownerKey: string,
    key: string,
  ): Promise<StoredSyncRecord<T> | null>
  writeRecord<T>(
    ownerKey: string,
    record: StoredSyncRecord<T>,
  ): Promise<void>
  removeRecord(ownerKey: string, key: string): Promise<void>
  readOutbox(ownerKey: string): Promise<readonly PersistedOutboxMutation[]>
  writeOutbox(
    ownerKey: string,
    entries: readonly PersistedOutboxMutation[],
  ): Promise<void>
  purgeOwner(ownerKey: string): Promise<void>
  purgeNamespace(namespace: string): Promise<void>
  subscribeChanges?(
    listener: (event: SyncBroadcastEvent) => void,
  ): () => void
  dispose?(): void
}

/** Pure projection that applies one optimistic delta onto current view data. */
export type OptimisticUpdater<T> = (current: T | null) => T | null

/** Type-erased resource + updater pair returned by `optimisticPatch`. */
export interface BoundOptimisticPatch {
  apply(mutationId: string): void
  settle(mutationId: string): void
  rollback(mutationId: string): void
}

/** Immutable snapshot published by `SyncedResource` for UI subscribers. */
export interface SyncedResourceSnapshot<T> {
  readonly data: T | null
  readonly baseData: T | null
  readonly error: string | null
  readonly loading: boolean
  readonly refreshing: boolean
  readonly hydrated: boolean
  readonly activated: boolean
  readonly source: SyncResourceSource
  readonly updatedAt: number | null
  readonly pendingMutationIds: readonly string[]
}

/** Optional metadata when committing an authoritative or cached baseline snapshot. */
export interface SetBaseDataOptions {
  readonly source?: 'cache' | 'server' | undefined
  readonly updatedAt?: number | undefined
  readonly persist?: boolean | undefined
  readonly etag?: string | undefined
  readonly activate?: boolean | undefined
}

/** Optional flags when settling an optimistic mutation with an authoritative server value. */
export interface SettleOptimisticOptions {
  readonly activate?: boolean | undefined
  readonly persist?: boolean | undefined
  readonly updatedAt?: number | undefined
  readonly etag?: string | undefined
}

/** Configuration options for `createSyncedResource`. */
export interface SyncedResourceOptions<T> {
  readonly key: string
  readonly schemaVersion: number
  readonly loader: (force: boolean) => Promise<T>
  readonly storage?: SyncStorageAdapter | undefined
  readonly ownerKey?: string | undefined
  readonly staleAfterMs?: number | undefined
  readonly visibleOnly?: boolean | undefined
  readonly activate?: (() => void) | undefined
  readonly onError?: ((error: unknown) => void) | undefined
  readonly validateCache?: ((value: unknown) => value is T) | undefined
  readonly now?: (() => number) | undefined
}

/** Rebaseable reactive read model backed by optional owner-scoped storage. */
export interface SyncedResource<T> {
  readonly key: string
  readonly ownerKey: string
  getSnapshot: () => SyncedResourceSnapshot<T>
  getServerSnapshot: () => SyncedResourceSnapshot<T>
  subscribe: (listener: () => void) => () => void
  hydrate: () => Promise<boolean>
  activate: () => void
  ensure: () => Promise<void>
  refresh: (force?: boolean) => Promise<void>
  invalidate: (force?: boolean) => Promise<void>
  queueRefresh: (force?: boolean) => Promise<void>
  setBaseData: (data: T, options?: SetBaseDataOptions) => void
  applyOptimistic: (mutationId: string, updater: OptimisticUpdater<T>) => void
  settleOptimistic: (
    mutationId: string,
    authoritativeBase?: T,
    options?: SettleOptimisticOptions,
  ) => void
  rollbackOptimistic: (mutationId: string) => void
  setOwnerKey: (ownerKey: string, options?: { readonly resetData?: boolean | undefined }) => void
  reset: () => void
  dispose: () => void
}

/** Execution metadata supplied to `MutationDefinition.execute`. */
export interface MutationExecutionMeta {
  readonly mutationId: string
  readonly idempotencyKey: string
  readonly attempt: number
}

/** Context passed when building optimistic patches for a mutation. */
export interface OptimisticMutationContext {
  readonly mutationId: string
  readonly now: number
}

/** Context passed to `MutationDefinition.onCommit`. */
export interface MutationCommitContext {
  readonly mutationId: string
  readonly now: number
}

/** Typed mutation specification registered with and executed by `MutationOutbox`. */
export interface MutationDefinition<TInput = unknown, TResult = unknown> {
  readonly kind: string
  readonly offlinePolicy: OfflineMutationPolicy
  queueKey?(input: TInput): string
  readonly maxAttempts?: number | undefined
  readonly baseRetryDelayMs?: number | undefined
  readonly maxRetryDelayMs?: number | undefined
  readonly maxAgeMs?: number | undefined
  buildOptimistic?(
    input: TInput,
    context: OptimisticMutationContext,
  ): readonly BoundOptimisticPatch[]
  execute(input: TInput, meta: MutationExecutionMeta): Promise<TResult>
  onCommit?(
    result: TResult,
    input: TInput,
    context: MutationCommitContext,
  ): void
  isRetryableError?(error: unknown): boolean
}

/** Public diagnostic projection of a queued or failed outbox mutation. */
export interface OutboxEntrySummary {
  readonly id: string
  readonly kind: string
  readonly queueKey: string
  readonly idempotencyKey: string
  readonly offlinePolicy: OfflineMutationPolicy
  readonly status: OutboxEntryStatus
  readonly attempts: number
  readonly createdAt: number
  readonly lastError: string | null
}

/** Reactive summary snapshot emitted by `MutationOutbox`. */
export interface SyncOutboxSnapshot {
  readonly pendingCount: number
  readonly inFlightCount: number
  readonly failedCount: number
  readonly online: boolean
  readonly hydrated: boolean
  readonly lastError: string | null
  readonly entries: readonly OutboxEntrySummary[]
}

/** Handle returned synchronously by `MutationOutbox.enqueue`. */
export interface EnqueuedMutationHandle<TResult> {
  readonly mutationId: string
  readonly idempotencyKey: string
  readonly completion: Promise<TResult>
}

/** Policy-aware mutation outbox coordinating optimistic patches and retries. */
export interface MutationOutbox {
  getSnapshot: () => SyncOutboxSnapshot
  getServerSnapshot: () => SyncOutboxSnapshot
  subscribe: (listener: () => void) => () => void
  registerDefinition: <TInput, TResult>(
    definition: MutationDefinition<TInput, TResult>,
  ) => void
  enqueue: <TInput, TResult>(
    definition: MutationDefinition<TInput, TResult>,
    input: TInput,
  ) => EnqueuedMutationHandle<TResult>
  hydrate: () => Promise<void>
  flush: () => Promise<void>
  retry: (mutationId: string) => Promise<void>
  discard: (mutationId: string) => Promise<void>
  setOnline: (online: boolean) => void
  setOwnerKey: (ownerKey: string) => Promise<void>
  purgeOwner: (ownerKey: string) => Promise<void>
  dispose: () => void
}

/** Error raised when an `'online-only'` mutation is attempted offline. */
export class OfflineMutationRefusedError extends Error {
  readonly code = 'OFFLINE_MUTATION_REFUSED' as const
  readonly isOfflineRefusal = true as const

  constructor(
    message = 'Action requires an active connection while online.',
  ) {
    super(message)
    this.name = 'OfflineMutationRefusedError'
  }
}

/** Returns true when `error` is an `OfflineMutationRefusedError`. */
export function isOfflineMutationRefusedError(
  error: unknown,
): error is OfflineMutationRefusedError {
  if (error instanceof OfflineMutationRefusedError) return true
  if (!(error instanceof Error)) return false
  return (
    (error as { isOfflineRefusal?: unknown }).isOfflineRefusal === true ||
    (error as { code?: unknown }).code === 'OFFLINE_MUTATION_REFUSED'
  )
}

/** Result returned by `OrderedDeltaReconciler.reconcile`. */
export type DeltaReconcileOutcome =
  | {
      readonly action: 'applied'
      readonly revision: number
      readonly persisted: boolean
    }
  | { readonly action: 'ignored-unloaded' }
  | { readonly action: 'ignored-mismatch' }
  | { readonly action: 'ignored-stale'; readonly revision: number }
  | {
      readonly action: 'invalidated-gap'
      readonly expectedRevision: number
      readonly receivedRevision: number
    }
  | { readonly action: 'invalidated-epoch' }
  | { readonly action: 'invalidated-non-incremental' }

/** Consumer-supplied projection and fencing hooks for ordered event streams. */
export interface OrderedDeltaReconcilerOptions<T, TEvent> {
  readonly resource: SyncedResource<T>
  readonly getSnapshotRevision: (snapshot: T) => number
  readonly getSnapshotEpoch?:
    | ((snapshot: T) => string | number | null | undefined)
    | undefined
  readonly getEventRevision: (event: TEvent) => number
  readonly getEventEpoch?:
    | ((event: TEvent) => string | number | null | undefined)
    | undefined
  readonly matchesSnapshot?:
    | ((snapshot: T, event: TEvent) => boolean)
    | undefined
  /**
   * Apply a contiguous (`currentRevision + 1`) delta onto `baseData`.
   * Return `null` when the event requires an authoritative snapshot reload.
   */
  readonly applyDelta: (snapshot: T, event: TEvent) => T | null
  /**
   * Gate IndexedDB persistence per committed delta. Defaults to `false` so hot
   * streaming deltas update memory and UI while avoiding write amplification.
   */
  readonly shouldPersist?:
    | ((nextSnapshot: T, event: TEvent) => boolean)
    | undefined
  /**
   * Whether events arriving while `baseData === null` trigger `resource.invalidate()`.
   * Defaults to `false`.
   */
  readonly invalidateOnUnloaded?: boolean | undefined
  readonly onGap?:
    | ((
        expectedRevision: number,
        receivedRevision: number,
        event: TEvent,
      ) => void)
    | undefined
  readonly onError?: ((error: unknown, event: TEvent) => void) | undefined
}

/** Reconciler interface normalizing ordered stream pushes over a `SyncedResource`. */
export interface OrderedDeltaReconciler<TEvent> {
  reconcile(event: TEvent): DeltaReconcileOutcome
}
