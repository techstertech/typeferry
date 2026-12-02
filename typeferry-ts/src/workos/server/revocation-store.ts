import type { WorkOSRevocationStore } from './types'

const DEFAULT_MAX_ENTRIES = 10_000

/**
 * Configuration for `InMemoryWorkOSRevocationStore`.
 */
export interface InMemoryWorkOSRevocationStoreOptions {
  /** Maximum entries retained per internal map before evicting the oldest. Default: `10_000`. */
  readonly maxEntries?: number
  /** Clock override in milliseconds for deterministic tests. Default: `Date.now`. */
  readonly now?: () => number
}

interface OrgInvalidationEntry {
  readonly invalidatedAtMs: number
  readonly expiresAtMs: number
}

/**
 * Default bounded in-memory TTL store tracking revoked WorkOS sessions and
 * invalidated organization memberships for single-instance servers.
 * Multi-instance deployments should inject a Redis-backed `WorkOSRevocationStore`.
 */
export class InMemoryWorkOSRevocationStore implements WorkOSRevocationStore {
  private readonly maxEntries: number
  private readonly now: () => number
  private readonly revokedSessions = new Map<string, number>()
  private readonly orgInvalidations = new Map<string, OrgInvalidationEntry>()

  constructor(options: InMemoryWorkOSRevocationStoreOptions = {}) {
    const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES

    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
      throw new Error('Revocation store maxEntries must be a positive integer')
    }

    this.maxEntries = maxEntries
    this.now = options.now ?? Date.now
  }

  markSessionRevoked(sessionId: string, ttlMs: number): void {
    if (!sessionId || !Number.isFinite(ttlMs) || ttlMs <= 0) return

    const nowMs = this.now()
    const expiresAtMs = nowMs + ttlMs

    this.revokedSessions.delete(sessionId)
    this.evictExpiredSessions(nowMs)
    this.enforceCapacity(this.revokedSessions)
    this.revokedSessions.set(sessionId, expiresAtMs)
  }

  isSessionRevoked(sessionId: string): boolean {
    if (!sessionId) return false

    const expiresAtMs = this.revokedSessions.get(sessionId)
    if (expiresAtMs === undefined) return false

    if (expiresAtMs <= this.now()) {
      this.revokedSessions.delete(sessionId)
      return false
    }

    return true
  }

  markOrgMemberInvalidated(
    userId: string,
    organizationId: string,
    invalidatedAtMs: number,
    ttlMs: number,
  ): void {
    if (
      !userId ||
      !organizationId ||
      !Number.isFinite(invalidatedAtMs) ||
      !Number.isFinite(ttlMs) ||
      ttlMs <= 0
    ) {
      return
    }

    const nowMs = this.now()
    const key = this.orgMemberKey(userId, organizationId)
    const existing = this.orgInvalidations.get(key)
    const effectiveInvalidatedAtMs =
      existing && existing.expiresAtMs > nowMs
        ? Math.max(existing.invalidatedAtMs, invalidatedAtMs)
        : invalidatedAtMs
    const expiresAtMs = Math.max(
      nowMs + ttlMs,
      existing && existing.expiresAtMs > nowMs ? existing.expiresAtMs : 0,
    )

    this.orgInvalidations.delete(key)
    this.evictExpiredOrgInvalidations(nowMs)
    this.enforceCapacity(this.orgInvalidations)
    this.orgInvalidations.set(key, {
      invalidatedAtMs: effectiveInvalidatedAtMs,
      expiresAtMs,
    })
  }

  getOrgMemberInvalidatedAt(
    userId: string,
    organizationId: string,
  ): number | null {
    if (!userId || !organizationId) return null

    const key = this.orgMemberKey(userId, organizationId)
    const entry = this.orgInvalidations.get(key)
    if (!entry) return null

    if (entry.expiresAtMs <= this.now()) {
      this.orgInvalidations.delete(key)
      return null
    }

    return entry.invalidatedAtMs
  }

  private orgMemberKey(userId: string, organizationId: string): string {
    return `${userId.length}:${userId}|${organizationId}`
  }

  private evictExpiredSessions(nowMs: number): void {
    if (this.revokedSessions.size < this.maxEntries) return

    for (const [key, expiresAtMs] of this.revokedSessions) {
      if (expiresAtMs <= nowMs) this.revokedSessions.delete(key)
    }
  }

  private evictExpiredOrgInvalidations(nowMs: number): void {
    if (this.orgInvalidations.size < this.maxEntries) return

    for (const [key, entry] of this.orgInvalidations) {
      if (entry.expiresAtMs <= nowMs) this.orgInvalidations.delete(key)
    }
  }

  private enforceCapacity<TValue>(map: Map<string, TValue>): void {
    while (map.size >= this.maxEntries) {
      const oldest = map.keys().next()
      if (oldest.done) break
      map.delete(oldest.value)
    }
  }
}
