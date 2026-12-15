import { EJSON } from '../ejson'
import { isTransportError } from '../utils/errors'
import { createSyncSenderId, utf8ByteLength } from './storage'
import {
  DEFAULT_OUTBOX_BASE_RETRY_DELAY_MS,
  DEFAULT_OUTBOX_MAX_ATTEMPTS,
  DEFAULT_OUTBOX_MAX_ENTRIES,
  DEFAULT_OUTBOX_MAX_ENTRY_BYTES,
  DEFAULT_OUTBOX_MAX_RETRY_DELAY_MS,
  DEFAULT_OUTBOX_RETRY_IN_MEMORY_MAX_AGE_MS,
  isOfflineMutationRefusedError,
  type BoundOptimisticPatch,
  type EnqueuedMutationHandle,
  type MutationDefinition,
  type MutationOutbox,
  OfflineMutationRefusedError,
  type OutboxEntryStatus,
  type OutboxEntrySummary,
  type PersistedOutboxMutation,
  type SyncOutboxSnapshot,
  type SyncStorageAdapter,
} from './contracts'

interface Waiter<TResult = unknown> {
  resolve: (value: TResult) => void
  reject: (error: unknown) => void
}

interface InternalOutboxEntry {
  readonly id: string
  readonly kind: string
  readonly queueKey: string
  readonly idempotencyKey: string
  readonly input: unknown
  readonly definition: MutationDefinition<unknown, unknown> | null
  readonly createdAt: number
  attempts: number
  lastError: string | null
  status: OutboxEntryStatus
  readonly patches: BoundOptimisticPatch[]
  readonly waiters: Waiter[]
  retryTimer: ReturnType<typeof setTimeout> | null
}

/** Configuration options for `createMutationOutbox`. */
export interface MutationOutboxOptions {
  readonly storage?: SyncStorageAdapter | undefined
  readonly ownerKey?: string | undefined
  readonly definitions?:
    | readonly MutationDefinition<unknown, unknown>[]
    | undefined
  readonly maxPendingEntries?: number | undefined
  readonly maxEntryBytes?: number | undefined
  readonly isOnline?: (() => boolean) | undefined
  readonly subscribeOnline?:
    | ((onChange: (online: boolean) => void) => () => void)
    | undefined
  readonly now?: (() => number) | undefined
  readonly random?: (() => number) | undefined
  readonly onDeadLetter?: ((entry: OutboxEntrySummary) => void) | undefined
}

const SERVER_EMPTY_OUTBOX_SNAPSHOT: SyncOutboxSnapshot = Object.freeze({
  pendingCount: 0,
  inFlightCount: 0,
  failedCount: 0,
  online: true,
  hydrated: false,
  lastError: null,
  entries: [],
})

/** Generate a CSPRNG-backed 128-bit idempotency key for safe mutation retries. */
export function generateIdempotencyKey(): string {
  return createSyncSenderId()
}

/**
 * Default retry classifier: retries transport disconnects and transient network
 * timeouts while failing fast on validation, authorization, or policy errors.
 */
export function defaultIsRetryableError(error: unknown): boolean {
  if (isOfflineMutationRefusedError(error)) return false
  if (isTransportError(error)) return true
  if (!(error instanceof Error)) return false
  if (
    error.name === 'TypeFerry Error' ||
    error.name === 'Schema Validation Error'
  ) {
    return false
  }
  const status = (error as { status?: unknown; statusCode?: unknown }).status ??
    (error as { statusCode?: unknown }).statusCode
  if (typeof status === 'number' && status >= 400 && status < 500 && status !== 408 && status !== 429) {
    return false
  }
  if (error.name === 'AbortError' || error.name === 'TimeoutError') return true
  return /timed?\s*out|network|failed to fetch|load failed|connection\s*(?:lost|closed|refused|reset)|econnreset|etimedout/iu.test(
    error.message,
  )
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message
  }
  return 'Mutation could not be applied.'
}

function computeRetryDelayMs(
  attempt: number,
  baseDelayMs: number,
  maxDelayMs: number,
  random: () => number,
): number {
  const exponential = Math.min(
    maxDelayMs,
    baseDelayMs * 2 ** Math.max(0, attempt - 1),
  )
  const jitter = 0.75 + Math.min(1, Math.max(0, random())) * 0.5
  return Math.max(0, Math.round(exponential * jitter))
}

