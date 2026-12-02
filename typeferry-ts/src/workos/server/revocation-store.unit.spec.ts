import { describe, expect, it } from 'vitest'

import { InMemoryWorkOSRevocationStore } from './revocation-store'

describe('InMemoryWorkOSRevocationStore', () => {
  it('expires revoked session entries after TTL', () => {
    let now = 1_000_000
    const store = new InMemoryWorkOSRevocationStore({ now: () => now })

    store.markSessionRevoked('sess_1', 5_000)
    expect(store.isSessionRevoked('sess_1')).toBe(true)

    now += 4_999
    expect(store.isSessionRevoked('sess_1')).toBe(true)

    now += 1
    expect(store.isSessionRevoked('sess_1')).toBe(false)
  })

  it('tracks latest org-member invalidation timestamp and expires after TTL', () => {
    let now = 2_000_000
    const store = new InMemoryWorkOSRevocationStore({ now: () => now })

    store.markOrgMemberInvalidated('user_1', 'org_a', 2_000_000, 10_000)
    expect(store.getOrgMemberInvalidatedAt('user_1', 'org_a')).toBe(2_000_000)
    expect(store.getOrgMemberInvalidatedAt('user_1', 'org_b')).toBeNull()

    // Monotonic max: older out-of-order webhook must not regress timestamp.
    store.markOrgMemberInvalidated('user_1', 'org_a', 1_999_000, 10_000)
    expect(store.getOrgMemberInvalidatedAt('user_1', 'org_a')).toBe(2_000_000)

    // Newer invalidation advances timestamp.
    store.markOrgMemberInvalidated('user_1', 'org_a', 2_005_000, 10_000)
    expect(store.getOrgMemberInvalidatedAt('user_1', 'org_a')).toBe(2_005_000)

    now += 10_000
    expect(store.getOrgMemberInvalidatedAt('user_1', 'org_a')).toBeNull()
  })

  it('evicts oldest entries when maxEntries capacity is reached', () => {
    let now = 3_000_000
    const store = new InMemoryWorkOSRevocationStore({
      maxEntries: 2,
      now: () => now,
    })

    store.markSessionRevoked('sess_1', 60_000)
    now += 10
    store.markSessionRevoked('sess_2', 60_000)
    now += 10
    store.markSessionRevoked('sess_3', 60_000)

    expect(store.isSessionRevoked('sess_1')).toBe(false)
    expect(store.isSessionRevoked('sess_2')).toBe(true)
    expect(store.isSessionRevoked('sess_3')).toBe(true)
  })
})
