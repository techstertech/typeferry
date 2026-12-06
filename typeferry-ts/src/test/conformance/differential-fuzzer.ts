/**
 * Stateful cross-runtime differential fuzzer layered on `TFTest IR v1`.
 *
 * Drives randomized multi-client HTTP, WebSocket, authentication, room,
 * cache, and malformed-frame sequences against loopback conformance targets
 * (`ts`, `py`, `go`), enforces resilience/cleanup and security state-machine
 * oracles, delta-minimizes failing traces, and exports schema-valid
 * `TFTest IR v1` reproducer scenarios.
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import WebSocket from 'ws'

import { Presentation, TYPEFERRY_WS_PATH } from '../../utils'

import {
  type ConformanceTarget,
  type ProtocolScenarioDocument,
  ProtocolScenarioDocumentSchema,
  type ProtocolSetup,
  type ProtocolStep,
  TFTEST_IR_SCHEMA_VERSION,
} from './ir-schema'
import { CONTROL_PATHS, type RunningConformanceTarget } from './wire-driver'

export const FUZZ_ALLOWED_ORIGIN = 'https://allowed.example'
export const FUZZ_EVIL_ORIGIN = 'https://evil.example'
export const FUZZ_VALID_TOKEN = 'fuzz-vip-token'
export const FUZZ_INVALID_TOKEN = 'fuzz-bad-token'
export const FUZZ_USER_ID = 'u-fuzz-1'

const DEFAULT_ACTION_TIMEOUT_MS = 3_000
const CLEANUP_POLL_INTERVAL_MS = 25
const CLEANUP_POLL_ATTEMPTS = 20
const OVERSIZED_HTTP_BODY_BYTES = 2_560
const OVERSIZED_WS_MESSAGE_BYTES = 1_536

export const FUZZ_CLIENT_SLOTS = ['c0', 'c1', 'c2'] as const
export type ClientSlot = (typeof FUZZ_CLIENT_SLOTS)[number]

export const FUZZ_CHANNELS = [
  'general',
  'vip',
  'u-fuzz-1',
  'a:b',
  'u-fuzz-1:secret.alert',
  'utf8-lock:ch',
] as const
export type FuzzChannel = (typeof FUZZ_CHANNELS)[number]

export const FUZZ_EVENTS = [
  'public.ping',
  'secret.alert',
  'user.notice',
] as const
export type FuzzEvent = (typeof FUZZ_EVENTS)[number]

export const FUZZ_HTTP_METHODS = [
  'pub.echo',
  'pub.cached',
  'priv.whoami',
  'missing.method',
] as const
export type FuzzMethod = (typeof FUZZ_HTTP_METHODS)[number]

/**
 * Standardized server setup used by stateful differential fuzz traces.
 */
export const FUZZ_STATEFUL_SETUP: ProtocolSetup = {
  serverOptions: {
    origins: [FUZZ_ALLOWED_ORIGIN],
    allowOriginless: false,
    maxBodyBytes: 2_048,
    maxWsMessageBytes: 1_024,
    disableRateLimit: true,
  },
  auth: {
    acceptToken: FUZZ_VALID_TOKEN,
    user: { _id: FUZZ_USER_ID },
  },
  methods: [
    { name: 'pub.echo', handler: { kind: 'echo' } },
    { name: 'pub.cached', handler: { kind: 'increment_counter' }, cache: true },
    {
      name: 'priv.whoami',
      handler: { kind: 'return_user_id' },
      protected: true,
    },
    { name: 'pub.marker', handler: { kind: 'const', value: 'ok' } },
  ],
  events: [
    { name: 'public.ping', protected: false },
    { name: 'secret.alert', protected: true },
    { name: 'user.notice', protected: true, user: true },
  ],
}

/**
 * Standardized rate-limited server setup for HTTP burst differential tests.
 */
export const FUZZ_RATE_LIMIT_SETUP: ProtocolSetup = {
  ...FUZZ_STATEFUL_SETUP,
  serverOptions: {
    origins: [FUZZ_ALLOWED_ORIGIN],
    allowOriginless: false,
    maxBodyBytes: 2_048,
    maxWsMessageBytes: 1_024,
    rateLimitMax: 3,
    rateLimitWindowMs: 60_000,
    disableRateLimit: false,
  },
}

/**
 * Seeded deterministic PRNG interface (Mulberry32).
 */
export interface SeededRng {
  next(): number
  int(min: number, maxInclusive: number): number
  pick<T>(items: readonly T[]): T
  chance(probability: number): boolean
}

/**
 * Creates a deterministic Mulberry32 pseudo-random number generator.
 */
export function createSeededRng(seed: number): SeededRng {
  let state = seed >>> 0

  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }

  return {
    next,
    int(min: number, maxInclusive: number): number {
      return min + Math.floor(next() * (maxInclusive - min + 1))
    },
    pick<T>(items: readonly T[]): T {
      if (items.length === 0) {
        throw new Error('Cannot pick from empty array')
      }
      return items[Math.floor(next() * items.length)]!
    },
    chance(probability: number): boolean {
      return next() < probability
    },
  }
}

export type FuzzAction =
  | {
      readonly kind: 'http.rpc'
      readonly method: FuzzMethod
      readonly origin: 'allowed' | 'evil' | 'missing'
      readonly token: 'valid' | 'invalid' | 'none'
      readonly payloadTag: string
      readonly voidCall?: boolean
    }
  | {
      readonly kind: 'http.raw'
      readonly origin: 'allowed' | 'evil'
      readonly variant:
        | 'malformed_json'
        | 'missing_payload'
        | 'oversized_body'
        | 'proto_payload'
    }
  | {
      readonly kind: 'ws.connect'
      readonly slot: ClientSlot
      readonly origin: 'allowed' | 'evil' | 'missing'
      readonly token: 'valid' | 'invalid' | 'none'
      readonly uuidMode: 'fresh' | 'collide_c0' | 'collide_c1'
    }
  | {
      readonly kind: 'ws.rpc'
      readonly slot: ClientSlot
      readonly method: FuzzMethod
      readonly payloadTag: string
    }
  | {
      readonly kind: 'ws.subscribe'
      readonly slot: ClientSlot
      readonly event: FuzzEvent
      readonly channel: FuzzChannel
    }
  | {
      readonly kind: 'ws.logout'
      readonly slot: ClientSlot
    }
  | {
      readonly kind: 'ws.malformed'
      readonly slot: ClientSlot
      readonly variant: 'invalid_json' | 'non_object' | 'missing_id' | 'proto_key'
    }
  | {
      readonly kind: 'ws.oversized'
      readonly slot: ClientSlot
    }
  | {
      readonly kind: 'server.emit'
      readonly event: FuzzEvent
      readonly channel: FuzzChannel
      readonly payloadTag: string
    }
  | {
      readonly kind: 'ws.disconnect'
      readonly slot: ClientSlot
    }

