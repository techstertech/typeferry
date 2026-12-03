/**
 * Replay every shared Redis pub/sub fixture against the TypeScript Redis codec
 * without opening a network connection.
 */

import path from 'node:path'
import { describe, expect, it } from 'vitest'

import {
  buildRedisEnvelope,
  parseRedisEnvelope,
} from '../../server/transports/redis-transport'
import { Presentation, RedisListeners } from '../../utils'

import { listCases, loadJson } from './harness'

interface RedisPublishFixture {
  name: string
  direction?: 'outbound'
  publish: {
    event: string
    channel: string
    message: string
    exclude_uuid?: string
  }
  expected_redis_channel: string
  expected_payload_decoded: Record<string, unknown>
}

interface RedisInboundFixture {
  name: string
  direction: 'inbound'
  incoming_payload: string
  expected_propagate_call: {
    channel: string
    event: string
    payload: string
    exclude_uuid: string | null
  }
}

type RedisFixture = RedisPublishFixture | RedisInboundFixture

describe('Redis conformance fixtures', () => {
  for (const casePath of listCases('redis')) {
    const name = path.basename(casePath, '.case.json')

    it(`${name}`, () => {
      const fixture = loadJson(casePath) as RedisFixture

      if (fixture.direction === 'inbound') {
        const parsed = parseRedisEnvelope(fixture.incoming_payload)

        expect(parsed).not.toBeNull()
        expect({
          channel: parsed!.channel,
          event: parsed!.event,
          payload: parsed!.message,
          exclude_uuid: parsed!.excludeUuid ?? null,
        }).toEqual(fixture.expected_propagate_call)
        return
      }

      const encoded = buildRedisEnvelope(
        fixture.publish.event,
        fixture.publish.channel,
        fixture.publish.message,
        fixture.publish.exclude_uuid,
      )

      expect(RedisListeners.EVENTS).toBe(fixture.expected_redis_channel)
      expect(Presentation.decode<Record<string, unknown>>(encoded)).toEqual(
        fixture.expected_payload_decoded,
      )
    })
  }
})
