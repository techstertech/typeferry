import { normalizeRedisUrl } from '../../server/transports/redis-transport'
import type {
  WorkOSRedisLike,
  WorkOSRevocationStore,
  WorkOSWebSocketTicketRecord,
  WorkOSWebSocketTicketStore,
} from './types'

const DEFAULT_KEY_PREFIX = 'typeferry:workos:'

const MONOTONIC_MAX_SCRIPT = `
local current = tonumber(redis.call('GET', KEYS[1]))
local nextTs = tonumber(ARGV[1])
local ttlMs = tonumber(ARGV[2])
if current and current > nextTs then
  nextTs = current
end
local currentPttl = redis.call('PTTL', KEYS[1])
if currentPttl and currentPttl > ttlMs then
  ttlMs = currentPttl
end
redis.call('SET', KEYS[1], tostring(nextTs), 'PX', tostring(ttlMs))
return tostring(nextTs)
`

const ATOMIC_GET_DEL_SCRIPT = `
local val = redis.call('GET', KEYS[1])
if val then
  redis.call('DEL', KEYS[1])
end
return val
`

/**
 * Normalizes `valkey://` and `valkeys://` URLs to `redis://` and `rediss://`
 * for `node-redis` clients, matching TypeFerry's `RedisTransport`.
 */
export function normalizeWorkOSRedisUrl(url: string): string {
  return normalizeRedisUrl(url)
}

function resolveKeyPrefix(prefix?: string): string {
  if (prefix === undefined) return DEFAULT_KEY_PREFIX
  if (typeof prefix !== 'string' || prefix.trim().length === 0) {
    throw new Error('WorkOS Redis keyPrefix must be a non-empty string')
  }
  return prefix
}

function toRedisTtlMs(ttlMs: number): number {
  return Math.max(1, Math.ceil(ttlMs))
}

function encodeOrgMemberKey(userId: string, organizationId: string): string {
  return `${userId.length}:${userId}|${organizationId}`
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isStringArray(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) && value.every(item => typeof item === 'string')
  )
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string'
}

function parseTicketRecord(raw: string): WorkOSWebSocketTicketRecord | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }

  if (!isObjectRecord(parsed)) return null

  const rawUser = parsed.workosUser
  if (!isObjectRecord(rawUser)) return null
  if (
    typeof rawUser.id !== 'string' ||
    typeof rawUser._id !== 'string' ||
    typeof rawUser.email !== 'string' ||
    typeof rawUser.emailVerified !== 'boolean' ||
    !isNullableString(rawUser.firstName) ||
    !isNullableString(rawUser.lastName) ||
    !isNullableString(rawUser.profilePictureUrl)
  ) {
    return null
  }

  if (typeof parsed.sessionId !== 'string' || parsed.sessionId.length === 0) {
    return null
  }
  if (
    parsed.organizationId !== null &&
    typeof parsed.organizationId !== 'string'
  ) {
    return null
  }
  if (parsed.role !== null && typeof parsed.role !== 'string') {
    return null
  }
  if (!isStringArray(parsed.roles) || !isStringArray(parsed.permissions)) {
    return null
  }
  if (
    typeof parsed.issuedAtMs !== 'number' ||
    !Number.isFinite(parsed.issuedAtMs)
  ) {
    return null
  }

  let impersonator: WorkOSWebSocketTicketRecord['impersonator']
  if (parsed.impersonator !== undefined) {
    if (!isObjectRecord(parsed.impersonator)) return null
    if (
      typeof parsed.impersonator.email !== 'string' ||
      !isNullableString(parsed.impersonator.reason)
    ) {
      return null
    }
    impersonator = {
      email: parsed.impersonator.email,
      reason: parsed.impersonator.reason,
    }
  }

  return {
    workosUser: {
      _id: rawUser._id,
      id: rawUser.id,
      email: rawUser.email,
      emailVerified: rawUser.emailVerified,
      firstName: rawUser.firstName,
      lastName: rawUser.lastName,
      profilePictureUrl: rawUser.profilePictureUrl,
    },
    sessionId: parsed.sessionId,
    organizationId: parsed.organizationId,
    role: parsed.role,
    roles: [...parsed.roles],
    permissions: [...parsed.permissions],
    ...(impersonator === undefined ? {} : { impersonator }),
    issuedAtMs: parsed.issuedAtMs,
  }
}

/**
 * Configuration for `RedisWorkOSRevocationStore` and `RedisWorkOSWebSocketTicketStore`.
 */
export interface RedisWorkOSStoreOptions {
  /** Key namespace prefix. Default: `'typeferry:workos:'`. */
  readonly keyPrefix?: string
}

