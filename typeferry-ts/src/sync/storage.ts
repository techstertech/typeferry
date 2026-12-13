import { EJSON } from '../ejson'
import {
  DEFAULT_SYNC_BROADCAST_CHANNEL,
  SYNC_RECORD_VERSION,
  type PersistedOutboxMutation,
  type StoredSyncRecord,
  type SyncBroadcastEvent,
  type SyncStorageAdapter,
} from './contracts'

/** Configuration options shared by memory and IndexedDB sync storage adapters. */
export interface SyncStorageOptions {
  readonly maxRecordBytes?: number | undefined
  readonly maxAgeMs?: number | undefined
  readonly broadcastChannelName?: string | null | undefined
  readonly now?: (() => number) | undefined
  readonly senderId?: string | undefined
}

const DEFAULT_MAX_RECORD_BYTES = 1024 * 1024

interface SerializedEnvelope<T> {
  readonly version: number
  readonly key: string
  readonly schemaVersion: number
  readonly updatedAt: number
  readonly payload: T
  readonly etag?: string | undefined
}

export function utf8ByteLength(value: string): number {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(value).byteLength
  }
  return value.length * 2
}

export function createSyncSenderId(): string {
  const randomUuid = globalThis.crypto?.randomUUID?.()
  if (typeof randomUuid === 'string' && randomUuid.length > 0) {
    return randomUuid
  }
  const bytes = new Uint8Array(16)
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes)
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256)
    }
  }
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
}

export function serializeSyncRecord<T>(
  record: StoredSyncRecord<T>,
  maxRecordBytes = DEFAULT_MAX_RECORD_BYTES,
): string {
  const envelope: SerializedEnvelope<T> = {
    version: SYNC_RECORD_VERSION,
    key: record.key,
    schemaVersion: record.schemaVersion,
    updatedAt: record.updatedAt,
    payload: record.payload,
    ...(record.etag === undefined ? {} : { etag: record.etag }),
  }
  const serialized = EJSON.stringify(envelope)
  if (utf8ByteLength(serialized) > maxRecordBytes) {
    throw new Error(
      `Sync record "${record.key}" exceeds maxRecordBytes (${maxRecordBytes}).`,
    )
  }
  return serialized
}

export function deserializeSyncRecord<T>(
  raw: string,
  expectedKey: string,
  maxAgeMs: number | undefined,
  now: () => number,
): StoredSyncRecord<T> | null {
  try {
    const parsed = EJSON.parse(raw) as Partial<SerializedEnvelope<T>> | null
    if (!parsed || typeof parsed !== 'object') return null
    if (parsed.version !== SYNC_RECORD_VERSION) return null
    if (parsed.key !== expectedKey) return null
    if (
      typeof parsed.schemaVersion !== 'number' ||
      !Number.isFinite(parsed.schemaVersion)
    ) {
      return null
    }
    if (
      typeof parsed.updatedAt !== 'number' ||
      !Number.isFinite(parsed.updatedAt)
    ) {
      return null
    }
    if (maxAgeMs !== undefined && now() - parsed.updatedAt > maxAgeMs) {
      return null
    }
    if (!('payload' in parsed)) return null
    return {
      version: SYNC_RECORD_VERSION,
      key: parsed.key,
      schemaVersion: parsed.schemaVersion,
      updatedAt: parsed.updatedAt,
      payload: parsed.payload as T,
      ...(typeof parsed.etag === 'string' ? { etag: parsed.etag } : {}),
    }
  } catch {
    return null
  }
}

export function serializeOutboxEntries(
  entries: readonly PersistedOutboxMutation[],
): string {
  return EJSON.stringify(entries)
}

export function deserializeOutboxEntries(
  raw: string,
): readonly PersistedOutboxMutation[] | null {
  try {
    const parsed = EJSON.parse(raw)
    if (!Array.isArray(parsed)) return null
    const valid: PersistedOutboxMutation[] = []
    for (const item of parsed) {
      if (!item || typeof item !== 'object') return null
      const entry = item as Partial<PersistedOutboxMutation>
      if (
        typeof entry.id !== 'string' ||
        typeof entry.kind !== 'string' ||
        typeof entry.queueKey !== 'string' ||
        typeof entry.idempotencyKey !== 'string' ||
        typeof entry.createdAt !== 'number' ||
        typeof entry.attempts !== 'number'
      ) {
        return null
      }
      valid.push({
        id: entry.id,
        kind: entry.kind,
        queueKey: entry.queueKey,
        idempotencyKey: entry.idempotencyKey,
        input: entry.input,
        createdAt: entry.createdAt,
        attempts: entry.attempts,
        lastError: typeof entry.lastError === 'string' ? entry.lastError : null,
        status:
          entry.status === 'in-flight' ||
          entry.status === 'waiting-retry' ||
          entry.status === 'failed'
            ? entry.status
            : 'pending',
      })
    }
    return valid
  } catch {
    return null
  }
}

