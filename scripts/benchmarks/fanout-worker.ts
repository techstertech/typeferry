import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'

import { RawWebSocket, type RawWebSocketInstance } from './deps.ts'
import {
  FANOUT_BROADCAST_METHOD,
  FANOUT_CHANNEL,
  FANOUT_EVENT_NAME,
} from './fanout-scenarios.ts'
import { computeLatencyStats } from './scenarios.ts'
import type {
  FanoutMeasureResult,
  FanoutPayloadKind,
  FanoutWorkerIpcRequest,
  FanoutWorkerIpcResponse,
  ResourceDelta,
} from './types.ts'

const CONNECT_CHUNK_SIZE = 50
const BROADCAST_TIMEOUT_MS = 15_000
const SOCKET_CONNECT_TIMEOUT_MS = 10_000

interface PendingBroadcast {
  readonly startMs: number
  readonly expected: number
  received: number
  firstDeliveryMs: number | undefined
  lastDeliveryMs: number | undefined
  frameBytes: number
  resolve: () => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

class BenchWsClient {
  readonly socket: RawWebSocketInstance
  private readonly pendingRpc = new Map<
    string,
    { resolve: (result: unknown) => void; reject: (error: Error) => void }
  >()
  onEventFrame?: (broadcastId: number, frameBytes: number) => void

  private constructor(socket: RawWebSocketInstance, onAuth: () => void) {
    this.socket = socket

    socket.on('message', (rawData) => {
      const text = typeof rawData === 'string' ? rawData : rawData.toString('utf8')
      const parsed = JSON.parse(text) as {
        t?: string
        id?: string
        event?: string
        result?: unknown
        error?: unknown
        params?: { broadcastId?: number }
      }

      if (parsed.t === 'auth') {
        onAuth()
        return
      }

      if (parsed.t === 'ping') {
        if (this.socket.readyState === RawWebSocket.OPEN) {
          this.socket.send('{"t":"pong"}')
        }
        return
      }

      if (parsed.t === 'rpc:res' && parsed.id) {
        const pending = this.pendingRpc.get(parsed.id)
        if (!pending) return
        this.pendingRpc.delete(parsed.id)
        if (parsed.error !== undefined && parsed.error !== null) {
          pending.reject(new Error(`RPC error: ${JSON.stringify(parsed.error)}`))
        } else {
          pending.resolve(parsed.result)
        }
        return
      }

      if (parsed.t === 'event' && parsed.event === FANOUT_EVENT_NAME) {
        const broadcastId = parsed.params?.broadcastId
        if (typeof broadcastId === 'number' && this.onEventFrame) {
          this.onEventFrame(broadcastId, Buffer.byteLength(text, 'utf8'))
        }
      }
    })
  }

  static connect(url: string): Promise<BenchWsClient> {
    return new Promise((resolve, reject) => {
      const socket = new RawWebSocket(url)
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        socket.terminate()
        reject(new Error(`Timed out connecting WS socket to ${url}`))
      }, SOCKET_CONNECT_TIMEOUT_MS)

      const client = new BenchWsClient(socket, () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(client)
      })

      socket.once('error', (err) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(err instanceof Error ? err : new Error(String(err)))
      })
    })
  }

  call<T = unknown>(method: string, params: unknown): Promise<T> {
    const id = randomUUID()
    const payload = JSON.stringify({
      t: 'rpc',
      id,
      method,
      params,
    })

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpc.delete(id)
        reject(new Error(`RPC timeout for ${method} (${id})`))
      }, BROADCAST_TIMEOUT_MS)

      this.pendingRpc.set(id, {
        resolve: (value) => {
          clearTimeout(timer)
          resolve(value as T)
        },
        reject: (err) => {
          clearTimeout(timer)
          reject(err)
        },
      })

      this.socket.send(payload)
    })
  }

  async close(): Promise<void> {
    for (const [id, entry] of this.pendingRpc) {
      this.pendingRpc.delete(id)
      entry.reject(new Error('WebSocket closed'))
    }

    if (
      this.socket.readyState === RawWebSocket.CLOSED ||
      this.socket.readyState === RawWebSocket.CLOSING
    ) {
      return
    }

    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.socket.terminate()
        resolve()
      }, 1000)

      this.socket.once('close', () => {
        clearTimeout(timer)
        resolve()
      })
      this.socket.close(1000, 'bench done')
    })
  }
}

