import net from 'node:net'

/**
 * Fault-injection settings applied to a local TCP latency proxy.
 */
export interface LatencyProxyFaults {
  /** Base one-way delay in milliseconds applied to each forwarded TCP chunk. */
  readonly delayMs?: number | undefined
  /** Maximum deterministic jitter in milliseconds added to each chunk delay. */
  readonly jitterMs?: number | undefined
  /** Hold client-to-server bytes in memory without closing the socket. */
  readonly stallUpstream?: boolean | undefined
  /** Hold server-to-client bytes in memory without closing the socket. */
  readonly stallDownstream?: boolean | undefined
  /** Queue newly accepted TCP connections before dialing upstream. */
  readonly pauseNewConnections?: boolean | undefined
}

/**
 * Options used to start a deterministic local TCP fault-injection proxy.
 */
export interface LatencyProxyOptions extends LatencyProxyFaults {
  /** Target loopback port to forward proxied TCP streams to. */
  readonly targetPort: number
  /** Bind host for the proxy listener (defaults to `'127.0.0.1'`). */
  readonly host?: string | undefined
  /** Seed for the deterministic jitter generator. */
  readonly seed?: number | undefined
}

/**
 * Snapshot counters exposed by a running latency proxy.
 */
export interface LatencyProxyStats {
  readonly totalConnections: number
  readonly activeConnections: number
  readonly bytesUp: number
  readonly bytesDown: number
}

/**
 * Deterministic TCP fault-injection proxy for simulating high latency, jitter,
 * half-open stalls, slow handshakes, and abrupt disconnects over real sockets.
 */
export interface LatencyProxy {
  readonly port: number
  readonly host: string
  setFaults(patch: Partial<LatencyProxyFaults>): void
  dropConnections(): void
  stats(): LatencyProxyStats
  close(): Promise<void>
}

interface PendingChunk {
  readonly data: Buffer
  readonly direction: 'up' | 'down'
  readonly releaseAt: number
}

interface ConnectionPair {
  readonly client: net.Socket
  upstream: net.Socket | null
  lastScheduledUp: number
  lastScheduledDown: number
  readonly heldUp: Buffer[]
  readonly heldDown: Buffer[]
  readonly timers: Set<ReturnType<typeof setTimeout>>
  closed: boolean
}

function createDeterministicPrng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296
  }
}

function destroySocket(socket: net.Socket | null | undefined): void {
  if (!socket || socket.destroyed) return
  socket.destroy()
}

/**
 * Starts a deterministic local TCP proxy bound to `127.0.0.1:0` forwarding to
 * `targetPort` with live-configurable delay, jitter, stalls, and drops.
 */
