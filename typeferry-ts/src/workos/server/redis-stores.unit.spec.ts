import { describe, expect, it, vi } from 'vitest'

import {
  normalizeWorkOSRedisUrl,
  RedisWorkOSRevocationStore,
  RedisWorkOSWebSocketTicketStore,
} from './redis-stores'
import type { WorkOSRedisLike, WorkOSWebSocketTicketRecord } from './types'

class MemoryRedisStub implements WorkOSRedisLike {
  readonly data = new Map<string, { value: string; expiresAt: number }>()
  private nowMs = 1_000_000

  advance(ms: number): void {
    this.nowMs += ms
  }

  private readRaw(key: string): string | null {
    const entry = this.data.get(key)
    if (!entry) return null
    if (entry.expiresAt <= this.nowMs) {
      this.data.delete(key)
      return null
    }
    return entry.value
  }

  async get(key: string): Promise<string | null> {
    return this.readRaw(key)
  }

  async set(
    key: string,
    value: string,
    options?: { readonly PX?: number },
  ): Promise<string> {
    const ttl = options?.PX ?? 60_000
    this.data.set(key, { value, expiresAt: this.nowMs + ttl })
    return 'OK'
  }

  async getDel(key: string): Promise<string | null> {
    const val = this.readRaw(key)
    this.data.delete(key)
    return val
  }

  async del(key: string | string[]): Promise<number> {
    const keys = Array.isArray(key) ? key : [key]
    let removed = 0
    for (const k of keys) {
      if (this.data.delete(k)) removed += 1
    }
    return removed
  }
}

function sampleTicket(issuedAtMs: number): WorkOSWebSocketTicketRecord {
  return {
    workosUser: {
      _id: 'user_1',
      id: 'user_1',
      email: 'pm@acme.example',
      emailVerified: true,
      firstName: 'Pat',
      lastName: null,
      profilePictureUrl: null,
    },
    sessionId: 'sess_1',
    organizationId: 'org_a',
    role: 'admin',
    roles: ['admin'],
    permissions: ['leases:write'],
    issuedAtMs,
  }
}

describe('WorkOS Redis stores', () => {
  it('normalizes valkey:// and valkeys:// URLs identically to RedisTransport', () => {
    expect(normalizeWorkOSRedisUrl('valkey://user:pass@cache.internal:6379/2')).toBe(
      'redis://user:pass@cache.internal:6379/2',
    )
    expect(normalizeWorkOSRedisUrl('VALKEYS://cache.internal:6380')).toBe(
      'rediss://cache.internal:6380',
    )
    expect(normalizeWorkOSRedisUrl('redis://127.0.0.1:6379')).toBe(
      'redis://127.0.0.1:6379',
    )
  })

  it('tracks session revocations and monotonic org invalidations with TTL', async () => {
    const redis = new MemoryRedisStub()
    const store = new RedisWorkOSRevocationStore(redis, { keyPrefix: 'app:' })

    await store.markSessionRevoked('sess_1', 5_000)
    expect(await store.isSessionRevoked('sess_1')).toBe(true)

    redis.advance(5_000)
    expect(await store.isSessionRevoked('sess_1')).toBe(false)

    await store.markOrgMemberInvalidated('user_1', 'org_a', 2_000, 10_000)
    await store.markOrgMemberInvalidated('user_1', 'org_a', 1_500, 10_000)
    expect(await store.getOrgMemberInvalidatedAt('user_1', 'org_a')).toBe(2_000)

    await store.markOrgMemberInvalidated('user_1', 'org_a', 3_000, 10_000)
    expect(await store.getOrgMemberInvalidatedAt('user_1', 'org_a')).toBe(3_000)
  })

  it('propagates Redis read errors so plugin fails closed', async () => {
    const failingRedis: WorkOSRedisLike = {
      get: vi.fn(async () => {
        throw new Error('ECONNREFUSED')
      }),
      set: vi.fn(async () => 'OK'),
    }
    const store = new RedisWorkOSRevocationStore(failingRedis)

    await expect(store.isSessionRevoked('sess_1')).rejects.toThrow(
      'ECONNREFUSED',
    )
  })

  it('consumes WS tickets atomically via getDel, Lua eval fallback, and rejects malformed payloads', async () => {
    const redis = new MemoryRedisStub()
    const store = new RedisWorkOSWebSocketTicketStore(redis)
    const ticket = sampleTicket(1_000_000)

    await store.issue('hash_a', ticket, 30_000)
    expect(await store.consume('hash_a')).toEqual(ticket)
    expect(await store.consume('hash_a')).toBeNull()

    // Malformed payload is rejected and deleted.
    await redis.set('typeferry:workos:ws-ticket:bad', '{"not":"valid"}', {
      PX: 30_000,
    })
    expect(await store.consume('bad')).toBeNull()
    expect(await redis.get('typeferry:workos:ws-ticket:bad')).toBeNull()

    // Eval fallback when getDel is unavailable.
    const evalMock = vi.fn(async () => JSON.stringify(ticket))
    const evalStore = new RedisWorkOSWebSocketTicketStore({
      get: async () => null,
      set: async () => 'OK',
      eval: evalMock,
    })
    expect(await evalStore.consume('hash_eval')).toEqual(ticket)
    expect(evalMock).toHaveBeenCalledTimes(1)
  })

  it('strips unexpected or prototype properties and rejects malformed profile fields on consume', async () => {
    const redis = new MemoryRedisStub()
    const store = new RedisWorkOSWebSocketTicketStore(redis)
    const ticket = sampleTicket(1_000_000)

    await redis.set(
      'typeferry:workos:ws-ticket:extra',
      `{"workosUser":{"_id":"user_1","id":"user_1","email":"pm@acme.example","emailVerified":true,"firstName":"Pat","lastName":null,"profilePictureUrl":null,"__proto__":{"polluted":true},"extraUserField":1},"sessionId":"sess_1","organizationId":"org_a","role":"admin","roles":["admin"],"permissions":["leases:write"],"issuedAtMs":1000000,"__proto__":{"polluted":true},"extraTopLevel":"ignored"}`,
      { PX: 30_000 },
    )

    const consumed = await store.consume('extra')
    expect(consumed).toEqual(ticket)
    expect(Object.hasOwn(consumed as object, 'extraTopLevel')).toBe(false)
    expect(Object.hasOwn(consumed as object, '__proto__')).toBe(false)
    expect(Object.hasOwn(consumed!.workosUser as object, 'extraUserField')).toBe(false)
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined()

    await redis.set(
      'typeferry:workos:ws-ticket:badprofile',
      JSON.stringify({
        ...ticket,
        workosUser: { ...ticket.workosUser, firstName: 123 },
      }),
      { PX: 30_000 },
    )
    expect(await store.consume('badprofile')).toBeNull()
  })

  it('fails closed at construction time when Redis client lacks getDel and eval', () => {
    expect(
      () =>
        new RedisWorkOSWebSocketTicketStore({
          get: async () => null,
          set: async () => 'OK',
          del: async () => 1,
        }),
    ).toThrow(/getDel\(\) or eval\(\)/)
  })
})