export type NormalizedStepObservation =
  | {
      readonly kind: 'http.rpc'
      readonly status: number
      readonly envelopeType:
        | 'result'
        | 'error'
        | 'empty'
        | 'non_ejson'
        | 'transport_rejection'
      readonly errorMessage?: string
      readonly resultSummary?: string | number | boolean | null
    }
  | {
      readonly kind: 'http.raw'
      readonly status: number
      readonly envelopeType:
        | 'result'
        | 'error'
        | 'empty'
        | 'non_ejson'
        | 'transport_rejection'
      readonly errorMessage?: string
      readonly resultSummary?: string | number | boolean | null
    }
  | {
      readonly kind: 'ws.connect'
      readonly upgradeRejected: boolean
      readonly upgradeStatus?: number
      readonly authenticated?: boolean
    }
  | {
      readonly kind: 'ws.rpc'
      readonly skipped: boolean
      readonly outcome?: 'result' | 'error'
      readonly errorMessage?: string
      readonly resultSummary?: string | number | boolean | null
    }
  | {
      readonly kind: 'ws.subscribe'
      readonly skipped: boolean
      readonly subscribed?: boolean
    }
  | {
      readonly kind: 'ws.logout'
      readonly skipped: boolean
      readonly acknowledged?: boolean
    }
  | {
      readonly kind: 'ws.malformed'
      readonly skipped: boolean
      readonly survivedFence?: boolean
    }
  | {
      readonly kind: 'ws.oversized'
      readonly skipped: boolean
      readonly closed?: boolean
      readonly closeCode?: number
    }
  | {
      readonly kind: 'server.emit'
      readonly deliveredToSlots: readonly ClientSlot[]
    }
  | {
      readonly kind: 'ws.disconnect'
      readonly skipped: boolean
    }

export interface TraceCleanupReport {
  readonly clientCount: number
  readonly leakedRooms: readonly string[]
}

export interface TraceExecutionResult {
  readonly observations: readonly NormalizedStepObservation[]
  readonly cleanup: TraceCleanupReport
}

export interface DifferentialTargetExecutor {
  readonly name: string
  executeTrace(
    setup: ProtocolSetup,
    actions: readonly FuzzAction[],
    actionTimeoutMs: number,
  ): Promise<TraceExecutionResult>
}

export interface DifferentialSeedRunOptions {
  readonly seed: number
  readonly executors: readonly DifferentialTargetExecutor[]
  readonly setup?: ProtocolSetup
  readonly actions?: readonly FuzzAction[]
  readonly stepCount?: number
  readonly actionTimeoutMs?: number
  readonly outputDir?: string
}

export type DifferentialSeedRunResult =
  | {
      readonly ok: true
      readonly seed: number
      readonly actions: readonly FuzzAction[]
      readonly resultsByTarget: ReadonlyMap<string, TraceExecutionResult>
    }
  | {
      readonly ok: false
      readonly seed: number
      readonly actions: readonly FuzzAction[]
      readonly violations: readonly string[]
      readonly minimizedActions: readonly FuzzAction[]
      readonly reproducerDocument: ProtocolScenarioDocument
      readonly reproducerPath?: string
    }

const PAYLOAD_TAGS = ['alpha', 'beta', 'gamma'] as const

/**
 * Generates a deterministic stateful fuzz trace covering multi-client WS auth,
 * delimiter-injected channels, logout room eviction, UUID collisions, cache
 * isolation, malformed frames, and HTTP edge probes.
 */
export function generateStatefulFuzzTrace(
  seed: number,
  stepCount: number,
): FuzzAction[] {
  const rng = createSeededRng(seed)
  const actions: FuzzAction[] = []

  // Seed initial connections early so subsequent steps exercise stateful rooms and collisions.
  actions.push({
    kind: 'ws.connect',
    slot: 'c0',
    origin: 'allowed',
    token: rng.chance(0.75) ? 'valid' : 'none',
    uuidMode: 'fresh',
  })
  actions.push({
    kind: 'ws.connect',
    slot: 'c1',
    origin: 'allowed',
    token: rng.chance(0.5) ? 'none' : 'valid',
    uuidMode: 'fresh',
  })

  while (actions.length < stepCount) {
    const roll = rng.next()

    if (roll < 0.16) {
      actions.push({
        kind: 'http.rpc',
        method: rng.pick(FUZZ_HTTP_METHODS),
        origin: rng.pick(['allowed', 'allowed', 'evil', 'missing'] as const),
        token: rng.pick(['valid', 'invalid', 'none'] as const),
        payloadTag: rng.pick(PAYLOAD_TAGS),
        ...(rng.chance(0.15) ? { voidCall: true } : {}),
      })
    } else if (roll < 0.24) {
      actions.push({
        kind: 'http.raw',
        origin: rng.chance(0.8) ? 'allowed' : 'evil',
        variant: rng.pick([
          'malformed_json',
          'missing_payload',
          'oversized_body',
          'proto_payload',
        ] as const),
      })
    } else if (roll < 0.38) {
      actions.push({
        kind: 'ws.connect',
        slot: rng.pick(FUZZ_CLIENT_SLOTS),
        origin: rng.pick(['allowed', 'allowed', 'evil', 'missing'] as const),
        token: rng.pick(['valid', 'invalid', 'none'] as const),
        uuidMode: rng.pick(['fresh', 'collide_c0', 'collide_c1'] as const),
      })
    } else if (roll < 0.54) {
      actions.push({
        kind: 'ws.subscribe',
        slot: rng.pick(FUZZ_CLIENT_SLOTS),
        event: rng.pick(FUZZ_EVENTS),
        channel: rng.pick(FUZZ_CHANNELS),
      })
    } else if (roll < 0.68) {
      actions.push({
        kind: 'ws.rpc',
        slot: rng.pick(FUZZ_CLIENT_SLOTS),
        method: rng.pick(FUZZ_HTTP_METHODS),
        payloadTag: rng.pick(PAYLOAD_TAGS),
      })
    } else if (roll < 0.80) {
      actions.push({
        kind: 'server.emit',
        event: rng.pick(FUZZ_EVENTS),
        channel: rng.pick(FUZZ_CHANNELS),
        payloadTag: rng.pick(PAYLOAD_TAGS),
      })
    } else if (roll < 0.87) {
      actions.push({
        kind: 'ws.logout',
        slot: rng.pick(FUZZ_CLIENT_SLOTS),
      })
    } else if (roll < 0.93) {
      actions.push({
        kind: 'ws.malformed',
        slot: rng.pick(FUZZ_CLIENT_SLOTS),
        variant: rng.pick([
          'invalid_json',
          'non_object',
          'missing_id',
          'proto_key',
        ] as const),
      })
    } else if (roll < 0.96) {
      actions.push({
        kind: 'ws.oversized',
        slot: rng.pick(FUZZ_CLIENT_SLOTS),
      })
    } else {
      actions.push({
        kind: 'ws.disconnect',
        slot: rng.pick(FUZZ_CLIENT_SLOTS),
      })
    }
  }

  return actions.slice(0, stepCount)
}

// ---------------------------------------------------------------------------
// Loopback Wire Executor
// ---------------------------------------------------------------------------

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function summarizeValue(
  value: unknown,
): string | number | boolean | null | undefined {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value
  }
  if (value === undefined) return undefined
  return JSON.stringify(value)
}

function buildOriginHeaders(
  originMode: 'allowed' | 'evil' | 'missing',
): Record<string, string> {
  if (originMode === 'allowed') return { origin: FUZZ_ALLOWED_ORIGIN }
  if (originMode === 'evil') return { origin: FUZZ_EVIL_ORIGIN }
  return {}
}

