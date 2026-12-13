import { describe, expect, it, vi } from 'vitest'

const { createClientMock, storeMap } = vi.hoisted(() => {
  const storeMap = new Map<string, string>()

  const createClientMock = vi.fn((_opts?: unknown) => {
    let open = true
    return {
      connect: vi.fn().mockImplementation(async () => {
        open = true
      }),
      duplicate: () => ({
        connect: vi.fn().mockResolvedValue(undefined),
        pSubscribe: vi.fn().mockResolvedValue(undefined),
        isOpen: true,
        quit: vi.fn().mockResolvedValue(undefined),
      }),
      publish: vi.fn().mockResolvedValue(1),
      del: vi.fn().mockImplementation(async (keys: string | string[]) => {
        const list = Array.isArray(keys) ? keys : [keys]
        let removed = 0
        for (const key of list) {
          if (storeMap.delete(key)) removed += 1
        }
        return removed
      }),
      get: vi.fn().mockImplementation(async (key: string) => storeMap.get(key) ?? null),
      set: vi.fn().mockImplementation(async (key: string, value: string) => {
        storeMap.set(key, value)
        return 'OK'
      }),
      keys: vi.fn().mockImplementation(async (pattern: string) => {
        const prefix = pattern.endsWith('*') ? pattern.slice(0, -1) : pattern
        return Array.from(storeMap.keys()).filter(key =>
          pattern.endsWith('*') ? key.startsWith(prefix) : key === pattern,
        )
      }),
      sRem: vi.fn().mockResolvedValue(1),
      get isOpen() {
        return open
      },
      quit: vi.fn().mockImplementation(async () => {
        open = false
      }),
    }
  })

  return { createClientMock, storeMap }
})

vi.mock('./resp2-client', async importOriginal => {
  const actual = await importOriginal<typeof import('./resp2-client')>()
  return {
    ...actual,
    createResp2RedisClient: createClientMock,
  }
})

import { NO_CHANNEL, Presentation, ServerEvents } from '../../utils'
import { ClientNode } from '../client-node'
import { Server } from '../server'
import { ServerChannel } from '../server-channel'
import {
  RedisTransport,
  buildRedisEnvelope,
  parseRedisEnvelope,
} from './redis-transport'

