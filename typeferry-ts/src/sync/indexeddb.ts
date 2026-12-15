import {
  createMemorySyncStorage,
  createSyncSenderId,
  deserializeOutboxEntries,
  deserializeSyncRecord,
  serializeOutboxEntries,
  serializeSyncRecord,
  SyncBroadcaster,
  type SyncStorageOptions,
} from './storage'
import {
  DEFAULT_SYNC_BROADCAST_CHANNEL,
  DEFAULT_SYNC_DB_NAME,
  type PersistedOutboxMutation,
  type StoredSyncRecord,
  type SyncBroadcastEvent,
  type SyncStorageAdapter,
} from './contracts'

const RESOURCES_STORE = 'resources'
const OUTBOX_STORE = 'outbox'
const OWNER_INDEX = 'byOwner'
const DB_VERSION = 1

interface IndexedDbResourceRow {
  readonly compositeKey: string
  readonly ownerKey: string
  readonly key: string
  readonly updatedAt: number
  readonly serialized: string
}

interface IndexedDbOutboxRow {
  readonly ownerKey: string
  readonly updatedAt: number
  readonly serialized: string
}

/** Configuration options for `createIndexedDbSyncStorage`. */
export interface IndexedDbSyncStorageOptions extends SyncStorageOptions {
  readonly dbName?: string | undefined
  readonly indexedDB?: IDBFactory | null | undefined
  readonly maxEntries?: number | undefined
}

function makeCompositeKey(ownerKey: string, key: string): string {
  return `${ownerKey}\0${key}`
}

function wrapRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.addEventListener('success', () => resolve(request.result), {
      once: true,
    })
    request.addEventListener(
      'error',
      () => reject(request.error ?? new Error('IndexedDB request failed')),
      { once: true },
    )
  })
}

function awaitTransaction(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.addEventListener('complete', () => resolve(), { once: true })
    tx.addEventListener(
      'error',
      () => reject(tx.error ?? new Error('IndexedDB transaction failed')),
      { once: true },
    )
    tx.addEventListener(
      'abort',
      () => reject(tx.error ?? new Error('IndexedDB transaction aborted')),
      { once: true },
    )
  })
}

function openSyncDatabase(
  factory: IDBFactory,
  dbName: string,
): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    let request: IDBOpenDBRequest
    try {
      request = factory.open(dbName, DB_VERSION)
    } catch (error) {
      reject(error)
      return
    }

    request.addEventListener(
      'upgradeneeded',
      () => {
        const db = request.result
        if (!db.objectStoreNames.contains(RESOURCES_STORE)) {
          const store = db.createObjectStore(RESOURCES_STORE, {
            keyPath: 'compositeKey',
          })
          store.createIndex(OWNER_INDEX, 'ownerKey', { unique: false })
        }
        if (!db.objectStoreNames.contains(OUTBOX_STORE)) {
          db.createObjectStore(OUTBOX_STORE, { keyPath: 'ownerKey' })
        }
      },
      { once: true },
    )

    request.addEventListener('success', () => resolve(request.result), {
      once: true,
    })
    request.addEventListener(
      'error',
      () => reject(request.error ?? new Error('Could not open IndexedDB')),
      { once: true },
    )
    request.addEventListener(
      'blocked',
      () => reject(new Error('IndexedDB open blocked by another connection')),
      { once: true },
    )
  })
}

async function pruneOwnerEntriesIfNeeded(
  store: IDBObjectStore,
  ownerKey: string,
  maxEntries: number | undefined,
): Promise<void> {
  if (maxEntries === undefined || maxEntries <= 0) return
  const index = store.index(OWNER_INDEX)
  const rows = await wrapRequest(
    index.getAll(IDBKeyRange.only(ownerKey)) as IDBRequest<
      IndexedDbResourceRow[]
    >,
  )
  if (rows.length <= maxEntries) return
  rows.sort((left, right) => left.updatedAt - right.updatedAt)
  const excess = rows.length - maxEntries
  for (let i = 0; i < excess; i += 1) {
    const stale = rows[i]
    if (stale) {
      store.delete(stale.compositeKey)
    }
  }
}

/**
 * Create an IndexedDB-backed sync storage adapter partitioned by `ownerKey`.
 * Automatically evicts corrupt or stale EJSON records and falls back gracefully
 * to `createMemorySyncStorage` when IndexedDB is unavailable or fails.
 */