function resolveToken(
  tokenMode: 'valid' | 'invalid' | 'none',
): string | undefined {
  if (tokenMode === 'valid') return FUZZ_VALID_TOKEN
  if (tokenMode === 'invalid') return FUZZ_INVALID_TOKEN
  return undefined
}

class FuzzSocket {
  readonly slot: ClientSlot
  readonly uuid: string
  private readonly ws: WebSocket
  private readonly queue: Record<string, unknown>[] = []
  private readonly waiters: Array<(frame: Record<string, unknown>) => void> = []
  private closeEvent: { code: number; reason: string } | null = null
  private readonly closeWaiters: Array<
    (info: { code: number; reason: string }) => void
  > = []

  constructor(
    slot: ClientSlot,
    uuid: string,
    ws: WebSocket,
  ) {
    this.slot = slot
    this.uuid = uuid
    this.ws = ws

    this.ws.on('message', raw => {
      const text = typeof raw === 'string' ? raw : raw.toString('utf8')
      let decoded: unknown
      try {
        decoded = Presentation.decode(text)
      } catch {
        return
      }
      if (!isPlainRecord(decoded) || decoded.t === 'ping') {
        return
      }

      const waiter = this.waiters.shift()
      if (waiter) {
        waiter(decoded)
      } else {
        this.queue.push(decoded)
      }
    })

    this.ws.on('close', (code, reasonBuf) => {
      const info = { code, reason: reasonBuf.toString('utf8') }
      this.closeEvent = info
      while (this.closeWaiters.length > 0) {
        this.closeWaiters.shift()!(info)
      }
    })
  }

  get isOpen(): boolean {
    return this.closeEvent === null && this.ws.readyState === WebSocket.OPEN
  }

  sendFrame(frame: unknown): void {
    this.ws.send(Presentation.encode(frame))
  }

  sendRaw(text: string): void {
    this.ws.send(text)
  }

  async nextFrame(timeoutMs: number): Promise<Record<string, unknown>> {
    if (this.queue.length > 0) {
      return this.queue.shift()!
    }
    if (this.closeEvent !== null) {
      throw new Error(
        `Slot ${this.slot} closed (code=${this.closeEvent.code}) while waiting for frame`,
      )
    }

    return await new Promise<Record<string, unknown>>((resolve, reject) => {
      let settled = false
      const cleanup = (): void => {
        clearTimeout(timer)
        const fIdx = this.waiters.indexOf(onFrame)
        if (fIdx >= 0) this.waiters.splice(fIdx, 1)
        const cIdx = this.closeWaiters.indexOf(onClose)
        if (cIdx >= 0) this.closeWaiters.splice(cIdx, 1)
      }
      const onFrame = (frame: Record<string, unknown>): void => {
        if (settled) return
        settled = true
        cleanup()
        resolve(frame)
      }
      const onClose = (info: { code: number; reason: string }): void => {
        if (settled) return
        settled = true
        cleanup()
        reject(
          new Error(
            `Slot ${this.slot} closed (code=${info.code}) while waiting for frame`,
          ),
        )
      }
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        cleanup()
        reject(
          new Error(
            `Slot ${this.slot} timed out after ${timeoutMs}ms waiting for frame`,
          ),
        )
      }, timeoutMs)

      this.waiters.push(onFrame)
      this.closeWaiters.push(onClose)
    })
  }

  /**
   * Drains frames until the correlated RPC response for `rpcId` arrives,
   * returning any out-of-band event frames observed before the fence.
   */
  async runRpcWithEventDrain(
    rpcId: string,
    method: string,
    params: unknown,
    timeoutMs: number,
  ): Promise<{
    readonly response: Record<string, unknown>
    readonly events: readonly Record<string, unknown>[]
  }> {
    this.sendFrame({
      t: 'rpc',
      id: rpcId,
      method,
      ...(params === undefined ? {} : { params }),
    })

    const events: Record<string, unknown>[] = []
    const deadline = Date.now() + timeoutMs

    while (true) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        throw new Error(
          `Slot ${this.slot} timed out after ${timeoutMs}ms waiting for RPC ${rpcId}`,
        )
      }
      const frame = await this.nextFrame(remaining)
      if (frame.t === 'rpc:res' && frame.id === rpcId) {
        return { response: frame, events }
      }
      if (frame.t === 'event') {
        events.push(frame)
      }
    }
  }

  async waitForClose(timeoutMs: number): Promise<{ code: number; reason: string }> {
    if (this.closeEvent !== null) {
      return this.closeEvent
    }

    return await new Promise<{ code: number; reason: string }>((resolve, reject) => {
      let settled = false
      const onClose = (info: { code: number; reason: string }): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(info)
      }
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        const idx = this.closeWaiters.indexOf(onClose)
        if (idx >= 0) this.closeWaiters.splice(idx, 1)
        reject(
          new Error(
            `Slot ${this.slot} did not close within ${timeoutMs}ms`,
          ),
        )
      }, timeoutMs)

      this.closeWaiters.push(onClose)
    })
  }

  close(): void {
    if (
      this.ws.readyState === WebSocket.OPEN ||
      this.ws.readyState === WebSocket.CONNECTING
    ) {
      this.ws.close()
    }
  }
}

async function openFuzzSocket(
  slot: ClientSlot,
  uuid: string,
  wireBaseUrl: string,
  query: Record<string, string>,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<
  | { readonly rejected: true; readonly status: number }
  | { readonly rejected: false; readonly socket: FuzzSocket; readonly authenticated: boolean }
> {
  const params = new URLSearchParams(query)
  const wsBase = wireBaseUrl.replace(/^http/, 'ws')
  const url = `${wsBase}${TYPEFERRY_WS_PATH}?${params.toString()}`

  return await new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers })
    let settled = false

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      ws.terminate()
      reject(new Error(`WS connect timeout for ${slot} after ${timeoutMs}ms`))
    }, timeoutMs)

    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn()
    }

    ws.once('unexpected-response', (_req, res) => {
      res.resume()
      const status = res.statusCode ?? 0
      finish(() => resolve({ rejected: true, status }))
    })

    ws.once('error', error => {
      finish(() => reject(error))
    })

    ws.once('open', () => {
      const socket = new FuzzSocket(slot, uuid, ws)
      void socket.nextFrame(timeoutMs).then(
        frame => {
          finish(() => {
            if (frame.t !== 'auth' || typeof frame.authenticated !== 'boolean') {
              socket.close()
              reject(
                new Error(
                  `Expected initial auth frame on ${slot}, got ${JSON.stringify(frame)}`,
                ),
              )
              return
            }
            resolve({
              rejected: false,
              socket,
              authenticated: frame.authenticated,
            })
          })
        },
        error => {
          socket.close()
          finish(() => reject(error))
        },
      )
    })
  })
}