function sendResponse(response: FanoutWorkerIpcResponse): void {
  if (typeof process.send === 'function') {
    process.send(response)
  }
}

function computeResourceDelta(
  startCpu: NodeJS.CpuUsage,
  endCpu: NodeJS.CpuUsage,
  startMem: NodeJS.MemoryUsage,
  endMem: NodeJS.MemoryUsage,
): ResourceDelta {
  return {
    cpuUserMs: (endCpu.user - startCpu.user) / 1000,
    cpuSystemMs: (endCpu.system - startCpu.system) / 1000,
    rssDeltaBytes: endMem.rss - startMem.rss,
    heapUsedDeltaBytes: endMem.heapUsed - startMem.heapUsed,
    rssEndBytes: endMem.rss,
    heapUsedEndBytes: endMem.heapUsed,
  }
}

async function main(): Promise<void> {
  let subscribers: BenchWsClient[] = []
  let broadcaster: BenchWsClient | undefined
  let nextBroadcastId = 1
  const pendingBroadcasts = new Map<number, PendingBroadcast>()

  const releaseAll = async (): Promise<void> => {
    for (const [bid, entry] of pendingBroadcasts) {
      clearTimeout(entry.timer)
      pendingBroadcasts.delete(bid)
      entry.reject(new Error('Fan-out session released'))
    }

    const targets = [...subscribers, ...(broadcaster ? [broadcaster] : [])]
    subscribers = []
    broadcaster = undefined

    await Promise.all(targets.map((client) => client.close()))
  }

  const handleEventDelivery = (broadcastId: number, frameBytes: number): void => {
    const entry = pendingBroadcasts.get(broadcastId)
    if (!entry) return

    const elapsed = performance.now() - entry.startMs
    if (entry.firstDeliveryMs === undefined) {
      entry.firstDeliveryMs = elapsed
    }
    entry.frameBytes = frameBytes
    entry.received += 1

    if (entry.received >= entry.expected) {
      entry.lastDeliveryMs = elapsed
      clearTimeout(entry.timer)
      pendingBroadcasts.delete(broadcastId)
      entry.resolve()
    }
  }

  const prepareFanout = async (port: number, subscriberCount: number): Promise<void> => {
    await releaseAll()
    const baseWsUrl = `ws://127.0.0.1:${port}/typeferry-ws`

    try {
      const connected: BenchWsClient[] = []
      for (let offset = 0; offset < subscriberCount; offset += CONNECT_CHUNK_SIZE) {
        const chunkLen = Math.min(CONNECT_CHUNK_SIZE, subscriberCount - offset)
        const chunk = await Promise.all(
          Array.from({ length: chunkLen }, async (_, i) => {
            const clientUuid = randomUUID()
            const client = await BenchWsClient.connect(`${baseWsUrl}?uuid=${clientUuid}`)
            client.onEventFrame = handleEventDelivery
            const subRes = await client.call<Record<string, boolean>>('rpc:on', {
              events: [FANOUT_EVENT_NAME],
              channel: FANOUT_CHANNEL,
            })
            if (subRes?.[FANOUT_EVENT_NAME] !== true) {
              throw new Error(
                `Subscriber ${offset + i} failed to join ${FANOUT_EVENT_NAME}: ${JSON.stringify(subRes)}`,
              )
            }
            return client
          }),
        )
        connected.push(...chunk)
      }

      subscribers = connected
      broadcaster = await BenchWsClient.connect(`${baseWsUrl}?uuid=${randomUUID()}`)
    } catch (error) {
      await releaseAll()
      throw error
    }
  }

  const runBroadcasts = async (
    broadcasts: number,
    payloadKind: FanoutPayloadKind,
  ): Promise<FanoutMeasureResult> => {
    if (!broadcaster || subscribers.length === 0) {
      throw new Error('Fan-out sockets not prepared')
    }

    const expectedPerBroadcast = subscribers.length
    const firstLatenciesMs: number[] = []
    const lastLatenciesMs: number[] = []
    let missedDeliveries = 0
    let errors = 0
    let measuredFrameBytes = 0

    const cpuStart = process.cpuUsage()
    const memStart = process.memoryUsage()
    const runStartMs = performance.now()

    for (let i = 0; i < broadcasts; i++) {
      const broadcastId = nextBroadcastId
      nextBroadcastId += 1

      const startMs = performance.now()
      let capturedEntry: PendingBroadcast | undefined

      const delivered = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingBroadcasts.delete(broadcastId)
          reject(
            new Error(
              `Broadcast ${broadcastId} timed out (${capturedEntry?.received ?? 0}/${expectedPerBroadcast} received)`,
            ),
          )
        }, BROADCAST_TIMEOUT_MS)

        capturedEntry = {
          startMs,
          expected: expectedPerBroadcast,
          received: 0,
          firstDeliveryMs: undefined,
          lastDeliveryMs: undefined,
          frameBytes: 0,
          resolve,
          reject,
          timer,
        }
        pendingBroadcasts.set(broadcastId, capturedEntry)
      })

      try {
        await broadcaster.call(FANOUT_BROADCAST_METHOD, {
          channel: FANOUT_CHANNEL,
          broadcastId,
          payloadKind,
        })
        await delivered

        if (capturedEntry) {
          firstLatenciesMs.push(capturedEntry.firstDeliveryMs ?? performance.now() - startMs)
          lastLatenciesMs.push(capturedEntry.lastDeliveryMs ?? performance.now() - startMs)
          if (capturedEntry.frameBytes > 0) {
            measuredFrameBytes = capturedEntry.frameBytes
          }
        }
      } catch {
        errors += 1
        missedDeliveries += Math.max(0, expectedPerBroadcast - (capturedEntry?.received ?? 0))
        pendingBroadcasts.delete(broadcastId)
        if (capturedEntry) {
          clearTimeout(capturedEntry.timer)
        }
        const fallbackElapsed = performance.now() - startMs
        firstLatenciesMs.push(capturedEntry?.firstDeliveryMs ?? fallbackElapsed)
        lastLatenciesMs.push(capturedEntry?.lastDeliveryMs ?? fallbackElapsed)
      }
    }

    const durationMs = Math.max(0.001, performance.now() - runStartMs)
    const cpuEnd = process.cpuUsage()
    const memEnd = process.memoryUsage()

    const successfulBroadcasts = Math.max(0, broadcasts - errors)
    const totalDeliveries = successfulBroadcasts * expectedPerBroadcast
    const broadcastsPerSec = (successfulBroadcasts / durationMs) * 1000
    const deliveriesPerSec = (totalDeliveries / durationMs) * 1000
    const wireThroughputMBs = (deliveriesPerSec * measuredFrameBytes) / (1024 * 1024)

    return {
      durationMs,
      broadcastsPerSec,
      deliveriesPerSec,
      missedDeliveries,
      errors,
      wireFrameBytes: measuredFrameBytes,
      wireThroughputMBs,
      firstLatency: computeLatencyStats(firstLatenciesMs),
      lastLatency: computeLatencyStats(lastLatenciesMs),
      clientResources: computeResourceDelta(cpuStart, cpuEnd, memStart, memEnd),
    }
  }

  const handleMessage = async (req: FanoutWorkerIpcRequest): Promise<void> => {
    try {
      switch (req.type) {
        case 'prepareFanout': {
          await prepareFanout(req.port, req.subscribers)
          sendResponse({ id: req.id, ok: true, type: 'prepareFanout' })
          return
        }
        case 'runFanoutMeasure': {
          const data = await runBroadcasts(req.broadcasts, req.payloadKind)
          sendResponse({ id: req.id, ok: true, type: 'runFanoutMeasure', data })
          return
        }
        case 'releaseFanout': {
          await releaseAll()
          sendResponse({ id: req.id, ok: true, type: 'releaseFanout' })
          return
        }
        case 'shutdown': {
          await releaseAll()
          sendResponse({ id: req.id, ok: true, type: 'shutdown' })
          process.exit(0)
        }
      }
    } catch (error) {
      sendResponse({
        id: req.id,
        ok: false,
        error: error instanceof Error ? error.stack ?? error.message : String(error),
      })
    }
  }

  process.on('message', (msg: unknown) => {
    void handleMessage(msg as FanoutWorkerIpcRequest)
  })

  process.on('SIGTERM', () => {
    void releaseAll().finally(() => process.exit(0))
  })
}

main().catch((error: unknown) => {
  console.error(error)
  process.exit(1)
})
