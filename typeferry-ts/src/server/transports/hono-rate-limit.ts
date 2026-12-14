import { getConnInfo } from '@hono/node-server/conninfo'
import type { MiddlewareHandler } from 'hono'

interface RateLimitEntry {
  count: number
  resetAt: number
}

interface RateLimitOptions {
  windowMs: number
  max: number
}

/** Result of evaluating a fixed-window peer rate limit check. */
export interface RateLimitCheckResult {
  readonly allowed: boolean
  readonly limit: number
  readonly remaining: number
  readonly resetSeconds: number
}

const MILLISECONDS_PER_SECOND = 1000
const MAX_RATE_LIMIT_BUCKETS = 100_000

/** Hono middleware whose cleanup timer follows its owning transport lifecycle. */
export type DisposableRateLimiter = MiddlewareHandler & {
  check(peerAddress: string | undefined): RateLimitCheckResult
  close(): void
}

/**
 * Fixed-window rate limiter keyed by the Node connection peer.
 * Forwarded client identity remains the host's trust decision.
 */
export function rateLimiter(opts: RateLimitOptions): DisposableRateLimiter {
  const store = new Map<string | undefined, RateLimitEntry>()

  const cleanupTimer = setInterval(() => {
    const now = Date.now()
    for (const [key, entry] of store) {
      if (entry.resetAt <= now) store.delete(key)
    }
  }, opts.windowMs)
  // A limiter must never keep an otherwise-closed Node process alive.
  cleanupTimer.unref()

  const check = (peerAddress: string | undefined): RateLimitCheckResult => {
    const now = Date.now()

    let entry = store.get(peerAddress)
    if (!entry || entry.resetAt <= now) {
      if (entry) {
        // Remove expired entry before re-inserting so Map order matches expiration order.
        store.delete(peerAddress)
      } else if (store.size >= MAX_RATE_LIMIT_BUCKETS) {
        // Evict expired head entries first, then oldest bucket in O(1) amortized time.
        while (store.size >= MAX_RATE_LIMIT_BUCKETS) {
          const head = store.entries().next()
          if (head.done) break
          store.delete(head.value[0])
          if (head.value[1].resetAt > now) break
        }
      }
      entry = { count: 0, resetAt: now + opts.windowMs }
      store.set(peerAddress, entry)
    }

    entry.count++

    return {
      allowed: entry.count <= opts.max,
      limit: opts.max,
      remaining: Math.max(0, opts.max - entry.count),
      resetSeconds: Math.ceil(
        Math.max(0, entry.resetAt - now) / MILLISECONDS_PER_SECOND,
      ),
    }
  }

  const middleware: DisposableRateLimiter = async (c, next) => {
    const result = check(getConnInfo(c).remote.address)

    c.header('RateLimit-Limit', String(result.limit))
    c.header('RateLimit-Remaining', String(result.remaining))
    c.header('RateLimit-Reset', String(result.resetSeconds))

    if (!result.allowed) {
      return c.text('Too Many Requests', 429)
    }

    await next()
  }

  middleware.check = check
  middleware.close = (): void => {
    clearInterval(cleanupTimer)
    store.clear()
  }

  return middleware
}