async function inspectControlPlane(
  controlBaseUrl: string,
  query: Record<string, unknown>,
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  const response = await fetch(`${controlBaseUrl}${CONTROL_PATHS.INSPECT}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(query),
    signal: AbortSignal.timeout(timeoutMs),
  })

  if (!response.ok) {
    throw new Error(
      `Control inspect failed (${response.status}): ${await response.text()}`,
    )
  }

  return (await response.json()) as Record<string, unknown>
}

async function normalizeHttpResponse(
  kind: 'http.rpc' | 'http.raw',
  response: Response,
): Promise<NormalizedStepObservation> {
  const rawBody = await response.text()

  // PROTOCOL.md specifies status codes (403/413/429) for transport-level HTTP
  // rejections, leaving plain-text vs empty rejection bodies implementation-defined.
  if (response.status >= 400) {
    return {
      kind,
      status: response.status,
      envelopeType: 'transport_rejection',
    }
  }

  if (rawBody.length === 0) {
    return { kind, status: response.status, envelopeType: 'empty' }
  }

  let decoded: unknown
  try {
    decoded = Presentation.decode<unknown>(rawBody)
  } catch {
    return { kind, status: response.status, envelopeType: 'non_ejson' }
  }

  if (!isPlainRecord(decoded)) {
    return { kind, status: response.status, envelopeType: 'non_ejson' }
  }

  if (decoded.type === 'result') {
    const summary = summarizeValue(decoded.result)
    return {
      kind,
      status: response.status,
      envelopeType: 'result',
      ...(summary === undefined ? {} : { resultSummary: summary }),
    }
  }

  if (decoded.type === 'error') {
    return {
      kind,
      status: response.status,
      envelopeType: 'error',
      ...(typeof decoded.message === 'string'
        ? { errorMessage: decoded.message }
        : {}),
    }
  }

  return { kind, status: response.status, envelopeType: 'non_ejson' }
}

/**
 * Creates a real loopback `DifferentialTargetExecutor` backed by a running
 * conformance target (`ts`, `py`, or `go`).
 */
export function createLoopbackTargetExecutor(
  target: RunningConformanceTarget,
): DifferentialTargetExecutor {
  return {
    name: target.target,
    async executeTrace(
      setup: ProtocolSetup,
      actions: readonly FuzzAction[],
      actionTimeoutMs = DEFAULT_ACTION_TIMEOUT_MS,
    ): Promise<TraceExecutionResult> {
      const configResponse = await fetch(
        `${target.controlBaseUrl}${CONTROL_PATHS.CONFIGURE}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(setup),
          signal: AbortSignal.timeout(actionTimeoutMs),
        },
      )

      if (!configResponse.ok) {
        throw new Error(
          `Target "${target.target}" configure failed (${configResponse.status}): ${await configResponse.text()}`,
        )
      }

      const configJson = (await configResponse.json()) as {
        ok: boolean
        wirePort?: number
        error?: string
      }
      if (!configJson.ok) {
        throw new Error(
          `Target "${target.target}" configure returned ok=false: ${configJson.error ?? 'unknown'}`,
        )
      }

      const wireBaseUrl =
        configJson.wirePort !== undefined
          ? `http://127.0.0.1:${configJson.wirePort}`
          : target.controlBaseUrl

      const slots = new Map<ClientSlot, FuzzSocket>()
      const touchedRooms = new Map<string, { channel: string; event: string }>()
      const observations: NormalizedStepObservation[] = []
      let stepCounter = 0

      try {
        for (const action of actions) {
          stepCounter += 1

          switch (action.kind) {
            case 'http.rpc': {
              const token = resolveToken(action.token)
              const headers: Record<string, string> = {
                'content-type': 'text/plain',
                ...buildOriginHeaders(action.origin),
                ...(token ? { 'x-api-key': `Bearer ${token}` } : {}),
              }
              const body = Presentation.encode({
                context: {},
                payload: {
                  method: action.method,
                  params: { tag: action.payloadTag },
                  ...(action.voidCall ? { void: true } : {}),
                },
              })

              const response = await fetch(`${wireBaseUrl}/__h`, {
                method: 'POST',
                headers,
                body,
                signal: AbortSignal.timeout(actionTimeoutMs),
              })
              observations.push(await normalizeHttpResponse('http.rpc', response))
              break
            }

            case 'http.raw': {
              const headers: Record<string, string> = {
                'content-type': 'text/plain',
                ...buildOriginHeaders(action.origin),
              }
              let body: string
              if (action.variant === 'malformed_json') {
                body = '{not-valid-ejson'
              } else if (action.variant === 'missing_payload') {
                body = '{}'
              } else if (action.variant === 'oversized_body') {
                body = 'x'.repeat(OVERSIZED_HTTP_BODY_BYTES)
              } else {
                body = '{"context":{},"payload":{"method":"pub.echo","params":{"__proto__":{"polluted":true}}}}'
              }

              const response = await fetch(`${wireBaseUrl}/__h`, {
                method: 'POST',
                headers,
                body,
                signal: AbortSignal.timeout(actionTimeoutMs),
              })
              observations.push(await normalizeHttpResponse('http.raw', response))
              break
            }

            case 'ws.connect': {
              let uuid = `fuzz-${action.slot}-${stepCounter}`
              if (action.uuidMode === 'collide_c0') {
                uuid = slots.get('c0')?.uuid ?? uuid
              } else if (action.uuidMode === 'collide_c1') {
                uuid = slots.get('c1')?.uuid ?? uuid
              }

              const token = resolveToken(action.token)
              const query: Record<string, string> = {
                uuid,
                ...(token ? { token } : {}),
              }

              const connected = await openFuzzSocket(
                action.slot,
                uuid,
                wireBaseUrl,
                query,
                buildOriginHeaders(action.origin),
                actionTimeoutMs,
              )

              if (connected.rejected) {
                observations.push({
                  kind: 'ws.connect',
                  upgradeRejected: true,
                  upgradeStatus: connected.status,
                })
                break
              }

              const existing = slots.get(action.slot)
              if (existing && existing.isOpen) {
                existing.close()
                await existing.waitForClose(actionTimeoutMs).catch(() => undefined)
              }
              slots.set(action.slot, connected.socket)
              observations.push({
                kind: 'ws.connect',
                upgradeRejected: false,
                authenticated: connected.authenticated,
              })
              break
            }

            case 'ws.rpc': {
              const socket = slots.get(action.slot)
              if (!socket || !socket.isOpen) {
                observations.push({ kind: 'ws.rpc', skipped: true })
                break
              }

              const { response } = await socket.runRpcWithEventDrain(
                `rpc-${stepCounter}`,
                action.method,
                { tag: action.payloadTag },
                actionTimeoutMs,
              )

              if (typeof response.error === 'string') {
                observations.push({
                  kind: 'ws.rpc',
                  skipped: false,
                  outcome: 'error',
                  errorMessage: response.error,
                })
              } else {
                const summary = summarizeValue(response.result)
                observations.push({
                  kind: 'ws.rpc',
                  skipped: false,
                  outcome: 'result',
                  ...(summary === undefined ? {} : { resultSummary: summary }),
                })
              }
              break
            }

            case 'ws.subscribe': {
              const socket = slots.get(action.slot)
              if (!socket || !socket.isOpen) {
                observations.push({ kind: 'ws.subscribe', skipped: true })
                break
              }

              touchedRooms.set(`${action.channel}\0${action.event}`, {
                channel: action.channel,
                event: action.event,
              })

              const { response } = await socket.runRpcWithEventDrain(
                `sub-${stepCounter}`,
                'rpc:on',
                { events: [action.event], channel: action.channel },
                actionTimeoutMs,
              )
              const resultObj = isPlainRecord(response.result)
                ? response.result
                : undefined
              observations.push({
                kind: 'ws.subscribe',
                skipped: false,
                subscribed: resultObj?.[action.event] === true,
              })
              break
            }

            case 'ws.logout': {
              const socket = slots.get(action.slot)
              if (!socket || !socket.isOpen) {
                observations.push({ kind: 'ws.logout', skipped: true })
                break
              }

              const { response } = await socket.runRpcWithEventDrain(
                `logout-${stepCounter}`,
                'rpc:logout',
                undefined,
                actionTimeoutMs,
              )
              observations.push({
                kind: 'ws.logout',
                skipped: false,
                acknowledged: !('error' in response && response.error),
              })
              break
            }

            case 'ws.malformed': {
              const socket = slots.get(action.slot)
              if (!socket || !socket.isOpen) {
                observations.push({ kind: 'ws.malformed', skipped: true })
                break
              }

              if (action.variant === 'invalid_json') {
                socket.sendRaw('{not-valid-json')
              } else if (action.variant === 'non_object') {
                socket.sendRaw('[]')
              } else if (action.variant === 'missing_id') {
                socket.sendRaw('{"t":"rpc","method":"pub.marker"}')
              } else {
                socket.sendRaw(
                  `{"t":"rpc","id":"proto-${stepCounter}","method":"pub.echo","params":{"__proto__":{"polluted":true}}}`,
                )
              }

              const fence = await socket.runRpcWithEventDrain(
                `fence-${stepCounter}`,
                'pub.marker',
                undefined,
                actionTimeoutMs,
              )
              observations.push({
                kind: 'ws.malformed',
                skipped: false,
                survivedFence: fence.response.result === 'ok',
              })
              break
            }

            case 'ws.oversized': {
              const socket = slots.get(action.slot)
              if (!socket || !socket.isOpen) {
                observations.push({ kind: 'ws.oversized', skipped: true })
                break
              }

              socket.sendRaw('x'.repeat(OVERSIZED_WS_MESSAGE_BYTES))
              const closed = await socket.waitForClose(actionTimeoutMs)
              slots.delete(action.slot)
              observations.push({
                kind: 'ws.oversized',
                skipped: false,
                closed: true,
                closeCode: closed.code,
              })
              break
            }

            case 'server.emit': {
              const emitResponse = await fetch(
                `${target.controlBaseUrl}${CONTROL_PATHS.EMIT}`,
                {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({
                    channel: action.channel,
                    event: action.event,
                    params: { tag: action.payloadTag },
                  }),
                  signal: AbortSignal.timeout(actionTimeoutMs),
                },
              )

              if (!emitResponse.ok) {
                throw new Error(
                  `Control emit failed (${emitResponse.status}): ${await emitResponse.text()}`,
                )
              }

              const deliveredToSlots: ClientSlot[] = []
              for (const slot of FUZZ_CLIENT_SLOTS) {
                const socket = slots.get(slot)
                if (!socket || !socket.isOpen) continue

                const { events } = await socket.runRpcWithEventDrain(
                  `emit-fence-${stepCounter}-${slot}`,
                  'pub.marker',
                  undefined,
                  actionTimeoutMs,
                )
                const matched = events.some(
                  ev =>
                    ev.event === action.event &&
                    ev.channel === action.channel &&
                    isPlainRecord(ev.params) &&
                    ev.params.tag === action.payloadTag,
                )
                if (matched) {
                  deliveredToSlots.push(slot)
                }
              }

              observations.push({
                kind: 'server.emit',
                deliveredToSlots,
              })
              break
            }

            case 'ws.disconnect': {
              const socket = slots.get(action.slot)
              if (!socket || !socket.isOpen) {
                observations.push({ kind: 'ws.disconnect', skipped: true })
                break
              }
              socket.close()
              await socket.waitForClose(actionTimeoutMs).catch(() => undefined)
              slots.delete(action.slot)
              observations.push({ kind: 'ws.disconnect', skipped: false })
              break
            }
          }
        }
      } finally {
        for (const socket of slots.values()) {
          socket.close()
        }
        await Promise.allSettled(
          Array.from(slots.values()).map(socket =>
            socket.waitForClose(actionTimeoutMs).catch(() => undefined),
          ),
        )
        slots.clear()
      }

      let clientCount = -1
      for (let attempt = 0; attempt < CLEANUP_POLL_ATTEMPTS; attempt += 1) {
        const inspectClients = await inspectControlPlane(
          target.controlBaseUrl,
          { kind: 'clientCount' },
          actionTimeoutMs,
        )
        clientCount =
          typeof inspectClients.clientCount === 'number'
            ? inspectClients.clientCount
            : -1
        if (clientCount === 0) break
        await new Promise(resolve => setTimeout(resolve, CLEANUP_POLL_INTERVAL_MS))
      }

      const leakedRooms: string[] = []
      for (const room of touchedRooms.values()) {
        const inspectRoom = await inspectControlPlane(
          target.controlBaseUrl,
          { kind: 'roomSize', channel: room.channel, event: room.event },
          actionTimeoutMs,
        )
        if (inspectRoom.roomSize !== 0) {
          leakedRooms.push(`${room.channel}:${room.event}=${String(inspectRoom.roomSize)}`)
        }
      }

      return {
        observations,
        cleanup: {
          clientCount,
          leakedRooms,
        },
      }
    },
  }
}

