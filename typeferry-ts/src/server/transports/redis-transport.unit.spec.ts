import { describe, expect, it, vi } from 'vitest'

const { createClientMock } = vi.hoisted(() => ({
  createClientMock: vi.fn((_opts?: unknown) => ({
    connect: vi.fn().mockResolvedValue(undefined),
    duplicate: () => ({
      connect: vi.fn().mockResolvedValue(undefined),
      pSubscribe: vi.fn().mockResolvedValue(undefined),
      isOpen: false,
      quit: vi.fn().mockResolvedValue(undefined),
    }),
    publish: vi.fn().mockResolvedValue(1),
    del: vi.fn().mockResolvedValue(1),
    sRem: vi.fn().mockResolvedValue(1),
    isOpen: false,
    quit: vi.fn().mockResolvedValue(undefined),
  })),
}))

vi.mock('./resp2-client', async importOriginal => {
  const actual = await importOriginal<typeof import('./resp2-client')>()
  return {
    ...actual,
    createResp2RedisClient: createClientMock,
  }
})

import { NO_CHANNEL, Presentation } from '../../utils'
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
})