export async function startLatencyProxy(
  options: LatencyProxyOptions,
): Promise<LatencyProxy> {
  const host = options.host ?? '127.0.0.1'
  const nextRandom = createDeterministicPrng(options.seed ?? 0x517cc1b7)

  const faults: {
    delayMs: number
    jitterMs: number
    stallUpstream: boolean
    stallDownstream: boolean
    pauseNewConnections: boolean
  } = {
    delayMs: Math.max(0, options.delayMs ?? 0),
    jitterMs: Math.max(0, options.jitterMs ?? 0),
    stallUpstream: Boolean(options.stallUpstream),
    stallDownstream: Boolean(options.stallDownstream),
    pauseNewConnections: Boolean(options.pauseNewConnections),
  }

  let totalConnections = 0
  let bytesUp = 0
  let bytesDown = 0
  let closed = false

  const pairs = new Set<ConnectionPair>()
  const pausedAccepts: ConnectionPair[] = []

  const computeDelay = (): number => {
    if (faults.jitterMs <= 0) return faults.delayMs
    return faults.delayMs + Math.floor(nextRandom() * (faults.jitterMs + 1))
  }

  const cleanupPair = (pair: ConnectionPair): void => {
    if (pair.closed) return
    pair.closed = true
    for (const timer of pair.timers) {
      clearTimeout(timer)
    }
    pair.timers.clear()
    pair.heldUp.length = 0
    pair.heldDown.length = 0
    destroySocket(pair.client)
    destroySocket(pair.upstream)
    pairs.delete(pair)
  }

  const writeOrHold = (
    pair: ConnectionPair,
    direction: 'up' | 'down',
    chunk: Buffer,
  ): void => {
    if (pair.closed || closed) return
    const stalled =
      direction === 'up' ? faults.stallUpstream : faults.stallDownstream
    const target = direction === 'up' ? pair.upstream : pair.client

    if (stalled || !target || target.destroyed) {
      if (stalled) {
        const held = direction === 'up' ? pair.heldUp : pair.heldDown
        held.push(chunk)
      }
      return
    }

    if (direction === 'up') {
      bytesUp += chunk.length
    } else {
      bytesDown += chunk.length
    }
    target.write(chunk)
  }

  const flushHeld = (pair: ConnectionPair, direction: 'up' | 'down'): void => {
    if (pair.closed || closed) return
    const stalled =
      direction === 'up' ? faults.stallUpstream : faults.stallDownstream
    if (stalled) return

    const held = direction === 'up' ? pair.heldUp : pair.heldDown
    const target = direction === 'up' ? pair.upstream : pair.client
    if (!target || target.destroyed || held.length === 0) return

    const pending = held.splice(0, held.length)
    for (const chunk of pending) {
      writeOrHold(pair, direction, chunk)
    }
  }

  const forwardChunk = (
    pair: ConnectionPair,
    direction: 'up' | 'down',
    chunk: Buffer,
  ): void => {
    if (pair.closed || closed) return

    const now = Date.now()
    const delay = computeDelay()
    const prevScheduled =
      direction === 'up' ? pair.lastScheduledUp : pair.lastScheduledDown

    if (delay <= 0 && prevScheduled <= now) {
      writeOrHold(pair, direction, chunk)
      return
    }

    // Preserve FIFO chunk ordering per direction even with jitter.
    const releaseAt = Math.max(now, prevScheduled) + delay
    if (direction === 'up') {
      pair.lastScheduledUp = releaseAt
    } else {
      pair.lastScheduledDown = releaseAt
    }

    const item: PendingChunk = {
      data: Buffer.from(chunk),
      direction,
      releaseAt,
    }
    const waitMs = Math.max(0, item.releaseAt - now)
    const timer = setTimeout(() => {
      pair.timers.delete(timer)
      writeOrHold(pair, item.direction, item.data)
    }, waitMs)
    pair.timers.add(timer)
  }

  const dialUpstream = (pair: ConnectionPair): void => {
    if (pair.closed || closed || pair.upstream) return

    const upstream = net.createConnection({
      host,
      port: options.targetPort,
    })
    upstream.setNoDelay(true)
    pair.upstream = upstream

    upstream.on('connect', () => {
      pair.client.resume()
      flushHeld(pair, 'up')
    })

    upstream.on('data', (chunk: Buffer) => {
      forwardChunk(pair, 'down', chunk)
    })

    upstream.on('end', () => {
      const waitMs = Math.max(0, pair.lastScheduledDown - Date.now())
      if (waitMs === 0) {
        if (!pair.client.destroyed) pair.client.end()
        return
      }
      const timer = setTimeout(() => {
        pair.timers.delete(timer)
        if (!pair.client.destroyed) pair.client.end()
      }, waitMs)
      pair.timers.add(timer)
    })

    upstream.on('error', () => {
      cleanupPair(pair)
    })

    upstream.on('close', () => {
      cleanupPair(pair)
    })
  }

  const server = net.createServer(client => {
    if (closed) {
      client.destroy()
      return
    }

    client.setNoDelay(true)
    totalConnections += 1

    const pair: ConnectionPair = {
      client,
      upstream: null,
      lastScheduledUp: 0,
      lastScheduledDown: 0,
      heldUp: [],
      heldDown: [],
      timers: new Set(),
      closed: false,
    }
    pairs.add(pair)

    client.on('data', (chunk: Buffer) => {
      forwardChunk(pair, 'up', chunk)
    })

    client.on('end', () => {
      const waitMs = Math.max(0, pair.lastScheduledUp - Date.now())
      if (waitMs === 0) {
        if (pair.upstream && !pair.upstream.destroyed) pair.upstream.end()
        return
      }
      const timer = setTimeout(() => {
        pair.timers.delete(timer)
        if (pair.upstream && !pair.upstream.destroyed) pair.upstream.end()
      }, waitMs)
      pair.timers.add(timer)
    })

    client.on('error', () => {
      cleanupPair(pair)
    })

    client.on('close', () => {
      cleanupPair(pair)
    })

    // Pause reads until upstream TCP handshake completes.
    client.pause()

    if (faults.pauseNewConnections) {
      pausedAccepts.push(pair)
      return
    }

    dialUpstream(pair)
  })

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off('listening', onListening)
      reject(error)
    }
    const onListening = (): void => {
      server.off('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(0, host)
  })

  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('Expected TCP address from LatencyProxy listener')
  }

  return {
    port: address.port,
    host,
    setFaults(patch) {
      if (patch.delayMs !== undefined) {
        faults.delayMs = Math.max(0, patch.delayMs)
      }
      if (patch.jitterMs !== undefined) {
        faults.jitterMs = Math.max(0, patch.jitterMs)
      }
      if (patch.stallUpstream !== undefined) {
        faults.stallUpstream = patch.stallUpstream
        if (!faults.stallUpstream) {
          for (const pair of pairs) flushHeld(pair, 'up')
        }
      }
      if (patch.stallDownstream !== undefined) {
        faults.stallDownstream = patch.stallDownstream
        if (!faults.stallDownstream) {
          for (const pair of pairs) flushHeld(pair, 'down')
        }
      }
      if (patch.pauseNewConnections !== undefined) {
        faults.pauseNewConnections = patch.pauseNewConnections
        if (!faults.pauseNewConnections) {
          const queued = pausedAccepts.splice(0, pausedAccepts.length)
          for (const pair of queued) {
            if (!pair.closed) dialUpstream(pair)
          }
        }
      }
    },
    dropConnections() {
      pausedAccepts.length = 0
      for (const pair of Array.from(pairs)) {
        cleanupPair(pair)
      }
    },
    stats() {
      return {
        totalConnections,
        activeConnections: pairs.size,
        bytesUp,
        bytesDown,
      }
    },
    async close() {
      if (closed) return
      closed = true
      pausedAccepts.length = 0
      for (const pair of Array.from(pairs)) {
        cleanupPair(pair)
      }
      await new Promise<void>(resolve => {
        server.close(() => resolve())
      })
    },
  }
}