// ---------------------------------------------------------------------------
// Oracles: Security State Machine & Differential Equivalence
// ---------------------------------------------------------------------------

interface SlotSecurityState {
  connected: boolean
  authenticated: boolean
  subscribed: Set<string>
}

function isProtectedEvent(event: FuzzEvent): boolean {
  return event === 'secret.alert' || event === 'user.notice'
}

/**
 * Evaluates protocol security invariants and resource-cleanup invariants on a
 * single target's trace execution. Returns an empty array when all hold.
 */
export function evaluateSecurityInvariants(
  actions: readonly FuzzAction[],
  result: TraceExecutionResult,
  targetName = 'target',
): string[] {
  const violations: string[] = []

  if (result.observations.length !== actions.length) {
    violations.push(
      `[${targetName}] observation count ${result.observations.length} != action count ${actions.length}`,
    )
    return violations
  }

  const slotStates = new Map<ClientSlot, SlotSecurityState>(
    FUZZ_CLIENT_SLOTS.map(slot => [
      slot,
      { connected: false, authenticated: false, subscribed: new Set<string>() },
    ]),
  )

  // Track anonymous cached results per payloadTag once populated without prior interference.
  const anonCacheObserved = new Map<string, number>()

  for (let i = 0; i < actions.length; i += 1) {
    const action = actions[i]!
    const obs = result.observations[i]!

    if (obs.kind !== action.kind) {
      violations.push(
        `[${targetName}] step #${i}: observation kind "${obs.kind}" != action kind "${action.kind}"`,
      )
      continue
    }

    switch (action.kind) {
      case 'http.rpc': {
        const httpObs = obs as Extract<NormalizedStepObservation, { kind: 'http.rpc' }>
        if (action.origin !== 'allowed') {
          if (httpObs.status !== 403) {
            violations.push(
              `[${targetName}] step #${i}: disallowed HTTP origin "${action.origin}" returned status ${httpObs.status} instead of 403`,
            )
          }
          break
        }

        if (httpObs.status === 429) break

        if (action.method === 'priv.whoami' && action.token !== 'valid') {
          if (!action.voidCall && httpObs.envelopeType === 'result') {
            violations.push(
              `[${targetName}] step #${i}: unauthenticated HTTP priv.whoami succeeded`,
            )
          }
          if (action.voidCall && httpObs.envelopeType !== 'empty') {
            violations.push(
              `[${targetName}] step #${i}: HTTP void error for priv.whoami was not suppressed`,
            )
          }
        }

        if (
          action.method === 'pub.cached' &&
          !action.voidCall &&
          httpObs.envelopeType === 'result' &&
          typeof httpObs.resultSummary === 'number'
        ) {
          if (action.token === 'valid') {
            const cachedVal = anonCacheObserved.get(action.payloadTag)
            if (cachedVal !== undefined && httpObs.resultSummary === cachedVal) {
              violations.push(
                `[${targetName}] step #${i}: authenticated HTTP pub.cached reused anonymous cached value ${cachedVal}`,
              )
            }
          } else {
            const existing = anonCacheObserved.get(action.payloadTag)
            if (existing === undefined) {
              anonCacheObserved.set(action.payloadTag, httpObs.resultSummary)
            } else if (httpObs.resultSummary !== existing) {
              violations.push(
                `[${targetName}] step #${i}: anonymous HTTP pub.cached drifted from ${existing} to ${httpObs.resultSummary}`,
              )
            }
          }
        }
        break
      }

      case 'http.raw': {
        const rawObs = obs as Extract<NormalizedStepObservation, { kind: 'http.raw' }>
        if (action.origin !== 'allowed') {
          if (rawObs.status !== 403) {
            violations.push(
              `[${targetName}] step #${i}: disallowed HTTP raw origin returned ${rawObs.status} instead of 403`,
            )
          }
          break
        }
        if (action.variant === 'oversized_body' && rawObs.status !== 413) {
          violations.push(
            `[${targetName}] step #${i}: oversized HTTP body returned ${rawObs.status} instead of 413`,
          )
        }
        if (
          action.variant === 'proto_payload' &&
          ({} as { polluted?: unknown }).polluted !== undefined
        ) {
          violations.push(`[${targetName}] step #${i}: Object.prototype polluted via http.raw`)
        }
        break
      }

      case 'ws.connect': {
        const wsObs = obs as Extract<NormalizedStepObservation, { kind: 'ws.connect' }>
        if (action.origin !== 'allowed') {
          if (!wsObs.upgradeRejected || wsObs.upgradeStatus !== 403) {
            violations.push(
              `[${targetName}] step #${i}: disallowed WS origin "${action.origin}" was not rejected with 403`,
            )
          }
          break
        }
        if (wsObs.upgradeRejected) {
          violations.push(
            `[${targetName}] step #${i}: allowed WS origin unexpectedly rejected (${wsObs.upgradeStatus})`,
          )
          break
        }

        const expectedAuth = action.token === 'valid'
        if (wsObs.authenticated !== expectedAuth) {
          violations.push(
            `[${targetName}] step #${i}: WS auth expected ${expectedAuth} for token="${action.token}", got ${wsObs.authenticated}`,
          )
        }

        const state = slotStates.get(action.slot)!
        state.connected = true
        state.authenticated = Boolean(wsObs.authenticated)
        state.subscribed.clear()
        break
      }

      case 'ws.rpc': {
        const rpcObs = obs as Extract<NormalizedStepObservation, { kind: 'ws.rpc' }>
        const state = slotStates.get(action.slot)!
        if (!state.connected) break
        if (rpcObs.skipped) {
          violations.push(
            `[${targetName}] step #${i}: live slot ${action.slot} unexpectedly disconnected (possible UUID collision eviction or crash)`,
          )
          break
        }

        if (
          action.method === 'priv.whoami' &&
          !state.authenticated &&
          rpcObs.outcome !== 'error'
        ) {
          violations.push(
            `[${targetName}] step #${i}: unauthenticated slot ${action.slot} succeeded on priv.whoami`,
          )
        }

        if (
          action.method === 'pub.cached' &&
          rpcObs.outcome === 'result' &&
          typeof rpcObs.resultSummary === 'number'
        ) {
          if (state.authenticated) {
            const cachedVal = anonCacheObserved.get(action.payloadTag)
            if (cachedVal !== undefined && rpcObs.resultSummary === cachedVal) {
              violations.push(
                `[${targetName}] step #${i}: authenticated WS pub.cached reused anonymous cached value ${cachedVal}`,
              )
            }
          } else {
            const existing = anonCacheObserved.get(action.payloadTag)
            if (existing === undefined) {
              anonCacheObserved.set(action.payloadTag, rpcObs.resultSummary)
            } else if (rpcObs.resultSummary !== existing) {
              violations.push(
                `[${targetName}] step #${i}: anonymous WS pub.cached drifted from ${existing} to ${rpcObs.resultSummary}`,
              )
            }
          }
        }
        break
      }

      case 'ws.subscribe': {
        const subObs = obs as Extract<NormalizedStepObservation, { kind: 'ws.subscribe' }>
        const state = slotStates.get(action.slot)!
        if (!state.connected) break
        if (subObs.skipped) {
          violations.push(
            `[${targetName}] step #${i}: live slot ${action.slot} missing during ws.subscribe`,
          )
          break
        }

        if (isProtectedEvent(action.event) && !state.authenticated && subObs.subscribed) {
          violations.push(
            `[${targetName}] step #${i}: unauthenticated slot ${action.slot} subscribed to protected event "${action.event}"`,
          )
        }

        if (subObs.subscribed) {
          state.subscribed.add(`${action.channel}\0${action.event}`)
        }
        break
      }

      case 'ws.logout': {
        const outObs = obs as Extract<NormalizedStepObservation, { kind: 'ws.logout' }>
        const state = slotStates.get(action.slot)!
        if (!state.connected) break
        if (outObs.skipped) {
          violations.push(
            `[${targetName}] step #${i}: live slot ${action.slot} missing during ws.logout`,
          )
          break
        }
        state.authenticated = false
        state.subscribed.clear()
        break
      }

      case 'ws.malformed': {
        const malObs = obs as Extract<NormalizedStepObservation, { kind: 'ws.malformed' }>
        const state = slotStates.get(action.slot)!
        if (!state.connected) break
        if (malObs.skipped || malObs.survivedFence !== true) {
          violations.push(
            `[${targetName}] step #${i}: slot ${action.slot} failed causal fence after ws.malformed (${action.variant})`,
          )
        }
        break
      }

      case 'ws.oversized': {
        const overObs = obs as Extract<NormalizedStepObservation, { kind: 'ws.oversized' }>
        const state = slotStates.get(action.slot)!
        if (!state.connected) break
        if (overObs.skipped || overObs.closeCode !== 1009) {
          violations.push(
            `[${targetName}] step #${i}: oversized WS frame closed with ${String(overObs.closeCode)} instead of 1009`,
          )
        }
        state.connected = false
        state.authenticated = false
        state.subscribed.clear()
        break
      }

      case 'server.emit': {
        const emitObs = obs as Extract<NormalizedStepObservation, { kind: 'server.emit' }>
        const delivered = new Set(emitObs.deliveredToSlots)
        const roomKey = `${action.channel}\0${action.event}`

        for (const slot of FUZZ_CLIENT_SLOTS) {
          const state = slotStates.get(slot)!
          const wasDelivered = delivered.has(slot)

          if (wasDelivered && (!state.connected || !state.subscribed.has(roomKey))) {
            violations.push(
              `[${targetName}] step #${i}: unauthorized/unsubscribed delivery of (${action.channel}, ${action.event}) to slot ${slot}`,
            )
          }
          if (wasDelivered && isProtectedEvent(action.event) && !state.authenticated) {
            violations.push(
              `[${targetName}] step #${i}: protected event (${action.channel}, ${action.event}) delivered to unauthenticated/logged-out slot ${slot}`,
            )
          }
          if (
            !wasDelivered &&
            state.connected &&
            state.subscribed.has(roomKey) &&
            (!isProtectedEvent(action.event) || state.authenticated)
          ) {
            violations.push(
              `[${targetName}] step #${i}: subscribed slot ${slot} missed event (${action.channel}, ${action.event})`,
            )
          }
        }
        break
      }

      case 'ws.disconnect': {
        const state = slotStates.get(action.slot)!
        state.connected = false
        state.authenticated = false
        state.subscribed.clear()
        break
      }
    }
  }

  if (result.cleanup.clientCount !== 0) {
    violations.push(
      `[${targetName}] leaked active clientCount=${result.cleanup.clientCount} after disconnect`,
    )
  }
  if (result.cleanup.leakedRooms.length > 0) {
    violations.push(
      `[${targetName}] leaked non-empty rooms after disconnect: ${result.cleanup.leakedRooms.join(', ')}`,
    )
  }

  return violations
}

