import type {
  BenchmarkMode,
  LatencyStats,
  ScenarioConfig,
  ScenarioId,
} from './types.ts'
import { SCENARIO_IDS } from './types.ts'

export const BENCHMARK_METHODS = {
  ECHO: 'bench.echo',
  CRUD_UPDATE: 'bench.crudUpdate',
  LARGE_EJSON: 'bench.largeEjson',
  CACHED_READ: 'bench.cachedRead',
  VOID_TRACK: 'bench.voidTrack',
  VOID_BARRIER: 'bench.voidBarrier',
} as const

export const BENCHMARK_CONFIG_CONSTANTS = {
  AUTH_TOKEN_EXPIRY_MINUTES: 60,
  CRUD_RECORD_POOL_SIZE: 1000,
  LARGE_EJSON_RECORD_COUNT: 50,
  LARGE_EJSON_BINARY_BYTES: 256,
  WS_VOID_BATCH_SIZE: 32,
  WS_CONCURRENT_CLIENTS: 16,
  WS_CONCURRENT_INFLIGHT_PER_CLIENT: 4,
  HTTP_CONCURRENT_WORKERS: 16,
  HTTP_VOID_WORKERS: 8,
  PROFILER_INTERVAL_US: 100,
  CACHE_MAX_AGE_MS: 60_000,
} as const

interface ScenarioIterationScale {
  readonly seqWarmup: number
  readonly seqMeasure: number
  readonly seqProfile: number
  readonly largeWarmup: number
  readonly largeMeasure: number
  readonly largeProfile: number
  readonly httpSeqWarmup: number
  readonly httpSeqMeasure: number
  readonly httpSeqProfile: number
  readonly burstWarmup: number
  readonly burstMeasure: number
  readonly burstProfile: number
}

const ITERATION_SCALES: Record<BenchmarkMode, ScenarioIterationScale> = {
  full: {
    seqWarmup: 500,
    seqMeasure: 5000,
    seqProfile: 10000,
    largeWarmup: 150,
    largeMeasure: 1000,
    largeProfile: 1500,
    httpSeqWarmup: 150,
    httpSeqMeasure: 1500,
    httpSeqProfile: 2000,
    burstWarmup: 640,
    burstMeasure: 12800,
    burstProfile: 25600,
  },
  quick: {
    seqWarmup: 250,
    seqMeasure: 1000,
    seqProfile: 2000,
    largeWarmup: 50,
    largeMeasure: 150,
    largeProfile: 250,
    httpSeqWarmup: 50,
    httpSeqMeasure: 200,
    httpSeqProfile: 300,
    burstWarmup: 128,
    burstMeasure: 1024,
    burstProfile: 4096,
  },
}

/**
 * Deterministic 32-bit PRNG (Mulberry32) used to generate reproducible benchmark payloads.
 */
