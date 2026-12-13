import { afterEach, describe, expect, it, vi } from 'vitest'

import { Client } from '../../client'
import { RedisTransport, Server } from '../../server'
import { ClientEvents } from '../../utils'
import { RedisTestUtility } from '../redis-test-utility'
import { TestUtility } from '../test-utility'

function getListeningPort(server: Server): number {
  const address = server.httpTransport.http?.address()
  if (!address || typeof address === 'string') {
    throw new Error('Expected listening TCP address on Server.')
  }
  return address.port
}

async function connectInitializedClient(
  port: number,
  token: string,
): Promise<Client> {
  return new Promise((resolve, reject) => {
    const client = new Client({
      host: '127.0.0.1',
      port,
      initialContext: { token },
    })
    client.once(ClientEvents.INITIALIZED, () => resolve(client))
    client.once(ClientEvents.ERROR, error => reject(error))
  })
}

describe('Redis Pub/Sub', () => {
  const rawRedisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379'
  const valkeyRedisUrl = rawRedisUrl.replace(/^redis:\/\//i, 'valkey://')

  const redis = new RedisTestUtility()
  const test1 = new TestUtility({ globalInstance: false, redis: true })
  const test2 = new TestUtility({
    globalInstance: false,
    redis: { url: valkeyRedisUrl },
  })

  afterEach(async () => {
    const keys = await redis.pub!.keys('typeferry:*')

    for (const key of keys) {
      await redis.pub!.del(key)
    }
  })

  it('the server object should have the redis transport instantiated', async () => {
    expect(test1.server)
      .to.have.property('redisTransport')
      .that.is.instanceof(RedisTransport)

    expect(test2.server)
      .to.have.property('redisTransport')
      .that.is.instanceof(RedisTransport)
  })

  it('should publish and receive message', async () => {
    const { ready, message } = redis.subscribe('fake:channel')
    await ready

    await redis.pub?.publish('fake:channel', 'test')

    const data = await message

    expect(data).to.have.property('channel').that.equals('fake:channel')
    expect(data).to.have.property('message').that.equals('test')
  })

  it('should emit an event in one server and both clients should fire', async () => {
    await test1.createEvent('monkey:king', undefined, { cluster: true })
    await test2.createEvent('monkey:king', undefined, { cluster: true })

    test1.server.defer('monkey:king', 11)

    const data2 = await test2.client.wait('monkey:king')

    expect(data2).to.be.equal(11)
  })

  it('should not propagate an event if it does not have the cluster flag', async () => {
    await test1.createEvent('monkey:king')
    await test2.createEvent('monkey:king')

    test1.server.defer('monkey:king', 11)

    const data1 = await test1.client.wait('monkey:king')
    const timeout = await test2.client.timeout('monkey:king')

    expect(data1).to.be.equal(11)
    expect(timeout).to.be.equal(true)
  })

  it('aggregates authenticated cluster users and clients across servers without a secondary listener', async () => {
    const keyPrefix = `typeferry-presence-test-${Date.now()}`
    const authConfig = {
      auth: ({ token }: { token?: string }) =>
        token ? { user: { _id: `user-${token}`, name: `User ${token}` } } : false,
      logIn: async () => true,
    }
    const server1 = new Server({
      host: '127.0.0.1',
      port: 0,
      globalInstance: false,
      allowOriginless: true,
      ws: { allowOriginless: true },
      redis: true,
      clusterPresence: {
        keyPrefix,
        nodeTtlMs: 10_000,
        heartbeatIntervalMs: 3_000,
        selectClientMetadata: node => ({
          name: node.user?.name,
        }),
      },
    })
    server1.setAuth(authConfig)

    const server2 = new Server({
      host: '127.0.0.1',
      port: 0,
      globalInstance: false,
      allowOriginless: true,
      ws: { allowOriginless: true },
      redis: { url: valkeyRedisUrl },
      clusterPresence: {
        keyPrefix,
        nodeTtlMs: 10_000,
        heartbeatIntervalMs: 3_000,
        selectClientMetadata: node => ({
          name: node.user?.name,
        }),
      },
    })
    server2.setAuth(authConfig)

    let client1: Client | undefined
    let client2: Client | undefined

    try {
      await Promise.all([server1.isReady(), server2.isReady()])
      ;[client1, client2] = await Promise.all([
        connectInitializedClient(getListeningPort(server1), 'alpha'),
        connectInitializedClient(getListeningPort(server2), 'beta'),
      ])

      await vi.waitFor(async () => {
        const clients = await server1.listClusterClients()
        expect(clients).toHaveLength(2)
      })

      const clientsFromServer1 = await server1.listClusterClients()
      const nodesFromServer2 = await server2.listClusterNodes()

      expect(nodesFromServer2).toHaveLength(2)
      expect(
        clientsFromServer1
          .map(client => ({
            userId: client.userId,
            name: client.metadata?.name,
          }))
          .sort((a, b) => (a.userId ?? '').localeCompare(b.userId ?? '')),
      ).toEqual([
        { userId: 'user-alpha', name: 'User alpha' },
        { userId: 'user-beta', name: 'User beta' },
      ])

      const stats = await server1.redisTransport?.getStats()
      expect(stats).toMatchObject({
        clientCount: 2,
        userCount: 2,
      })

      await client2.close()
      await server2.close()

      await vi.waitFor(async () => {
        const remaining = await server1.listClusterClients()
        expect(remaining).toHaveLength(1)
      })

      const remainingClients = await server1.listClusterClients()
      expect(remainingClients[0]?.userId).toBe('user-alpha')
    } finally {
      await client1?.close()
      await client2?.close()
      await server1.close()
      await server2.close()
      const staleKeys = await redis.pub?.keys(`${keyPrefix}:*`)
      if (staleKeys && staleKeys.length > 0) {
        await redis.pub?.del(staleKeys)
      }
    }
  })
})