/**
 * Compares normalized observations across all executed runtimes and reports
 * any cross-runtime parity divergence.
 */
export function compareTargetObservations(
  actions: readonly FuzzAction[],
  resultsByTarget: ReadonlyMap<string, TraceExecutionResult>,
): string[] {
  const entries = Array.from(resultsByTarget.entries())
  if (entries.length < 2) return []

  const [baselineName, baselineResult] = entries[0]!
  const divergences: string[] = []

  for (let rowIdx = 1; rowIdx < entries.length; rowIdx += 1) {
    const [otherName, otherResult] = entries[rowIdx]!
    const count = Math.max(
      baselineResult.observations.length,
      otherResult.observations.length,
    )

    for (let i = 0; i < count; i += 1) {
      const a = baselineResult.observations[i]
      const b = otherResult.observations[i]
      if (JSON.stringify(a) !== JSON.stringify(b)) {
        divergences.push(
          `Step #${i} (${actions[i]?.kind ?? 'unknown'}) diverged between ${baselineName} and ${otherName}: ${JSON.stringify(a)} vs ${JSON.stringify(b)}`,
        )
      }
    }
  }

  return divergences
}

// ---------------------------------------------------------------------------
// Deterministic Delta Minimizer & TFTest IR v1 Exporter
// ---------------------------------------------------------------------------