function entrySummary(entry: InternalOutboxEntry): OutboxEntrySummary {
  return {
    id: entry.id,
    kind: entry.kind,
    queueKey: entry.queueKey,
    idempotencyKey: entry.idempotencyKey,
    offlinePolicy: entry.definition?.offlinePolicy ?? 'queue-durable',
    status: entry.status,
    attempts: entry.attempts,
    createdAt: entry.createdAt,
    lastError: entry.lastError,
  }
}

function toPersistedMutation(
  entry: InternalOutboxEntry,
): PersistedOutboxMutation {
  return {
    id: entry.id,
    kind: entry.kind,
    queueKey: entry.queueKey,
    idempotencyKey: entry.idempotencyKey,
    input: entry.input,
    createdAt: entry.createdAt,
    attempts: entry.attempts,
    lastError: entry.lastError,
    status: entry.status === 'failed' ? 'failed' : 'pending',
  }
}

/**
 * Create a policy-aware mutation outbox managing optimistic overlay lifecycles,
 * per-lane FIFO ordering, exponential backoff retries, and durable IndexedDB queues.
 */
export function createMutationOutbox(
  options: MutationOutboxOptions = {},
): MutationOutbox {
  const storage = options.storage
  const now = options.now ?? (() => Date.now())
  const random = options.random ?? (() => Math.random())
  const maxPendingEntries =
    options.maxPendingEntries ?? DEFAULT_OUTBOX_MAX_ENTRIES
  const maxEntryBytes =
    options.maxEntryBytes ?? DEFAULT_OUTBOX_MAX_ENTRY_BYTES

  let ownerKey = options.ownerKey ?? 'default'
  let ownerEpoch = 0
  let disposed = false
  let hydrated = storage === undefined
  let online =
    options.isOnline !== undefined
      ? options.isOnline()
      : typeof navigator !== 'undefined'
        ? navigator.onLine
        : true

  const definitionsByKind = new Map<
    string,
    MutationDefinition<unknown, unknown>
  >()
  for (const def of options.definitions ?? []) {
    definitionsByKind.set(def.kind, def)
  }

  const entries: InternalOutboxEntry[] = []
  const activeLanes = new Set<string>()
  const listeners = new Set<() => void>()

  let snapshot: SyncOutboxSnapshot = {
    pendingCount: 0,
    inFlightCount: 0,
    failedCount: 0,
    online,
    hydrated,
    lastError: null,
    entries: [],
  }

  const publish = (): void => {
    let pendingCount = 0
    let inFlightCount = 0
    let failedCount = 0
    let lastError: string | null = null
    const summaries: OutboxEntrySummary[] = []
    for (const entry of entries) {
      if (entry.status === 'in-flight') {
        inFlightCount += 1
        pendingCount += 1
      } else if (entry.status === 'failed') {
        failedCount += 1
        if (entry.lastError !== null) lastError = entry.lastError
      } else {
        pendingCount += 1
      }
      summaries.push(entrySummary(entry))
    }
    snapshot = {
      pendingCount,
      inFlightCount,
      failedCount,
      online,
      hydrated,
      lastError,
      entries: summaries,
    }
    for (const listener of listeners) {
      listener()
    }
  }

  const clearEntryTimer = (entry: InternalOutboxEntry): void => {
    if (entry.retryTimer !== null) {
      clearTimeout(entry.retryTimer)
      entry.retryTimer = null
    }
  }

  const rollbackEntryPatches = (entry: InternalOutboxEntry): void => {
    for (let i = entry.patches.length - 1; i >= 0; i -= 1) {
      entry.patches[i]?.rollback(entry.id)
    }
  }

  const settleEntryPatches = (entry: InternalOutboxEntry): void => {
    for (const patch of entry.patches) {
      patch.settle(entry.id)
    }
  }

  const removeEntry = (entryId: string): InternalOutboxEntry | null => {
    const idx = entries.findIndex(item => item.id === entryId)
    if (idx === -1) return null
    const [removed] = entries.splice(idx, 1)
    if (removed) clearEntryTimer(removed)
    return removed ?? null
  }

  const persistDurableEntries = (): void => {
    if (!storage || disposed) return
    const targetOwner = ownerKey
    const durable = entries
      .filter(
        entry =>
          entry.definition?.offlinePolicy === 'queue-durable' &&
          entry.status !== 'failed',
      )
      .map(toPersistedMutation)
    void storage.writeOutbox(targetOwner, durable).catch(() => undefined)
  }

  const rejectWaiters = (entry: InternalOutboxEntry, error: unknown): void => {
    for (const waiter of entry.waiters.splice(0)) {
      waiter.reject(error)
    }
  }

  const resolveWaiters = (
    entry: InternalOutboxEntry,
    result: unknown,
  ): void => {
    for (const waiter of entry.waiters.splice(0)) {
      waiter.resolve(result)
    }
  }

  const currentOnline = (): boolean =>
    options.isOnline !== undefined ? options.isOnline() : online

  const drainLane = async (queueKey: string): Promise<void> => {
    if (disposed || activeLanes.has(queueKey)) return
    activeLanes.add(queueKey)
    const runEpoch = ownerEpoch

    try {
      while (!disposed && runEpoch === ownerEpoch) {
        const head = entries.find(
          entry => entry.queueKey === queueKey && entry.status !== 'failed',
        )
        if (!head || head.status !== 'pending') break

        const def = head.definition
        if (def === null) {
          removeEntry(head.id)
          rollbackEntryPatches(head)
          persistDurableEntries()
          publish()
          continue
        }

        const isExpiredInMemory =
          def.offlinePolicy === 'retry-in-memory' &&
          now() - head.createdAt >
            (def.maxAgeMs ?? DEFAULT_OUTBOX_RETRY_IN_MEMORY_MAX_AGE_MS)
        if (isExpiredInMemory) {
          const timeoutError = new Error(
            'Retry window expired before connection recovered.',
          )
          head.lastError = timeoutError.message
          removeEntry(head.id)
          rollbackEntryPatches(head)
          rejectWaiters(head, timeoutError)
          publish()
          continue
        }

        if (!currentOnline()) {
          if (def.offlinePolicy === 'online-only') {
            const offlineError = new OfflineMutationRefusedError()
            head.lastError = offlineError.message
            removeEntry(head.id)
            rollbackEntryPatches(head)
            rejectWaiters(head, offlineError)
            publish()
            continue
          }
          head.status = 'waiting-retry'
          publish()
          break
        }

        head.status = 'in-flight'
        head.attempts += 1
        persistDurableEntries()
        publish()

        try {
          const result = await def.execute(head.input, {
            mutationId: head.id,
            idempotencyKey: head.idempotencyKey,
            attempt: head.attempts,
          })
          if (disposed || runEpoch !== ownerEpoch) break

          removeEntry(head.id)
          persistDurableEntries()
          def.onCommit?.(result, head.input, {
            mutationId: head.id,
            now: now(),
          })
          settleEntryPatches(head)
          resolveWaiters(head, result)
          publish()
        } catch (caught: unknown) {
          if (disposed || runEpoch !== ownerEpoch) break
          const message = errorMessage(caught)
          head.lastError = message

          const isRetryable = (
            def.isRetryableError ?? defaultIsRetryableError
          )(caught)
          const maxAttempts = def.maxAttempts ?? DEFAULT_OUTBOX_MAX_ATTEMPTS
          const maxAgeMs =
            def.offlinePolicy === 'retry-in-memory'
              ? (def.maxAgeMs ?? DEFAULT_OUTBOX_RETRY_IN_MEMORY_MAX_AGE_MS)
              : def.maxAgeMs
          const withinAge =
            maxAgeMs === undefined || now() - head.createdAt <= maxAgeMs
          const canRetry =
            def.offlinePolicy !== 'online-only' &&
            isRetryable &&
            head.attempts < maxAttempts &&
            withinAge

          if (canRetry) {
            head.status = 'waiting-retry'
            persistDurableEntries()
            publish()
            if (currentOnline()) {
              const delayMs = computeRetryDelayMs(
                head.attempts,
                def.baseRetryDelayMs ?? DEFAULT_OUTBOX_BASE_RETRY_DELAY_MS,
                def.maxRetryDelayMs ?? DEFAULT_OUTBOX_MAX_RETRY_DELAY_MS,
                random,
              )
              head.retryTimer = setTimeout(() => {
                head.retryTimer = null
                if (
                  disposed ||
                  runEpoch !== ownerEpoch ||
                  head.status !== 'waiting-retry'
                ) {
                  return
                }
                head.status = 'pending'
                publish()
                void drainLane(head.queueKey)
              }, delayMs)
            }
            break
          }

          rollbackEntryPatches(head)
          if (def.offlinePolicy === 'queue-durable') {
            head.status = 'failed'
            persistDurableEntries()
          } else {
            removeEntry(head.id)
          }
          rejectWaiters(head, caught)
          publish()
        }
      }
    } finally {
      activeLanes.delete(queueKey)
    }
  }

  const resumeWaitingEntries = (cancelBackoff = false): void => {
    if (disposed || !currentOnline()) return
    const lanes = new Set<string>()
    for (const entry of entries) {
      if (
        entry.status === 'waiting-retry' &&
        (cancelBackoff || entry.retryTimer === null)
      ) {
        clearEntryTimer(entry)
        entry.status = 'pending'
      }
      if (entry.status === 'pending') {
        lanes.add(entry.queueKey)
      }
    }
    publish()
    for (const lane of lanes) {
      void drainLane(lane)
    }
  }

  const stopOnlineSubscription =
    options.subscribeOnline?.(nextOnline => {
      outbox.setOnline(nextOnline)
    }) ?? null

  const resetAllInMemory = (reason: Error): void => {
    ownerEpoch += 1
    activeLanes.clear()
    for (const entry of entries.splice(0)) {
      clearEntryTimer(entry)
      rollbackEntryPatches(entry)
      rejectWaiters(entry, reason)
    }
    hydrated = storage === undefined
    publish()
  }

  const stopStorageSubscription =
    storage?.subscribeChanges?.(event => {
      if (event.type === 'owner-purged' && event.ownerKey === ownerKey) {
        resetAllInMemory(new Error('Owner sync state purged in another tab.'))
      }
    }) ?? null

  const outbox: MutationOutbox = {
    getSnapshot: () => snapshot,

    getServerSnapshot: () => SERVER_EMPTY_OUTBOX_SNAPSHOT,

    subscribe(listener: () => void): () => void {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },

    registerDefinition<TInput, TResult>(
      definition: MutationDefinition<TInput, TResult>,
    ): void {
      definitionsByKind.set(
        definition.kind,
        definition as MutationDefinition<unknown, unknown>,
      )
    },

    enqueue<TInput, TResult>(
      definition: MutationDefinition<TInput, TResult>,
      input: TInput,
    ): EnqueuedMutationHandle<TResult> {
      const typedDef = definition as MutationDefinition<unknown, unknown>
      definitionsByKind.set(typedDef.kind, typedDef)

      const mutationId = createSyncSenderId()
      const idempotencyKey = generateIdempotencyKey()
      const createdAt = now()

      if (disposed) {
        return {
          mutationId,
          idempotencyKey,
          completion: Promise.reject(
            new Error('Mutation outbox has been disposed.'),
          ),
        }
      }

      if (typedDef.offlinePolicy === 'online-only' && !currentOnline()) {
        return {
          mutationId,
          idempotencyKey,
          completion: Promise.reject(new OfflineMutationRefusedError()),
        }
      }

      const patches = [
        ...(typedDef.buildOptimistic?.(input, { mutationId, now: createdAt }) ??
          []),
      ]
      for (const patch of patches) {
        patch.apply(mutationId)
      }

      const queueKey = typedDef.queueKey
        ? typedDef.queueKey(input)
        : mutationId

      const entry: InternalOutboxEntry = {
        id: mutationId,
        kind: typedDef.kind,
        queueKey,
        idempotencyKey,
        input,
        definition: typedDef,
        createdAt,
        attempts: 0,
        lastError: null,
        status: 'pending',
        patches,
        waiters: [],
        retryTimer: null,
      }

      const activePendingCount = entries.filter(
        item => item.status !== 'failed',
      ).length
      if (activePendingCount >= maxPendingEntries) {
        rollbackEntryPatches(entry)
        return {
          mutationId,
          idempotencyKey,
          completion: Promise.reject(
            new Error(
              `Mutation outbox limit (${maxPendingEntries}) exceeded.`,
            ),
          ),
        }
      }

      if (typedDef.offlinePolicy === 'queue-durable') {
        const byteSize = utf8ByteLength(
          EJSON.stringify(toPersistedMutation(entry)),
        )
        if (byteSize > maxEntryBytes) {
          rollbackEntryPatches(entry)
          return {
            mutationId,
            idempotencyKey,
            completion: Promise.reject(
              new Error(
                `Mutation "${typedDef.kind}" exceeds maxEntryBytes (${maxEntryBytes}).`,
              ),
            ),
          }
        }
      }

      let resolve!: (value: TResult) => void
      let reject!: (reason?: unknown) => void
      const completion = new Promise<TResult>((accept, fail) => {
        resolve = accept
        reject = fail
      })
      entry.waiters.push({
        resolve: value => resolve(value as TResult),
        reject,
      })

      entries.push(entry)
      persistDurableEntries()
      publish()
      void drainLane(entry.queueKey)

      return { mutationId, idempotencyKey, completion }
    },

    async hydrate(): Promise<void> {
      if (disposed) return
      if (!storage) {
        if (!hydrated) {
          hydrated = true
          publish()
        }
        return
      }
      const targetOwner = ownerKey
      const startEpoch = ownerEpoch
      try {
        const persisted = await storage.readOutbox(targetOwner)
        if (disposed || startEpoch !== ownerEpoch || targetOwner !== ownerKey) {
          return
        }
        hydrated = true
        const loadedIds = new Set(entries.map(item => item.id))
        const lanesToDrain = new Set<string>()
        const deadLetters: OutboxEntrySummary[] = []
        let droppedDeadLetters = false

        for (const record of persisted) {
          if (loadedIds.has(record.id)) continue
          const def = definitionsByKind.get(record.kind) ?? null
          if (def === null) {
            droppedDeadLetters = true
            deadLetters.push({
              id: record.id,
              kind: record.kind,
              queueKey: record.queueKey,
              idempotencyKey: record.idempotencyKey,
              offlinePolicy: 'queue-durable',
              status: 'failed',
              attempts: record.attempts,
              createdAt: record.createdAt,
              lastError: 'No handler registered for persisted mutation kind.',
            })
            continue
          }
          const patches = [
            ...(def.buildOptimistic?.(record.input, {
              mutationId: record.id,
              now: record.createdAt,
            }) ?? []),
          ]
          for (const patch of patches) {
            patch.apply(record.id)
          }
          const hydratedEntry: InternalOutboxEntry = {
            id: record.id,
            kind: record.kind,
            queueKey: record.queueKey,
            idempotencyKey: record.idempotencyKey,
            input: record.input,
            definition: def,
            createdAt: record.createdAt,
            attempts: record.attempts,
            lastError: record.lastError,
            status: 'pending',
            patches,
            waiters: [],
            retryTimer: null,
          }
          entries.push(hydratedEntry)
          lanesToDrain.add(hydratedEntry.queueKey)
        }

        if (droppedDeadLetters) {
          persistDurableEntries()
          for (const item of deadLetters) {
            options.onDeadLetter?.(item)
          }
        }
        publish()
        if (currentOnline()) {
          for (const lane of lanesToDrain) {
            void drainLane(lane)
          }
        }
      } catch {
        if (!disposed && startEpoch === ownerEpoch && targetOwner === ownerKey) {
          hydrated = true
          publish()
        }
      }
    },

    async flush(): Promise<void> {
      if (disposed || !currentOnline()) return
      const lanes = new Set<string>()
      for (const entry of entries) {
        if (entry.status === 'waiting-retry') {
          clearEntryTimer(entry)
          entry.status = 'pending'
        }
        if (entry.status === 'pending') {
          lanes.add(entry.queueKey)
        }
      }
      publish()
      await Promise.all(Array.from(lanes, lane => drainLane(lane)))
    },

    async retry(mutationId: string): Promise<void> {
      if (disposed) return
      const entry = entries.find(item => item.id === mutationId)
      if (!entry || entry.status === 'in-flight') return
      clearEntryTimer(entry)
      if (entry.status === 'failed' && entry.definition) {
        for (const patch of entry.patches) {
          patch.apply(entry.id)
        }
      }
      entry.status = 'pending'
      entry.attempts = 0
      entry.lastError = null
      persistDurableEntries()
      publish()
      await drainLane(entry.queueKey)
    },

    async discard(mutationId: string): Promise<void> {
      if (disposed) return
      const entry = removeEntry(mutationId)
      if (!entry) return
      rollbackEntryPatches(entry)
      rejectWaiters(entry, new Error('Mutation discarded by user.'))
      persistDurableEntries()
      publish()
      void drainLane(entry.queueKey)
    },

    setOnline(nextOnline: boolean): void {
      if (disposed) return
      const wasOffline = !online
      const changed = online !== nextOnline
      online = nextOnline
      if (changed) publish()
      if (nextOnline) {
        resumeWaitingEntries(wasOffline)
      }
    },

    async setOwnerKey(nextOwnerKey: string): Promise<void> {
      if (disposed || nextOwnerKey === ownerKey) return
      ownerKey = nextOwnerKey
      resetAllInMemory(new Error('Active session owner changed.'))
    },

    async purgeOwner(targetOwnerKey: string): Promise<void> {
      if (targetOwnerKey === ownerKey) {
        resetAllInMemory(new Error('Owner sync state purged.'))
      }
      if (storage) {
        await storage.purgeOwner(targetOwnerKey)
      }
    },

    dispose(): void {
      if (disposed) return
      disposed = true
      stopOnlineSubscription?.()
      stopStorageSubscription?.()
      resetAllInMemory(new Error('Mutation outbox disposed.'))
      listeners.clear()
    },
  }

  return outbox
}
