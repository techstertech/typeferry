import { afterAll, beforeAll } from 'vitest'

import {
  createResp2RedisClient,
  normalizeRedisUrl,
  type Resp2ClientOptions,
  type Resp2RedisClient,
} from '../server/transports/redis-transport'

export class RedisTestUtility {
  pub: Resp2RedisClient | undefined
  sub: Resp2RedisClient | undefined

  constructor(options?: Resp2ClientOptions) {
    this.connect(options).catch(console.error)
  }

  async connect(options?: Resp2ClientOptions): Promise<void> {
    const defaultOptions: Resp2ClientOptions = {
      url: normalizeRedisUrl(
        process.env.REDIS_URL ?? 'redis://localhost:6379',
      ),
    }

    beforeAll(async () => {
      const mergedOptions: Resp2ClientOptions = {
        ...defaultOptions,
        ...options,
      }

      if (typeof mergedOptions.url === 'string') {
        this.pub = createResp2RedisClient({
          ...mergedOptions,
          url: normalizeRedisUrl(mergedOptions.url),
        })
      } else {
        this.pub = createResp2RedisClient(mergedOptions)
      }

      this.sub = this.pub.duplicate()

      await this.pub.connect()
      await this.sub.connect()
    })

    // Need to quit otherwise it hangs the server.
    afterAll(async () => {
      await this.pub?.quit()
      await this.sub?.quit()

      this.pub = undefined
      this.sub = undefined
    })
  }

  /**
   * Subscribes to a channel and returns a promise that resolves with the first
   * message. The subscription is guaranteed to be active before the returned
   * `ready` promise resolves, preventing pub/sub race conditions across
   * separate Redis connections.
   */
  subscribe(channel: string): {
    ready: Promise<void>
    message: Promise<{ channel: string; message: string }>
  } {
    if (!this.sub) throw new Error('Redis subscriber not connected')

    type PubSubResult = { channel: string; message: string }
    // Assigned synchronously by Promise executor below
    let resolveMessage: (v: PubSubResult) => void = () => undefined
    const message = new Promise<PubSubResult>(resolve => {
      resolveMessage = resolve
    })

    const ready = this.sub.pSubscribe(channel, (msg: string) => {
      resolveMessage({ channel, message: msg })
    })

    return { ready, message }
  }
}