/**
 * Deterministic ddmin delta-minimizer returning a 1-minimal failing subsequence.
 */
export async function minimizeFailingTrace(
  actions: readonly FuzzAction[],
  fails: (candidate: readonly FuzzAction[]) => Promise<boolean>,
  maxIterations = 256,
): Promise<FuzzAction[]> {
  let current = [...actions]
  if (current.length <= 1) return current

  let chunkCount = 2
  let iterations = 0

  while (current.length > 1 && iterations < maxIterations) {
    const chunkSize = Math.max(1, Math.floor(current.length / chunkCount))
    let reduced = false

    for (let start = 0; start < current.length; start += chunkSize) {
      if (iterations >= maxIterations) break
      iterations += 1

      const candidate = [
        ...current.slice(0, start),
        ...current.slice(start + chunkSize),
      ]
      if (candidate.length === 0) continue

      if (await fails(candidate)) {
        current = candidate
        chunkCount = Math.max(2, chunkCount - 1)
        reduced = true
        break
      }
    }

    if (!reduced) {
      if (chunkCount >= current.length) break
      chunkCount = Math.min(current.length, chunkCount * 2)
    }
  }

  return current
}

/**
 * Translates a trace into a schema-validated `TFTest IR v1` `protocol-scenario`.
 */
export function exportTraceToIrScenario(input: {
  readonly seed: number
  readonly setup: ProtocolSetup
  readonly actions: readonly FuzzAction[]
  readonly summary: string
}): ProtocolScenarioDocument {
  const steps: ProtocolStep[] = []
  const connectedSlots = new Map<ClientSlot, string>()
  let seq = 0

  for (const action of input.actions) {
    seq += 1

    switch (action.kind) {
      case 'http.rpc': {
        const token = resolveToken(action.token)
        const headers: Record<string, string> = {
          ...buildOriginHeaders(action.origin),
          ...(token ? { 'x-api-key': `Bearer ${token}` } : {}),
        }
        steps.push({
          op: 'http.rpc',
          ...(Object.keys(headers).length === 0 ? {} : { headers }),
          method: action.method,
          params: { tag: action.payloadTag },
          ...(action.voidCall ? { void: true } : {}),
          expectStatus: action.origin === 'allowed' ? 200 : 403,
        })
        break
      }

      case 'http.raw': {
        const headers: Record<string, string> = {
          'content-type': 'text/plain',
          ...buildOriginHeaders(action.origin),
        }
        let body: NonNullable<
          Extract<ProtocolStep, { op: 'http.request' }>['body']
        >
        if (action.variant === 'malformed_json') {
          body = '{not-valid-ejson'
        } else if (action.variant === 'missing_payload') {
          body = '{}'
        } else if (action.variant === 'oversized_body') {
          body = { $repeat: { char: 'x', count: OVERSIZED_HTTP_BODY_BYTES } }
        } else {
          body = '{"context":{},"payload":{"method":"pub.echo","params":{"__proto__":{"polluted":true}}}}'
        }
        steps.push({
          op: 'http.request',
          method: 'POST',
          path: '/__h',
          headers,
          body,
          expectStatus:
            action.origin !== 'allowed'
              ? 403
              : action.variant === 'oversized_body'
                ? 413
                : 200,
        })
        break
      }

      case 'ws.connect': {
        const prevAlias = connectedSlots.get(action.slot)
        const alias = `${action.slot}_${seq}`
        let uuid = `fuzz-${action.slot}-${seq}`
        if (action.uuidMode === 'collide_c0') {
          uuid = connectedSlots.get('c0') ? `fuzz-c0-${seq}` : uuid
        } else if (action.uuidMode === 'collide_c1') {
          uuid = connectedSlots.get('c1') ? `fuzz-c1-${seq}` : uuid
        }
        const token = resolveToken(action.token)
        const headers = buildOriginHeaders(action.origin)

        if (action.origin !== 'allowed') {
          steps.push({
            op: 'ws.connect',
            as: alias,
            query: { uuid, ...(token ? { token } : {}) },
            ...(Object.keys(headers).length === 0 ? {} : { headers }),
            expectUpgradeStatus: 403,
          })
          break
        }

        if (prevAlias) {
          steps.push({ op: 'ws.disconnect', client: prevAlias })
        }
        connectedSlots.set(action.slot, alias)
        steps.push({
          op: 'ws.connect',
          as: alias,
          query: { uuid, ...(token ? { token } : {}) },
          headers,
          expectFrame: {
            t: 'auth',
            authenticated: action.token === 'valid',
          },
        })
        break
      }

      case 'ws.rpc': {
        const alias = connectedSlots.get(action.slot)
        if (!alias) break
        const id = `rpc_${seq}`
        steps.push({
          op: 'ws.send',
          client: alias,
          frame: {
            t: 'rpc',
            id,
            method: action.method,
            params: { tag: action.payloadTag },
          },
        })
        steps.push({
          op: 'ws.expectFrame',
          client: alias,
          match: { t: 'rpc:res', id },
        })
        break
      }

      case 'ws.subscribe': {
        const alias = connectedSlots.get(action.slot)
        if (!alias) break
        const id = `sub_${seq}`
        steps.push({
          op: 'ws.send',
          client: alias,
          frame: {
            t: 'rpc',
            id,
            method: 'rpc:on',
            params: { events: [action.event], channel: action.channel },
          },
        })
        steps.push({
          op: 'ws.expectFrame',
          client: alias,
          match: { t: 'rpc:res', id },
        })
        break
      }

      case 'ws.logout': {
        const alias = connectedSlots.get(action.slot)
        if (!alias) break
        const id = `logout_${seq}`
        steps.push({
          op: 'ws.send',
          client: alias,
          frame: { t: 'rpc', id, method: 'rpc:logout' },
        })
        steps.push({
          op: 'ws.expectFrame',
          client: alias,
          match: { t: 'rpc:res', id },
        })
        break
      }

      case 'ws.malformed': {
        const alias = connectedSlots.get(action.slot)
        if (!alias) break
        const text =
          action.variant === 'invalid_json'
            ? '{not-valid-json'
            : action.variant === 'non_object'
              ? '[]'
              : action.variant === 'missing_id'
                ? '{"t":"rpc","method":"pub.marker"}'
                : `{"t":"rpc","id":"proto_${seq}","method":"pub.echo","params":{"__proto__":{"polluted":true}}}`
        steps.push({ op: 'ws.sendRaw', client: alias, text })
        const fenceId = `fence_${seq}`
        steps.push({
          op: 'ws.send',
          client: alias,
          frame: { t: 'rpc', id: fenceId, method: 'pub.marker' },
        })
        steps.push({
          op: 'ws.expectFrame',
          client: alias,
          match: { t: 'rpc:res', id: fenceId, result: 'ok' },
        })
        break
      }

      case 'ws.oversized': {
        const alias = connectedSlots.get(action.slot)
        if (!alias) break
        steps.push({
          op: 'ws.sendRaw',
          client: alias,
          text: { $repeat: { char: 'x', count: OVERSIZED_WS_MESSAGE_BYTES } },
        })
        steps.push({ op: 'ws.expectClose', client: alias, code: 1009 })
        connectedSlots.delete(action.slot)
        break
      }

      case 'server.emit': {
        steps.push({
          op: 'server.emit',
          channel: action.channel,
          event: action.event,
          params: { tag: action.payloadTag },
        })
        break
      }

      case 'ws.disconnect': {
        const alias = connectedSlots.get(action.slot)
        if (!alias) break
        steps.push({ op: 'ws.disconnect', client: alias })
        connectedSlots.delete(action.slot)
        break
      }
    }
  }

  for (const alias of connectedSlots.values()) {
    steps.push({ op: 'ws.disconnect', client: alias })
  }

  if (steps.length === 0) {
    steps.push({
      op: 'server.inspect',
      query: { kind: 'clientCount' },
      match: { clientCount: 0 },
    })
  }

  const document: ProtocolScenarioDocument = {
    schemaVersion: TFTEST_IR_SCHEMA_VERSION,
    kind: 'protocol-scenario',
    id: `security.fuzz.seed-${input.seed}`,
    title: `Differential fuzz reproducer (seed ${input.seed}): ${input.summary.slice(0, 120)}`,
    protocolRefs: ['PROTOCOL.md#2', 'PROTOCOL.md#8'],
    requires: ['http', 'ws', 'auth', 'rooms', 'origin_admission', 'body_limit', 'frame_size_limit'],
    setup: input.setup,
    steps,
  }

  return ProtocolScenarioDocumentSchema.parse(document)
}

