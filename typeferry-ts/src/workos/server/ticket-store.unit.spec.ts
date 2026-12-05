import { describe, expect, it } from 'vitest'

import { InMemoryWorkOSWebSocketTicketStore } from './ticket-store'
import type { WorkOSWebSocketTicketRecord } from './types'

function sampleRecord(issuedAtMs: number): WorkOSWebSocketTicketRecord {
  return {
    workosUser: {
      _id: 'user_1',
      id: 'user_1',
      email: 'user@example.test',
      emailVerified: true,
      firstName: null,
      lastName: null,
      profilePictureUrl: null,
    },
    sessionId: 'sess_1',
    organizationId: 'org_1',
    role: 'member',
    roles: ['member'],
    permissions: ['read'],
    issuedAtMs,
  }
}

describe('InMemoryWorkOSWebSocketTicketStore', () => {
  it('consumes a ticket exactly once and rejects expired tickets', () => {
    let now = 1_000_000
    const store = new InMemoryWorkOSWebSocketTicketStore({ now: () => now })
    const rec = sampleRecord(now)

    store.issue('hash_1', rec, 30_000)
    expect(store.consume('hash_1')).toEqual(rec)
    expect(store.consume('hash_1')).toBeNull()

    store.issue('hash_2', rec, 5_000)
    now += 5_000
    expect(store.consume('hash_2')).toBeNull()
  })

  it('evicts oldest entries when maxEntries capacity is reached', () => {
    let now = 2_000_000
    const store = new InMemoryWorkOSWebSocketTicketStore({
      maxEntries: 2,
      now: () => now,
    })

    store.issue('h1', sampleRecord(now), 30_000)
    now += 10
    store.issue('h2', sampleRecord(now), 30_000)
    now += 10
    store.issue('h3', sampleRecord(now), 30_000)

    expect(store.consume('h1')).toBeNull()
    expect(store.consume('h2')).not.toBeNull()
    expect(store.consume('h3')).not.toBeNull()
  })
})
