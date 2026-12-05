import type {
  WorkOSWebSocketTicketRecord,
  WorkOSWebSocketTicketStore,
} from './types'

const DEFAULT_MAX_ENTRIES = 10_000

/**
 * Configuration for `InMemoryWorkOSWebSocketTicketStore`.
 */
export interface InMemoryWorkOSWebSocketTicketStoreOptions {
  /** Maximum ticket entries held concurrently before evicting oldest. Default: `10_000`. */
  readonly maxEntries?: number
  /** Clock override in milliseconds for deterministic tests. Default: `Date.now`. */
  readonly now?: () => number
}

interface StoredTicketEntry {
  readonly record: WorkOSWebSocketTicketRecord
  readonly expiresAtMs: number
}

/**
 * Default bounded single-use in-memory store for WebSocket handshake tickets.
 * Multi-instance deployments should inject `RedisWorkOSWebSocketTicketStore`.
 */
export class InMemoryWorkOSWebSocketTicketStore
  implements WorkOSWebSocketTicketStore
{
  private readonly maxEntries: number
  private readonly now: () => number
  private readonly entries = new Map<string, StoredTicketEntry>()

  constructor(options: InMemoryWorkOSWebSocketTicketStoreOptions = {}) {
    const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES

    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
      throw new Error('Ticket store maxEntries must be a positive integer')
    }

    this.maxEntries = maxEntries
    this.now = options.now ?? Date.now
  }

  issue(
    ticketHash: string,
    record: WorkOSWebSocketTicketRecord,
    ttlMs: number,
  ): void {
    if (!ticketHash || !Number.isFinite(ttlMs) || ttlMs <= 0) return

    const nowMs = this.now()
    const expiresAtMs = nowMs + ttlMs

    this.entries.delete(ticketHash)
    this.evictExpired(nowMs)
    this.enforceCapacity()
    this.entries.set(ticketHash, { record, expiresAtMs })
  }

  consume(ticketHash: string): WorkOSWebSocketTicketRecord | null {
    if (!ticketHash) return null

    const entry = this.entries.get(ticketHash)
    if (!entry) return null

    // Single-use: delete immediately regardless of expiry.
    this.entries.delete(ticketHash)

    if (entry.expiresAtMs <= this.now()) {
      return null
    }

    return entry.record
  }

  private evictExpired(nowMs: number): void {
    if (this.entries.size < this.maxEntries) return

    for (const [key, entry] of this.entries) {
      if (entry.expiresAtMs <= nowMs) this.entries.delete(key)
    }
  }

  private enforceCapacity(): void {
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next()
      if (oldest.done) break
      this.entries.delete(oldest.value)
    }
  }
}