// Cross-language publish, parse, and HMAC-SHA256 signing vectors are owned by
// `docs/conformance/specs/unit/redis-codec/*.ir.json`. This file retains
// TypeScript-specific edge cases and whitebox `server.channels` invariants.
describe('RedisTransport whitebox validation & bounded channel routing', () => {
  it('rejects non-string sig, non-object JSON, empty event, and defaults missing channel to NO_CHANNEL', () => {
    const wrongTypeSig = Presentation.encode({
      event: 'chat.message',
      channel: 'room-a',
      message: '{}',
      sig: 12345,
    })
    expect(parseRedisEnvelope(wrongTypeSig, 'cluster-secret')).toBeNull()
    expect(parseRedisEnvelope('[]')).toBeNull()
    expect(parseRedisEnvelope('{"event":"","message":"{}"}')).toBeNull()
    expect(parseRedisEnvelope('{"event":"e","message":"{}"}')).toEqual({
      event: 'e',
      channel: NO_CHANNEL,
      message: '{}',
    })
  })

  it('handles bad inbound messages safely and avoids growing server.channels on unknown channels', async () => {
    const server = new Server({
      globalInstance: false,
      host: '127.0.0.1',
      port: 0,
    })
    await server.isReady()
    const propagateSpy = vi
      .spyOn(ServerChannel.prototype, 'propagate')
      .mockImplementation(() => {})
    try {
      const transport = new RedisTransport(server, {
        signingSecret: 'secret-key',
      })

      expect(() => transport.handleIncomingMessage('{{{bad')).not.toThrow()
      expect(() =>
        transport.handleIncomingMessage(
          buildRedisEnvelope('ping', 'unregistered-room', '{"t":"event"}'),
        ),
      ).not.toThrow()
      expect(propagateSpy).not.toHaveBeenCalled()

      transport.handleIncomingMessage(
        buildRedisEnvelope(
          'ping',
          'unregistered-room',
          '{"t":"event"}',
          undefined,
          'secret-key',
        ),
      )

      expect(server.channels.has('unregistered-room')).toBe(false)
      expect(propagateSpy).toHaveBeenCalledWith('ping', '{"t":"event"}', undefined)
      await transport.close()
    } finally {
      propagateSpy.mockRestore()
      await server.close()
    }
  })

  it('normalizes valkey:// and valkeys:// URLs before calling createClient', async () => {
    const server = new Server({
      globalInstance: false,
      host: '127.0.0.1',
      port: 0,
    })
    await server.isReady()
    createClientMock.mockClear()

    try {
      const transport = new RedisTransport(server, {
        url: 'valkeys://alice:secret@cache.internal:6380/2?timeout=5',
      })

      expect(transport.opts.url).toBe(
        'rediss://alice:secret@cache.internal:6380/2?timeout=5',
      )
      expect(createClientMock).toHaveBeenCalledWith(
        expect.objectContaining({
          url: 'rediss://alice:secret@cache.internal:6380/2?timeout=5',
        }),
      )
      await transport.close()
    } finally {
      await server.close()
    }
  })

  it('tracks cluster presence snapshots, custom metadata, malformed peer tolerance, getStats(), and cleans up on close()', async () => {
    storeMap.clear()
    const server = new Server({
      globalInstance: false,
      host: '127.0.0.1',
      port: 0,
    })
    await server.isReady()

    const node = new ClientNode(server)
    node.setId('client-1')
    node.setTrackingProperties({
      headers: { 'user-agent': 'TestAgent/1.0' },
      ip: '127.0.0.10',
    })
    node.authenticated = true
    node.setContext({ user: { _id: 'user-1', name: 'Ada Lovelace' } })
    server.addClient(node)

    try {
      const transport = new RedisTransport(server, {
        clusterPresence: {
          keyPrefix: 'custom-cluster',
          nodeTtlMs: 15_000,
          heartbeatIntervalMs: 5_000,
          selectClientMetadata: clientNode => ({
            name: clientNode.user?.name,
          }),
        },
      })

      await new Promise(resolve => {
        if (transport.pub?.isOpen) {
          server.once(ServerEvents.REDIS_CONNECT, () => resolve(undefined))
        }
      })

      storeMap.set('custom-cluster:presence:node:corrupt', '{{{not-json')
      const nodes = await transport.listClusterNodes()
      expect(nodes).toHaveLength(1)
      expect(nodes[0]).toMatchObject({
        serverId: server.uuid,
        clientCount: 1,
        userIds: ['user-1'],
        clients: [
          expect.objectContaining({
            id: 'client-1',
            serverId: server.uuid,
            userId: 'user-1',
            remoteAddress: '127.0.0.10',
            userAgent: 'TestAgent/1.0',
            metadata: { name: 'Ada Lovelace' },
          }),
        ],
      })

      const clients = await transport.listClusterClients()
      expect(clients).toHaveLength(1)
      expect(await transport.getStats()).toEqual({
        clientCount: 1,
        userCount: 1,
        users: ['user-1'],
      })

      const key = `custom-cluster:presence:node:${server.uuid}`
      expect(storeMap.has(key)).toBe(true)

      await transport.close()
      expect(storeMap.has(key)).toBe(false)
    } finally {
      storeMap.clear()
      await server.close()
    }
  })

  it('skips Redis presence writes when clusterPresence is false', async () => {
    storeMap.clear()
    const server = new Server({
      globalInstance: false,
      host: '127.0.0.1',
      port: 0,
    })
    await server.isReady()

    try {
      const transport = new RedisTransport(server, {
        clusterPresence: false,
      })
      await new Promise(resolve => {
        server.once(ServerEvents.REDIS_CONNECT, () => resolve(undefined))
      })

      expect(transport.isClusterPresenceEnabled).toBe(false)
      expect(storeMap.size).toBe(0)
      expect(await transport.listClusterNodes()).toHaveLength(1)

      await transport.close()
    } finally {
      storeMap.clear()
      await server.close()
    }
  })
})
