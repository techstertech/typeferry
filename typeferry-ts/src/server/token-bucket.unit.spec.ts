import { describe, expect, it } from 'vitest'

import { TokenBucketRateLimiter } from './token-bucket'

describe('TokenBucketRateLimiter', () => {
  it('validates tokensPerInterval and interval are positive finite numbers', () => {
    for (const badValue of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        () =>
          new TokenBucketRateLimiter({
            tokensPerInterval: badValue,
            interval: 1000,
          }),
      ).toThrow(RangeError)

      expect(
        () =>
          new TokenBucketRateLimiter({
            tokensPerInterval: 5,
            interval: badValue,
          }),
      ).toThrow(RangeError)
    }
  })

  it('allows an initial burst up to tokensPerInterval and rejects once exhausted', () => {
    const nowMs = 1000
    const limiter = new TokenBucketRateLimiter({
      tokensPerInterval: 3,
      interval: 1000,
      now: () => nowMs,
    })

    expect(limiter.tryRemoveTokens(1)).toBe(true)
    expect(limiter.tryRemoveTokens(1)).toBe(true)
    expect(limiter.tryRemoveTokens(1)).toBe(true)
    expect(limiter.tryRemoveTokens(1)).toBe(false)
  })

  it('refills monotonically over time, clamps at capacity, and tolerates backward clock jitter', () => {
    let nowMs = 10_000
    const limiter = new TokenBucketRateLimiter({
      tokensPerInterval: 4,
      interval: 1000,
      now: () => nowMs,
    })

    expect(limiter.tryRemoveTokens(4)).toBe(true)
    expect(limiter.tryRemoveTokens(1)).toBe(false)

    // Half interval refills 2 tokens.
    nowMs += 500
    expect(limiter.tryRemoveTokens(1)).toBe(true)
    expect(limiter.tryRemoveTokens(1)).toBe(true)
    expect(limiter.tryRemoveTokens(1)).toBe(false)

    // Backward clock movement never creates negative elapsed time or breaks state.
    nowMs -= 250
    expect(limiter.tryRemoveTokens(1)).toBe(false)

    // Advancing back to the prior timestamp must not mint phantom tokens.
    nowMs += 250
    expect(limiter.tryRemoveTokens(1)).toBe(false)

    // Long idle period clamps refilled capacity to tokensPerInterval (4).
    nowMs += 60_000
    expect(limiter.tryRemoveTokens(4)).toBe(true)
    expect(limiter.tryRemoveTokens(1)).toBe(false)
  })

  it('handles fractional and zero counts while rejecting invalid or oversized requests', () => {
    const limiter = new TokenBucketRateLimiter({
      tokensPerInterval: 2,
      interval: 1000,
      now: () => 500,
    })

    expect(limiter.tryRemoveTokens(0)).toBe(true)
    expect(limiter.tryRemoveTokens(1.5)).toBe(true)
    expect(limiter.tryRemoveTokens(0.5)).toBe(true)
    expect(limiter.tryRemoveTokens(0.1)).toBe(false)

    expect(limiter.tryRemoveTokens(-1)).toBe(false)
    expect(limiter.tryRemoveTokens(Number.NaN)).toBe(false)
    expect(limiter.tryRemoveTokens(3)).toBe(false)
  })
})
