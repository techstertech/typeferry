/**
 * Options for configuring {@link TokenBucketRateLimiter}.
 */
export interface TokenBucketRateLimiterOptions {
  readonly tokensPerInterval: number
  readonly interval: number
  /** Optional monotonic millisecond clock override for deterministic tests. */
  readonly now?: () => number
}

/**
 * Monotonic-clock token bucket rate limiter with burst capacity equal to
 * `tokensPerInterval` and linear refill over `interval` milliseconds.
 */
export class TokenBucketRateLimiter {
  readonly tokensPerInterval: number
  readonly interval: number
  private readonly now: () => number
  private content: number
  private lastDrip: number

  constructor(options: TokenBucketRateLimiterOptions) {
    if (
      !Number.isFinite(options.tokensPerInterval) ||
      options.tokensPerInterval <= 0
    ) {
      throw new RangeError(
        'tokensPerInterval must be a positive finite number',
      )
    }

    if (!Number.isFinite(options.interval) || options.interval <= 0) {
      throw new RangeError('interval must be a positive finite number')
    }

    this.tokensPerInterval = options.tokensPerInterval
    this.interval = options.interval
    this.now = options.now ?? (() => performance.now())
    this.content = options.tokensPerInterval
    this.lastDrip = this.now()
  }

  /**
   * Attempts to remove `count` tokens from the bucket without waiting.
   * Returns `true` when sufficient tokens are available, `false` otherwise.
   */
  tryRemoveTokens(count: number): boolean {
    if (
      !Number.isFinite(count) ||
      count < 0 ||
      count > this.tokensPerInterval
    ) {
      return false
    }

    const current = this.now()
    const elapsedMs = Math.max(0, current - this.lastDrip)
    if (current > this.lastDrip) {
      this.lastDrip = current
    }

    const refilled =
      this.content + elapsedMs * (this.tokensPerInterval / this.interval)
    this.content = Math.min(this.tokensPerInterval, refilled)

    if (count > this.content) {
      return false
    }

    this.content -= count
    return true
  }
}