export function createSeededRng(seed: number): () => number {
  let state = seed >>> 0

  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export interface EchoPayload {
  readonly seq: number
  readonly msg: string
}

export interface CrudUpdatePayload {
  readonly id: string
  readonly title: string
  readonly count: number
  readonly tags: readonly string[]
  readonly active: boolean
}

export interface LargeEjsonRecord {
  readonly id: string
  readonly index: number
  readonly title: string
  readonly score: number
  readonly createdAt: Date
  readonly checksum: Uint8Array
  readonly pattern: RegExp
  readonly attributes: Readonly<Record<string, string | number | boolean>>
}

export interface LargeEjsonPayload {
  readonly batchId: string
  readonly issuedAt: Date
  readonly signature: Uint8Array
  readonly matcher: RegExp
  readonly items: readonly LargeEjsonRecord[]
}

export interface CachedReadPayload {
  readonly key: string
  readonly bucket: number
}

export interface VoidTrackPayload {
  readonly seq: number
  readonly source: string
}

const CRUD_TAGS = [
  'alpha',
  'beta',
  'gamma',
  'delta',
  'epsilon',
  'zeta',
  'theta',
  'omega',
] as const

const BASE_TIMESTAMP_MS = Date.UTC(2026, 11, 13, 12, 0, 0)

/**
 * Generates a small deterministic echo payload.
 */
export function buildEchoPayload(seq: number): EchoPayload {
  return {
    seq,
    msg: `echo-${seq % 97}`,
  }
}

/**
 * Generates a deterministic CRUD update payload validated by Zod on the server.
 */
export function buildCrudUpdatePayload(seq: number, seed = 42): CrudUpdatePayload {
  const rng = createSeededRng(seed + seq)
  const recordIndex = seq % BENCHMARK_CONFIG_CONSTANTS.CRUD_RECORD_POOL_SIZE
  const tagA = CRUD_TAGS[Math.floor(rng() * CRUD_TAGS.length)] ?? 'alpha'
  const tagB = CRUD_TAGS[Math.floor(rng() * CRUD_TAGS.length)] ?? 'beta'

  return {
    id: `record-${recordIndex}`,
    title: `Benchmark Item ${recordIndex} rev ${seq}`,
    count: Math.floor(rng() * 10_000),
    tags: [tagA, tagB],
    active: seq % 2 === 0,
  }
}

/**
 * Generates a ~24–40 KB nested payload exercising EJSON Date, Uint8Array, and RegExp codecs.
 */
export function buildLargeEjsonPayload(seq: number, seed = 1337): LargeEjsonPayload {
  const rng = createSeededRng(seed + seq)
  const signature = new Uint8Array(BENCHMARK_CONFIG_CONSTANTS.LARGE_EJSON_BINARY_BYTES)

  for (let i = 0; i < signature.length; i++) {
    signature[i] = Math.floor(rng() * 256)
  }

  const items: LargeEjsonRecord[] = []

  for (let i = 0; i < BENCHMARK_CONFIG_CONSTANTS.LARGE_EJSON_RECORD_COUNT; i++) {
    const checksum = new Uint8Array(32)
    for (let j = 0; j < checksum.length; j++) {
      checksum[j] = (i * 17 + j * 31 + seq) & 0xff
    }

    items.push({
      id: `item-${seq}-${i}`,
      index: i,
      title: `Structured EJSON payload entry #${i} for sequence ${seq} with metadata padding`,
      score: Math.round(rng() * 100_000) / 100,
      createdAt: new Date(BASE_TIMESTAMP_MS + (i + seq) * 1000),
      checksum,
      pattern: new RegExp(`^record-${i}-[a-z]+$`, i % 2 === 0 ? 'i' : 'g'),
      attributes: {
        region: i % 3 === 0 ? 'us-east' : i % 3 === 1 ? 'eu-west' : 'ap-south',
        tier: i % 4,
        verified: i % 2 === 0,
        note: `deterministic-attribute-${i}-${Math.floor(rng() * 999)}`,
      },
    })
  }

  return {
    batchId: `batch-${seq}`,
    issuedAt: new Date(BASE_TIMESTAMP_MS + seq * 500),
    signature,
    matcher: new RegExp(`^batch-${seq % 16}$`, 'i'),
    items,
  }
}

/**
 * Generates deterministic cache parameters for cache-hit or cache-miss runs.
 */
export function buildCachedReadPayload(seq: number, cacheHit: boolean): CachedReadPayload {
  if (cacheHit) {
    return {
      key: 'shared-hot-key',
      bucket: 1,
    }
  }

  return {
    key: `unique-key-${seq}`,
    bucket: seq,
  }
}

/**
 * Generates a small fire-and-forget void payload.
 */
export function buildVoidTrackPayload(seq: number, source: 'ws' | 'http'): VoidTrackPayload {
  return {
    seq,
    source,
  }
}

/**
 * Returns the full scenario matrix scaled for `full` or `quick` runs.
 */
export function buildScenarios(
  mode: BenchmarkMode,
  filterIds?: readonly ScenarioId[],
): readonly ScenarioConfig[] {
  const s = ITERATION_SCALES[mode]

  const all: readonly ScenarioConfig[] = [
    {
      id: 'ws-echo-seq',
      title: 'WS Echo (Sequential)',
      transport: 'ws',
      callMode: 'echo',
      authenticated: false,
      clients: 1,
      inFlightPerClient: 1,
      concurrency: 1,
      warmupCalls: s.seqWarmup,
      measureCalls: s.seqMeasure,
      profileCalls: s.seqProfile,
      description: 'Sequential minimal RPC over persistent WebSocket',
    },
    {
      id: 'http-echo-seq',
      title: 'HTTP Echo (Sequential)',
      transport: 'http',
      callMode: 'echo',
      authenticated: false,
      clients: 1,
      inFlightPerClient: 1,
      concurrency: 1,
      warmupCalls: s.httpSeqWarmup,
      measureCalls: s.httpSeqMeasure,
      profileCalls: s.httpSeqProfile,
      description: 'Sequential minimal RPC over HTTP POST /__h',
    },
    {
      id: 'ws-crud-auth-seq',
      title: 'WS Auth + Zod + Middleware CRUD (Sequential)',
      transport: 'ws',
      callMode: 'crud-auth',
      authenticated: true,
      clients: 1,
      inFlightPerClient: 1,
      concurrency: 1,
      warmupCalls: s.seqWarmup,
      measureCalls: s.seqMeasure,
      profileCalls: s.seqProfile,
      description: 'Authenticated WS RPC with Zod schema validation, 2 middlewares, and Map state update',
    },
    {
      id: 'http-crud-auth-seq',
      title: 'HTTP Auth + Zod + Middleware CRUD (Sequential)',
      transport: 'http',
      callMode: 'crud-auth',
      authenticated: true,
      clients: 1,
      inFlightPerClient: 1,
      concurrency: 1,
      warmupCalls: s.httpSeqWarmup,
      measureCalls: s.httpSeqMeasure,
      profileCalls: s.httpSeqProfile,
      description: 'Per-request JWT verification + Zod schema + 2 middlewares over HTTP POST /__h',
    },
    {
      id: 'ws-large-ejson-seq',
      title: 'WS Large Nested EJSON (Sequential)',
      transport: 'ws',
      callMode: 'large-ejson',
      authenticated: false,
      clients: 1,
      inFlightPerClient: 1,
      concurrency: 1,
      warmupCalls: s.largeWarmup,
      measureCalls: s.largeMeasure,
      profileCalls: s.largeProfile,
      description: 'Sequential ~30 KB EJSON payload with Date, Uint8Array, and RegExp over WebSocket',
    },
    {
      id: 'http-large-ejson-seq',
      title: 'HTTP Large Nested EJSON (Sequential)',
      transport: 'http',
      callMode: 'large-ejson',
      authenticated: false,
      clients: 1,
      inFlightPerClient: 1,
      concurrency: 1,
      warmupCalls: s.largeWarmup,
      measureCalls: s.largeMeasure,
      profileCalls: s.largeProfile,
      description: 'Sequential ~30 KB EJSON payload with Date, Uint8Array, and RegExp over HTTP',
    },
    {
      id: 'ws-cache-hit-seq',
      title: 'WS Anonymous Cache Hit (Sequential)',
      transport: 'ws',
      callMode: 'cache-hit',
      authenticated: false,
      clients: 1,
      inFlightPerClient: 1,
      concurrency: 1,
      warmupCalls: s.seqWarmup,
      measureCalls: s.seqMeasure,
      profileCalls: s.seqProfile,
      description: 'Anonymous cached method with constant parameters hitting server memoization',
    },
    {
      id: 'ws-cache-miss-seq',
      title: 'WS Anonymous Cache Miss (Sequential)',
      transport: 'ws',
      callMode: 'cache-miss',
      authenticated: false,
      clients: 1,
      inFlightPerClient: 1,
      concurrency: 1,
      warmupCalls: s.seqWarmup,
      measureCalls: s.seqMeasure,
      profileCalls: s.seqProfile,
      description: 'Anonymous cached method with unique parameters missing and populating LRU cache',
    },
    {
      id: 'ws-void-burst',
      title: 'WS Fire-and-Forget Void Burst',
      transport: 'ws',
      callMode: 'void-ws-batch',
      authenticated: false,
      clients: 1,
      inFlightPerClient: BENCHMARK_CONFIG_CONSTANTS.WS_VOID_BATCH_SIZE,
      concurrency: BENCHMARK_CONFIG_CONSTANTS.WS_VOID_BATCH_SIZE,
      warmupCalls: s.burstWarmup,
      measureCalls: s.burstMeasure,
      profileCalls: s.burstProfile,
      description: 'Batches of 32 WS client.void() calls drained via barrier RPC to confirm zero drops',
    },
    {
      id: 'http-void-burst',
      title: 'HTTP Fire-and-Forget Void Burst',
      transport: 'http',
      callMode: 'void-http',
      authenticated: false,
      clients: 1,
      inFlightPerClient: BENCHMARK_CONFIG_CONSTANTS.HTTP_VOID_WORKERS,
      concurrency: BENCHMARK_CONFIG_CONSTANTS.HTTP_VOID_WORKERS,
      warmupCalls: s.httpSeqWarmup,
      measureCalls: s.httpSeqMeasure,
      profileCalls: s.httpSeqProfile,
      description: '8 concurrent HTTP client.void(..., { http: true, signal }) calls',
    },
    {
      id: 'ws-crud-concurrent',
      title: 'WS Auth + Zod + Middleware CRUD (16 Clients x 4 In-Flight)',
      transport: 'ws',
      callMode: 'crud-auth',
      authenticated: true,
      clients: BENCHMARK_CONFIG_CONSTANTS.WS_CONCURRENT_CLIENTS,
      inFlightPerClient: BENCHMARK_CONFIG_CONSTANTS.WS_CONCURRENT_INFLIGHT_PER_CLIENT,
      concurrency:
        BENCHMARK_CONFIG_CONSTANTS.WS_CONCURRENT_CLIENTS *
        BENCHMARK_CONFIG_CONSTANTS.WS_CONCURRENT_INFLIGHT_PER_CLIENT,
      warmupCalls: s.burstWarmup,
      measureCalls: s.burstMeasure,
      profileCalls: s.burstProfile,
      description: '64 concurrent authenticated WS CRUD calls across 16 client sockets',
    },
    {
      id: 'http-crud-concurrent',
      title: 'HTTP Auth + Zod + Middleware CRUD (16 Concurrent Workers)',
      transport: 'http',
      callMode: 'crud-auth',
      authenticated: true,
      clients: BENCHMARK_CONFIG_CONSTANTS.HTTP_CONCURRENT_WORKERS,
      inFlightPerClient: 1,
      concurrency: BENCHMARK_CONFIG_CONSTANTS.HTTP_CONCURRENT_WORKERS,
      warmupCalls: s.httpSeqWarmup,
      measureCalls: s.httpSeqMeasure,
      profileCalls: s.httpSeqProfile,
      description: '16 concurrent HTTP authenticated CRUD workers hitting Hono + JWT verify',
    },
  ]

  if (!filterIds || filterIds.length === 0) {
    return all
  }

  const allowed = new Set(filterIds)
  return all.filter((scenario) => allowed.has(scenario.id))
}

/**
 * Validates CLI scenario filter CSV against known scenario IDs.
 */
export function parseScenarioFilter(csv: string | undefined): readonly ScenarioId[] | undefined {
  if (!csv || csv.trim().length === 0) return undefined

  const valid = new Set<string>(SCENARIO_IDS)
  const requested = csv
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0)

  for (const id of requested) {
    if (!valid.has(id)) {
      throw new Error(
        `Unknown scenario ID "${id}". Valid IDs: ${SCENARIO_IDS.join(', ')}`,
      )
    }
  }

  return requested as ScenarioId[]
}