/**
 * Redis-backed `WorkOSRevocationStore` using `PX` TTL keys so session revocations
 * and organization membership invalidations take effect across all server instances.
 */
export class RedisWorkOSRevocationStore implements WorkOSRevocationStore {
  private readonly client: WorkOSRedisLike
  private readonly keyPrefix: string

  constructor(client: WorkOSRedisLike, options: RedisWorkOSStoreOptions = {}) {
    this.client = client
    this.keyPrefix = resolveKeyPrefix(options.keyPrefix)
  }

  private sessionKey(sessionId: string): string {
    return `${this.keyPrefix}revoked:session:${sessionId}`
  }

  private orgKey(userId: string, organizationId: string): string {
    return `${this.keyPrefix}org-invalidated:${encodeOrgMemberKey(userId, organizationId)}`
  }

  async markSessionRevoked(sessionId: string, ttlMs: number): Promise<void> {
    if (!sessionId || !Number.isFinite(ttlMs) || ttlMs <= 0) return

    await this.client.set(this.sessionKey(sessionId), '1', {
      PX: toRedisTtlMs(ttlMs),
    })
  }

  async isSessionRevoked(sessionId: string): Promise<boolean> {
    if (!sessionId) return false

    const value = await this.client.get(this.sessionKey(sessionId))
    return value !== null
  }

  async markOrgMemberInvalidated(
    userId: string,
    organizationId: string,
    invalidatedAtMs: number,
    ttlMs: number,
  ): Promise<void> {
    if (
      !userId ||
      !organizationId ||
      !Number.isFinite(invalidatedAtMs) ||
      !Number.isFinite(ttlMs) ||
      ttlMs <= 0
    ) {
      return
    }

    const key = this.orgKey(userId, organizationId)
    const effectiveTtl = toRedisTtlMs(ttlMs)

    if (this.client.eval) {
      await this.client.eval(MONOTONIC_MAX_SCRIPT, {
        keys: [key],
        arguments: [String(invalidatedAtMs), String(effectiveTtl)],
      })
      return
    }

    const existingRaw = await this.client.get(key)
    const existing = existingRaw === null ? NaN : Number(existingRaw)
    const nextValue =
      Number.isFinite(existing) && existing > invalidatedAtMs
        ? existing
        : invalidatedAtMs

    await this.client.set(key, String(nextValue), { PX: effectiveTtl })
  }

  async getOrgMemberInvalidatedAt(
    userId: string,
    organizationId: string,
  ): Promise<number | null> {
    if (!userId || !organizationId) return null

    const raw = await this.client.get(this.orgKey(userId, organizationId))
    if (raw === null) return null

    const parsed = Number(raw)
    return Number.isFinite(parsed) ? parsed : null
  }
}

/**
 * Redis-backed single-use store for native WebSocket handshake tickets.
 * Consumes tickets atomically via `GETDEL` or Lua `GET` + `DEL`.
 */
export class RedisWorkOSWebSocketTicketStore
  implements WorkOSWebSocketTicketStore
{
  private readonly client: WorkOSRedisLike
  private readonly keyPrefix: string

  constructor(client: WorkOSRedisLike, options: RedisWorkOSStoreOptions = {}) {
    if (!client.getDel && !client.eval) {
      throw new Error(
        'RedisWorkOSWebSocketTicketStore requires a Redis client with getDel() or eval() for atomic ticket consumption',
      )
    }
    this.client = client
    this.keyPrefix = resolveKeyPrefix(options.keyPrefix)
  }

  private ticketKey(ticketHash: string): string {
    return `${this.keyPrefix}ws-ticket:${ticketHash}`
  }

  async issue(
    ticketHash: string,
    record: WorkOSWebSocketTicketRecord,
    ttlMs: number,
  ): Promise<void> {
    if (!ticketHash || !Number.isFinite(ttlMs) || ttlMs <= 0) return

    await this.client.set(
      this.ticketKey(ticketHash),
      JSON.stringify(record),
      { PX: toRedisTtlMs(ttlMs) },
    )
  }

  async consume(ticketHash: string): Promise<WorkOSWebSocketTicketRecord | null> {
    if (!ticketHash) return null

    const key = this.ticketKey(ticketHash)
    let raw: string | null = null

    if (this.client.getDel) {
      raw = await this.client.getDel(key)
    } else if (this.client.eval) {
      const result = await this.client.eval(ATOMIC_GET_DEL_SCRIPT, {
        keys: [key],
        arguments: [],
      })
      raw = typeof result === 'string' ? result : null
    }

    if (!raw) return null
    return parseTicketRecord(raw)
  }
}