/** Helper managing optional cross-tab `BroadcastChannel` delivery. */
export class SyncBroadcaster {
  private readonly listeners = new Set<(event: SyncBroadcastEvent) => void>()
  private readonly channel: BroadcastChannel | null
  readonly senderId: string

  constructor(channelName: string | null, senderId: string) {
    this.senderId = senderId
    if (
      channelName !== null &&
      typeof BroadcastChannel !== 'undefined'
    ) {
      const channel = new BroadcastChannel(channelName)
      channel.addEventListener('message', messageEvent => {
        const data = messageEvent.data as Partial<SyncBroadcastEvent> | null
        if (!data || typeof data !== 'object') return
        if (data.senderId === this.senderId) return
        if (
          data.type === 'record-written' ||
          data.type === 'record-removed' ||
          data.type === 'outbox-updated' ||
          data.type === 'owner-purged'
        ) {
          for (const listener of this.listeners) {
            listener(data as SyncBroadcastEvent)
          }
        }
      })
      this.channel = channel
    } else {
      this.channel = null
    }
  }

  publish(event: SyncBroadcastEvent): void {
    try {
      this.channel?.postMessage(event)
    } catch {
      // Closed channels never block storage completion.
    }
  }

  subscribe(listener: (event: SyncBroadcastEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  dispose(): void {
    this.listeners.clear()
    try {
      this.channel?.close()
    } catch {
      // Ignore already-closed channel cleanup.
    }
  }
}

/**
 * In-memory EJSON-backed sync storage adapter used as a deterministic fallback
 * when IndexedDB is unavailable and in fast unit test environments.
 */
export function createMemorySyncStorage(
  options: SyncStorageOptions = {},
): SyncStorageAdapter {
  const maxRecordBytes = options.maxRecordBytes ?? DEFAULT_MAX_RECORD_BYTES
  const maxAgeMs = options.maxAgeMs
  const now = options.now ?? (() => Date.now())
  const senderId = options.senderId ?? createSyncSenderId()
  const broadcaster = new SyncBroadcaster(
    options.broadcastChannelName === undefined
      ? DEFAULT_SYNC_BROADCAST_CHANNEL
      : options.broadcastChannelName,
    senderId,
  )

  const recordsByOwner = new Map<string, Map<string, string>>()
  const outboxByOwner = new Map<string, string>()

  const getOwnerRecords = (ownerKey: string): Map<string, string> => {
    let ownerRecords = recordsByOwner.get(ownerKey)
    if (!ownerRecords) {
      ownerRecords = new Map<string, string>()
      recordsByOwner.set(ownerKey, ownerRecords)
    }
    return ownerRecords
  }

  const adapter: SyncStorageAdapter = {
    async readRecord<T>(
      ownerKey: string,
      key: string,
    ): Promise<StoredSyncRecord<T> | null> {
      const ownerRecords = recordsByOwner.get(ownerKey)
      if (!ownerRecords) return null
      const serialized = ownerRecords.get(key)
      if (serialized === undefined) return null
      const decoded = deserializeSyncRecord<T>(serialized, key, maxAgeMs, now)
      if (decoded === null) {
        ownerRecords.delete(key)
        return null
      }
      return decoded
    },

    async writeRecord<T>(
      ownerKey: string,
      record: StoredSyncRecord<T>,
    ): Promise<void> {
      const serialized = serializeSyncRecord(record, maxRecordBytes)
      getOwnerRecords(ownerKey).set(record.key, serialized)
      broadcaster.publish({
        type: 'record-written',
        ownerKey,
        key: record.key,
        senderId,
      })
    },

    async removeRecord(ownerKey: string, key: string): Promise<void> {
      recordsByOwner.get(ownerKey)?.delete(key)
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
      const raw = outboxByOwner.get(ownerKey)
      if (raw === undefined) return []
      const decoded = deserializeOutboxEntries(raw)
      if (decoded === null) {
        outboxByOwner.delete(ownerKey)
        return []
      }
      return decoded
    },

    async writeOutbox(
      ownerKey: string,
      entries: readonly PersistedOutboxMutation[],
    ): Promise<void> {
      if (entries.length === 0) {
        outboxByOwner.delete(ownerKey)
      } else {
        outboxByOwner.set(ownerKey, serializeOutboxEntries(entries))
      }
      broadcaster.publish({
        type: 'outbox-updated',
        ownerKey,
        senderId,
      })
    },

    async purgeOwner(ownerKey: string): Promise<void> {
      recordsByOwner.delete(ownerKey)
      outboxByOwner.delete(ownerKey)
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
      recordsByOwner.clear()
      outboxByOwner.clear()
      broadcaster.dispose()
    },
  }

  return adapter
}