function interpolatePercentile(sorted: readonly number[], percentile: number): number {
  if (sorted.length === 0) {
    throw new Error('Cannot compute percentile of an empty array')
  }
  if (sorted.length === 1) {
    return sorted[0] ?? 0
  }

  const rank = (percentile / 100) * (sorted.length - 1)
  const lower = Math.floor(rank)
  const upper = Math.ceil(rank)
  const fraction = rank - lower
  const lowerVal = sorted[lower] ?? 0
  const upperVal = sorted[upper] ?? lowerVal

  return lowerVal + (upperVal - lowerVal) * fraction
}

/**
 * Computes summary latency statistics (in milliseconds) from raw duration samples.
 */
export function computeLatencyStats(samplesMs: readonly number[]): LatencyStats {
  if (samplesMs.length === 0) {
    throw new Error('Cannot compute latency stats from zero samples')
  }

  const sorted = [...samplesMs].sort((a, b) => a - b)
  let sum = 0

  for (const value of sorted) {
    sum += value
  }

  const minMs = sorted[0] ?? 0
  const maxMs = sorted[sorted.length - 1] ?? 0

  return {
    count: sorted.length,
    minMs,
    meanMs: sum / sorted.length,
    p50Ms: interpolatePercentile(sorted, 50),
    p90Ms: interpolatePercentile(sorted, 90),
    p95Ms: interpolatePercentile(sorted, 95),
    p99Ms: interpolatePercentile(sorted, 99),
    maxMs,
  }
}