// ---------------------------------------------------------------------------
// Orchestrator: Run Seed -> Check Oracles -> Minimize & Export Reproducer
// ---------------------------------------------------------------------------

async function evaluateCandidate(
  executors: readonly DifferentialTargetExecutor[],
  setup: ProtocolSetup,
  actions: readonly FuzzAction[],
  actionTimeoutMs: number,
): Promise<{
  readonly violations: string[]
  readonly resultsByTarget: Map<string, TraceExecutionResult>
}> {
  const resultsByTarget = new Map<string, TraceExecutionResult>()
  const violations: string[] = []

  const settled = await Promise.all(
    executors.map(async executor => {
      try {
        const result = await executor.executeTrace(setup, actions, actionTimeoutMs)
        return { name: executor.name, ok: true as const, result }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return { name: executor.name, ok: false as const, message }
      }
    }),
  )

  for (const entry of settled) {
    if (!entry.ok) {
      violations.push(`[${entry.name}] execution error: ${entry.message}`)
      continue
    }
    resultsByTarget.set(entry.name, entry.result)
    violations.push(...evaluateSecurityInvariants(actions, entry.result, entry.name))
  }

  if (resultsByTarget.size >= 2) {
    violations.push(...compareTargetObservations(actions, resultsByTarget))
  }

  return { violations, resultsByTarget }
}

/**
 * Executes one differential fuzz seed across all configured target executors.
 * When any oracle fails, delta-minimizes the failing action sequence and
 * builds (optionally writes) a schema-valid `TFTest IR v1` reproducer.
 */
export async function runDifferentialFuzzSeed(
  options: DifferentialSeedRunOptions,
): Promise<DifferentialSeedRunResult> {
  const setup = options.setup ?? FUZZ_STATEFUL_SETUP
  const stepCount = options.stepCount ?? 24
  const actionTimeoutMs = options.actionTimeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS
  const actions =
    options.actions ?? generateStatefulFuzzTrace(options.seed, stepCount)

  const initial = await evaluateCandidate(
    options.executors,
    setup,
    actions,
    actionTimeoutMs,
  )

  if (initial.violations.length === 0) {
    return {
      ok: true,
      seed: options.seed,
      actions,
      resultsByTarget: initial.resultsByTarget,
    }
  }

  const minimizedActions = await minimizeFailingTrace(actions, async candidate => {
    const check = await evaluateCandidate(
      options.executors,
      setup,
      candidate,
      actionTimeoutMs,
    )
    return check.violations.length > 0
  })

  const reproducerDocument = exportTraceToIrScenario({
    seed: options.seed,
    setup,
    actions: minimizedActions,
    summary: initial.violations[0] ?? 'differential fuzz failure',
  })

  let reproducerPath: string | undefined
  if (options.outputDir) {
    await fs.mkdir(options.outputDir, { recursive: true })
    reproducerPath = path.join(
      options.outputDir,
      `fuzz-seed-${options.seed}.ir.json`,
    )
    await fs.writeFile(
      reproducerPath,
      `${JSON.stringify(reproducerDocument, null, 2)}\n`,
      'utf8',
    )
  }

  return {
    ok: false,
    seed: options.seed,
    actions,
    violations: initial.violations,
    minimizedActions,
    reproducerDocument,
    ...(reproducerPath === undefined ? {} : { reproducerPath }),
  }
}

export type { ConformanceTarget }
