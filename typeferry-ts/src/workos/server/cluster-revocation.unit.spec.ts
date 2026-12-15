import { describe, expect, it, vi } from 'vitest'

import { createWorkOSClusterRevocation } from './cluster-revocation'
import type { WorkOSRedisLike } from './types'

function createPubSubPair(): {
  readonly pubA: WorkOSRedisLike
  readonly subA: WorkOSRedisLike
  readonly pubB: WorkOSRedisLike
  readonly subB: WorkOSRedisLike
} {
  const subscribers = new Map<
    string,
    Set<(message: string, channel: string) => void>
  >()

  const makeClient = (): WorkOSRedisLike => ({
    get: async () => null,
    set: async () => 'OK',
    publish: async (channel, message) => {
      const listeners = subscribers.get(channel)
      if (!listeners) return 0
      for (const listener of listeners) {
        listener(message, channel)
      }
      return listeners.size
    },
    subscribe: async (channel, listener) => {
      let set = subscribers.get(channel)
      if (!set) {
        set = new Set()
        subscribers.set(channel, set)
      }
      set.add(listener)
    },
    unsubscribe: async channel => {
      if (channel) subscribers.delete(channel)
    },
  })

  return {
    pubA: makeClient(),
    subA: makeClient(),
    pubB: makeClient(),
    subB: makeClient(),
  }
}

describe('createWorkOSClusterRevocation', () => {
  it('propagates signed revocations to peers while ignoring self-echo and tampered frames', async () => {
    const { pubA, subA, pubB, subB } = createPubSubPair()
    const handlersA = {
      evictSession: vi.fn(() => 0),
      evictUser: vi.fn(() => 0),
      evictOrganizationMember: vi.fn(() => 0),
    }
    const handlersB = {
      evictSession: vi.fn(() => 1),
      evictUser: vi.fn(() => 1),
      evictOrganizationMember: vi.fn(() => 1),
    }

    const clusterA = createWorkOSClusterRevocation(
      { pub: pubA, sub: subA, signingSecret: 'cluster-secret-123' },
      handlersA,
    )
    const clusterB = createWorkOSClusterRevocation(
      { pub: pubB, sub: subB, signingSecret: 'cluster-secret-123' },
      handlersB,
    )

    await clusterA.start()
    await clusterB.start()

    await clusterA.publish({
      type: 'session.revoked',
      sessionId: 'sess_1',
      userId: 'user_1',
    })

    // Self-echo is ignored on instance A; instance B evicts the session.
    expect(handlersA.evictSession).not.toHaveBeenCalled()
    expect(handlersB.evictSession).toHaveBeenCalledWith('sess_1', 'user_1')

    await clusterA.publish({
      type: 'organization_membership.updated',
      userId: 'user_1',
      organizationId: 'org_acme',
    })
    expect(handlersB.evictOrganizationMember).toHaveBeenCalledWith(
      'user_1',
      'org_acme',
    )

    await clusterA.publish({
      type: 'user.evicted',
      userId: 'user_2',
    })
    expect(handlersB.evictUser).toHaveBeenCalledWith('user_2')

    // Forged unsigned/bad-signature frame is dropped.
    await pubA.publish?.(
      'typeferry:workos:revocation',
      JSON.stringify({
        instanceId: 'other-instance',
        event: { type: 'user.evicted', userId: 'user_victim' },
        sig: 'invalid-sig',
      }),
    )
    expect(handlersB.evictUser).toHaveBeenCalledTimes(1)

    await clusterA.stop()
    await clusterB.stop()
  })

  it('rejects empty or whitespace-only signingSecret while allowing undefined', () => {
    const { pubA, subA } = createPubSubPair()
    const handlers = {
      evictSession: vi.fn(() => 0),
      evictUser: vi.fn(() => 0),
      evictOrganizationMember: vi.fn(() => 0),
    }

    expect(() =>
      createWorkOSClusterRevocation({ pub: pubA, sub: subA }, handlers),
    ).not.toThrow()
    expect(() =>
      createWorkOSClusterRevocation(
        { pub: pubA, sub: subA, signingSecret: '' },
        handlers,
      ),
    ).toThrow(/signingSecret/i)
    expect(() =>
      createWorkOSClusterRevocation(
        { pub: pubA, sub: subA, signingSecret: '   ' },
        handlers,
      ),
    ).toThrow(/signingSecret/i)
  })

  it('recovers started flag when subscribe rejects and isolates throwing eviction handlers', async () => {
    const { pubA, subA } = createPubSubPair()
    let failFirst = true
    let listenerRef: ((msg: string, ch: string) => void) | undefined
    const flakySub: WorkOSRedisLike = {
      ...subA,
      subscribe: async (channel, listener) => {
        if (failFirst) {
          failFirst = false
          throw new Error('transient redis subscribe failure')
        }
        listenerRef = listener
        await subA.subscribe?.(channel, listener)
      },
    }

    const cluster = createWorkOSClusterRevocation(
      { pub: pubA, sub: flakySub },
      {
        evictSession: () => {
          throw new Error('handler failure')
        },
        evictUser: () => 0,
        evictOrganizationMember: () => 0,
      },
    )

    await expect(cluster.start()).rejects.toThrow('transient redis subscribe failure')
    await expect(cluster.start()).resolves.toBeUndefined()

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(() =>
      listenerRef?.(
        JSON.stringify({
          instanceId: 'peer-1',
          event: { type: 'session.revoked', sessionId: 's1' },
        }),
        'typeferry:workos:revocation',
      ),
    ).not.toThrow()
    expect(errSpy).toHaveBeenCalled()
    errSpy.mockRestore()
    await cluster.stop()
  })
})