export function createIndexedDbSyncStorage(
  options: IndexedDbSyncStorageOptions = {},
): SyncStorageAdapter {
  const dbName = options.dbName ?? DEFAULT_SYNC_DB_NAME
  const factory =
    options.indexedDB === undefined
      ? (globalThis.indexedDB ?? null)
      : options.indexedDB
  const maxEntries = options.maxEntries
  const maxRecordBytes = options.maxRecordBytes
  const maxAgeMs = options.maxAgeMs
  const now = options.now ?? (() => Date.now())
  const senderId = options.senderId ?? createSyncSenderId()
  const broadcastChannelName =
    options.broadcastChannelName === undefined
      ? DEFAULT_SYNC_BROADCAST_CHANNEL
      : options.broadcastChannelName

  if (factory === null) {
    return createMemorySyncStorage({
      maxRecordBytes,
      maxAgeMs,
      broadcastChannelName,
      now,
      senderId,
    })
  }

  const broadcaster = new SyncBroadcaster(broadcastChannelName, senderId)
  let fallback: SyncStorageAdapter | null = null
  let dbPromise: Promise<IDBDatabase> | null = null
  let disposed = false

  const getFallback = (): SyncStorageAdapter => {
    if (fallback === null) {
      fallback = createMemorySyncStorage({
        maxRecordBytes,
        maxAgeMs,
        broadcastChannelName: null,
        now,
        senderId,
      })
    }
    return fallback
  }

  const getDatabase = async (): Promise<IDBDatabase | null> => {
    if (disposed || fallback !== null) return null
    if (dbPromise === null) {
      dbPromise = openSyncDatabase(factory, dbName).then(db => {
        db.addEventListener(
          'versionchange',
          () => {
            try {
              db.close()
            } catch {
              // Ignore close errors during database upgrade/deletion.
            }
            if (!disposed) dbPromise = null
          },
          { once: true },
        )
        return db
      })
    }
    try {
      return await dbPromise
    } catch {
      dbPromise = null
      getFallback()
      return null
    }
  }

  const runWithFallback = async <TResult>(
    runIdb: (db: IDBDatabase) => Promise<TResult>,
    runMemory: (memory: SyncStorageAdapter) => Promise<TResult>,
  ): Promise<TResult> => {
    const db = await getDatabase()
    if (!db) {
      return runMemory(getFallback())
    }
    try {
      return await runIdb(db)
    } catch {
      try {
        db.close()
      } catch {
        // Ignore close errors while transitioning to memory fallback.
      }
      dbPromise = null
      return runMemory(getFallback())
    }
  }

  const adapter: SyncStorageAdapter = {
    async readRecord<T>(
      ownerKey: string,
      key: string,
    ): Promise<StoredSyncRecord<T> | null> {
      return runWithFallback(
        async db => {
          const compositeKey = makeCompositeKey(ownerKey, key)
          const tx = db.transaction(RESOURCES_STORE, 'readonly')
          const store = tx.objectStore(RESOURCES_STORE)
          const row = await wrapRequest(
            store.get(compositeKey) as IDBRequest<
              IndexedDbResourceRow | undefined
            >,
          )
          await awaitTransaction(tx)
          if (!row) return null
          const decoded = deserializeSyncRecord<T>(
            row.serialized,
            key,
            maxAgeMs,
            now,
          )
          if (decoded === null) {
            const evictTx = db.transaction(RESOURCES_STORE, 'readwrite')
            evictTx.objectStore(RESOURCES_STORE).delete(compositeKey)
            await awaitTransaction(evictTx)
            return null
          }
          return decoded
        },
        memory => memory.readRecord<T>(ownerKey, key),
      )
    },

    async writeRecord<T>(
      ownerKey: string,
      record: StoredSyncRecord<T>,
    ): Promise<void> {
      const serialized = serializeSyncRecord(record, maxRecordBytes)
      await runWithFallback(
        async db => {
          const tx = db.transaction(RESOURCES_STORE, 'readwrite')
          const store = tx.objectStore(RESOURCES_STORE)
          const row: IndexedDbResourceRow = {
            compositeKey: makeCompositeKey(ownerKey, record.key),
            ownerKey,
            key: record.key,
            updatedAt: record.updatedAt,
            serialized,
          }
          await wrapRequest(store.put(row))
          await pruneOwnerEntriesIfNeeded(store, ownerKey, maxEntries)
          await awaitTransaction(tx)
        },
        memory => memory.writeRecord(ownerKey, record),
      )
      broadcaster.publish({
        type: 'record-written',
        ownerKey,
        key: record.key,
        senderId,
      })
    },

    async removeRecord(ownerKey: string, key: string): Promise<void> {
      await runWithFallback(
        async db => {
          const tx = db.transaction(RESOURCES_STORE, 'readwrite')
          tx.objectStore(RESOURCES_STORE).delete(
            makeCompositeKey(ownerKey, key),
          )
          await awaitTransaction(tx)
        },
        memory => memory.removeRecord(ownerKey, key),
      )
      broadcaster.publish({
        type: 'record-removed',
        ownerKey,
        key,
        senderId,
      })
    },

    async readOutbox(
      ownerKey: string,
    ): Promise<readonly PersistedOutboxMutation[]> {
      return runWithFallback(
        async db => {
          const tx = db.transaction(OUTBOX_STORE, 'readonly')
          const row = await wrapRequest(
            tx.objectStore(OUTBOX_STORE).get(ownerKey) as IDBRequest<
              IndexedDbOutboxRow | undefined
            >,
          )
          await awaitTransaction(tx)
          if (!row) return []
          const decoded = deserializeOutboxEntries(row.serialized)
          if (decoded === null) {
            const evictTx = db.transaction(OUTBOX_STORE, 'readwrite')
            evictTx.objectStore(OUTBOX_STORE).delete(ownerKey)
            await awaitTransaction(evictTx)
            return []
          }
          return decoded
        },
        memory => memory.readOutbox(ownerKey),
      )
    },

    async writeOutbox(
      ownerKey: string,
      entries: readonly PersistedOutboxMutation[],
    ): Promise<void> {
      const serialized =
        entries.length > 0 ? serializeOutboxEntries(entries) : null
      await runWithFallback(
        async db => {
          const tx = db.transaction(OUTBOX_STORE, 'readwrite')
          const store = tx.objectStore(OUTBOX_STORE)
          if (serialized === null) {
            store.delete(ownerKey)
          } else {
            const row: IndexedDbOutboxRow = {
              ownerKey,
              updatedAt: now(),
              serialized,
            }
            store.put(row)
          }
          await awaitTransaction(tx)
        },
        memory => memory.writeOutbox(ownerKey, entries),
      )
      broadcaster.publish({
        type: 'outbox-updated',
        ownerKey,
        senderId,
      })
    },

    async purgeOwner(ownerKey: string): Promise<void> {
      if (fallback !== null) {
        await fallback.purgeOwner(ownerKey)
      } else {
        let db = dbPromise ? await dbPromise : null
        if (!db) {
          dbPromise = openSyncDatabase(factory, dbName)
          db = await dbPromise
        }
        const tx = db.transaction(
          [RESOURCES_STORE, OUTBOX_STORE],
          'readwrite',
        )
        const resourcesStore = tx.objectStore(RESOURCES_STORE)
        const index = resourcesStore.index(OWNER_INDEX)
        const keys = await wrapRequest(
          index.getAllKeys(IDBKeyRange.only(ownerKey)),
        )
        for (const compositeKey of keys) {
          resourcesStore.delete(compositeKey)
        }
        tx.objectStore(OUTBOX_STORE).delete(ownerKey)
        await awaitTransaction(tx)
      }
      broadcaster.publish({
        type: 'owner-purged',
        ownerKey,
        senderId,
      })
    },

    purgeNamespace(namespace: string): Promise<void> {
      return adapter.purgeOwner(namespace)
    },

    subscribeChanges(listener: (event: SyncBroadcastEvent) => void) {
      return broadcaster.subscribe(listener)
    },

    dispose(): void {
      if (disposed) return
      disposed = true
      broadcaster.dispose()
      fallback?.dispose?.()
      const openDb = dbPromise
      dbPromise = null
      if (openDb !== null) {
        void openDb.then(
          db => {
            try {
              db.close()
            } catch {
              // Best-effort close on disposal.
            }
          },
          () => {
            // Ignore failed opens on disposal.
          },
        )
      }
    },
  }

  return adapter
}
