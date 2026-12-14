export const BENCHMARK_SCHEMA_VERSION = 1 as const

export const TRANSPORT_KINDS = ['ws', 'http'] as const
export type TransportKind = (typeof TRANSPORT_KINDS)[number]

export const SCENARIO_IDS = [
  'ws-echo-seq',
  'http-echo-seq',
  'ws-crud-auth-seq',
  'http-crud-auth-seq',
  'ws-large-ejson-seq',
  'http-large-ejson-seq',
  'ws-cache-hit-seq',
  'ws-cache-miss-seq',
  'ws-void-burst',
  'http-void-burst',
  'ws-crud-concurrent',
  'http-crud-concurrent',
] as const

export type ScenarioId = (typeof SCENARIO_IDS)[number]

export const BENCHMARK_MODES = ['full', 'quick'] as const
export type BenchmarkMode = (typeof BENCHMARK_MODES)[number]

export const BENCHMARK_TARGETS = ['ts', 'go'] as const
export type BenchmarkTarget = (typeof BENCHMARK_TARGETS)[number]

export const SERVER_PHASES = [
  'transport-ws',
  'transport-http',
  'ejson-decode',
  'ejson-encode',
  'auth-and-context',
  'schema-validation',
  'middleware-and-dispatch',
  'method-cache',
  'telemetry-and-events',
  'handler-work',
  'gc',
  'node-runtime-other',
] as const

export type ServerPhase = (typeof SERVER_PHASES)[number]

export const CLIENT_PHASES = [
  'client-dispatch',
  'ejson-encode',
  'ejson-decode',
  'transport-ws',
  'transport-http',
  'events-and-promises',
  'gc',
  'node-runtime-other',
] as const

export type ClientPhase = (typeof CLIENT_PHASES)[number]

export type ProfileRole = 'server' | 'client'

export type BenchmarkPhase = ServerPhase | ClientPhase

export const CALL_MODE_KINDS = [
  'echo',
  'crud-auth',
  'large-ejson',
  'cache-hit',
  'cache-miss',
  'void-ws-batch',
  'void-http',
] as const

export type CallModeKind = (typeof CALL_MODE_KINDS)[number]

export interface ScenarioConfig {
  readonly id: ScenarioId
  readonly title: string
  readonly transport: TransportKind
  readonly callMode: CallModeKind
  readonly authenticated: boolean
  readonly clients: number
  readonly inFlightPerClient: number
  readonly concurrency: number
  readonly warmupCalls: number
  readonly measureCalls: number
  readonly profileCalls: number
  readonly description: string
}

export interface LatencyStats {
  readonly count: number
  readonly minMs: number
  readonly meanMs: number
  readonly p50Ms: number
  readonly p90Ms: number
  readonly p95Ms: number
  readonly p99Ms: number
  readonly maxMs: number
}

export interface ResourceDelta {
  readonly cpuUserMs: number
  readonly cpuSystemMs: number
  readonly rssDeltaBytes: number
  readonly heapUsedDeltaBytes: number
  readonly rssEndBytes: number
  readonly heapUsedEndBytes: number
}

export interface PhaseBreakdownEntry {
  readonly phase: string
  readonly selfUs: number
  readonly selfPct: number
  readonly inclusiveUs: number
  readonly inclusivePct: number
}

export interface HotspotEntry {
  readonly functionName: string
  readonly location: string
  readonly phase: string
  readonly selfUs: number
  readonly selfPct: number
  readonly inclusiveUs: number
  readonly inclusivePct: number
}

export interface ProfileSummary {
  readonly role: ProfileRole
  readonly totalUs: number
  readonly activeUs: number
  readonly idleUs: number
  readonly idlePct: number
  readonly sampleCount: number
  readonly phases: readonly PhaseBreakdownEntry[]
  readonly topHotspots: readonly HotspotEntry[]
  readonly profilePath: string
}

export interface ScenarioResult {
  readonly id: ScenarioId
  readonly title: string
  readonly transport: TransportKind
  readonly authenticated: boolean
  readonly clients: number
  readonly inFlightPerClient: number
  readonly concurrency: number
  readonly warmupCalls: number
  readonly measureCalls: number
  readonly profileCalls: number
  readonly description: string
  readonly durationMs: number
  readonly throughputCallsPerSec: number
  readonly errors: number
  readonly approxRequestBytes: number
  readonly approxResponseBytes: number
  readonly latency: LatencyStats
  readonly serverResources: ResourceDelta
  readonly clientResources: ResourceDelta
  readonly serverProfile: ProfileSummary
  readonly clientProfile: ProfileSummary
}

export interface MicroPhaseResult {
  readonly id: string
  readonly label: string
  readonly iterations: number
  readonly totalMs: number
  readonly usPerOp: number
  readonly opsPerSec: number
  readonly payloadBytes: number
}

export interface EnvironmentInfo {
  readonly date: string
  readonly generatedAt: string
  readonly gitSha: string
  readonly gitDirty: boolean
  readonly hostMachine: string
  readonly cpuModel: string
  readonly cpuCores: number
  readonly osPlatform: string
  readonly osRelease: string
  readonly nodeVersion: string
  readonly typeferryVersion: string
  readonly serverRuntime?: string
}

export interface BenchmarkRunReport {
  readonly schemaVersion: typeof BENCHMARK_SCHEMA_VERSION
  readonly generatedAt: string
  readonly date: string
  readonly mode: BenchmarkMode
  readonly environment: EnvironmentInfo
  readonly microPhases: readonly MicroPhaseResult[]
  readonly scenarios: readonly ScenarioResult[]
  readonly notes: readonly string[]
}

export interface ScenarioComparison {
  readonly id: ScenarioId
  readonly title: string
  readonly baselineThroughput: number
  readonly candidateThroughput: number
  readonly throughputDeltaPct: number
  readonly baselineP50Ms: number
  readonly candidateP50Ms: number
  readonly p50DeltaPct: number
  readonly baselineP95Ms: number
  readonly candidateP95Ms: number
  readonly p95DeltaPct: number
  readonly baselineP99Ms: number
  readonly candidateP99Ms: number
  readonly p99DeltaPct: number
  readonly serverPhaseShifts: readonly {
    readonly phase: string
    readonly baselinePct: number
    readonly candidatePct: number
    readonly deltaPctPoints: number
  }[]
}

export interface MicroPhaseComparison {
  readonly id: string
  readonly label: string
  readonly baselineUsPerOp: number
  readonly candidateUsPerOp: number
  readonly usPerOpDeltaPct: number
}

export interface BenchmarkComparison {
  readonly baselineDate: string
  readonly candidateDate: string
  readonly baselineGitSha: string
  readonly candidateGitSha: string
  readonly baselineMode: BenchmarkMode
  readonly candidateMode: BenchmarkMode
  readonly scenarios: readonly ScenarioComparison[]
  readonly microPhases: readonly MicroPhaseComparison[]
}

export interface ServerReadyInfo {
  readonly port: number
  readonly authToken: string
  readonly userId: string
}

export type ServerIpcRequest =
  | { readonly id: string; readonly type: 'init' }
  | { readonly id: string; readonly type: 'runMicroPhases'; readonly mode: BenchmarkMode }
  | { readonly id: string; readonly type: 'startProfile'; readonly scenarioId: string }
  | {
      readonly id: string
      readonly type: 'stopProfile'
      readonly scenarioId: string
      readonly profilePath: string
    }
  | { readonly id: string; readonly type: 'beginScenario'; readonly scenarioId: string }
  | { readonly id: string; readonly type: 'endScenario' }
  | { readonly id: string; readonly type: 'getVoidCount' }
  | { readonly id: string; readonly type: 'resetState' }
  | { readonly id: string; readonly type: 'shutdown' }

export type ServerIpcResponse =
  | { readonly id: string; readonly ok: true; readonly type: 'init'; readonly data: ServerReadyInfo }
  | {
      readonly id: string
      readonly ok: true
      readonly type: 'runMicroPhases'
      readonly data: readonly MicroPhaseResult[]
    }
  | { readonly id: string; readonly ok: true; readonly type: 'startProfile' }
  | {
      readonly id: string
      readonly ok: true
      readonly type: 'stopProfile'
      readonly data: ProfileSummary
    }
  | { readonly id: string; readonly ok: true; readonly type: 'beginScenario' }
  | { readonly id: string; readonly ok: true; readonly type: 'endScenario'; readonly data: ResourceDelta }
  | { readonly id: string; readonly ok: true; readonly type: 'getVoidCount'; readonly data: number }
  | { readonly id: string; readonly ok: true; readonly type: 'resetState' }
  | { readonly id: string; readonly ok: true; readonly type: 'shutdown' }
  | { readonly id: string; readonly ok: false; readonly error: string }

export type ClientIpcRequest =
  | {
      readonly id: string
      readonly type: 'prepareScenario'
      readonly port: number
      readonly authToken: string
      readonly scenario: ScenarioConfig
    }
  | {
      readonly id: string
      readonly type: 'runMeasure'
      readonly scenario: ScenarioConfig
    }
  | {
      readonly id: string
      readonly type: 'runProfile'
      readonly scenario: ScenarioConfig
      readonly profilePath: string
    }
  | { readonly id: string; readonly type: 'releaseScenario' }
  | { readonly id: string; readonly type: 'shutdown' }

export interface ClientMeasureResult {
  readonly durationMs: number
  readonly throughputCallsPerSec: number
  readonly errors: number
  readonly voidSentCount: number
  readonly approxRequestBytes: number
  readonly approxResponseBytes: number
  readonly latency: LatencyStats
  readonly clientResources: ResourceDelta
}

export type ClientIpcResponse =
  | {
      readonly id: string
      readonly ok: true
      readonly type: 'prepareScenario'
      readonly data: { readonly reqBytes: number; readonly resBytes: number }
    }
  | {
      readonly id: string
      readonly ok: true
      readonly type: 'runMeasure'
      readonly data: ClientMeasureResult
    }
  | {
      readonly id: string
      readonly ok: true
      readonly type: 'runProfile'
      readonly data: {
        readonly profile: ProfileSummary
        readonly voidSentCount: number
        readonly errors: number
      }
    }
  | { readonly id: string; readonly ok: true; readonly type: 'releaseScenario' }
  | { readonly id: string; readonly ok: true; readonly type: 'shutdown' }
  | { readonly id: string; readonly ok: false; readonly error: string }

export const FANOUT_PAYLOAD_KINDS = ['small', 'medium'] as const
export type FanoutPayloadKind = (typeof FANOUT_PAYLOAD_KINDS)[number]

export const FANOUT_SCENARIO_IDS = [
  'ws-fanout-50-small',
  'ws-fanout-50-medium',
  'ws-fanout-200-small',
  'ws-fanout-200-medium',
  'ws-fanout-500-small',
  'ws-fanout-500-medium',
] as const
export type FanoutScenarioId = (typeof FANOUT_SCENARIO_IDS)[number]

export interface FanoutScenarioConfig {
  readonly id: FanoutScenarioId
  readonly title: string
  readonly subscribers: number
  readonly payloadKind: FanoutPayloadKind
  readonly warmupBroadcasts: number
  readonly measureBroadcasts: number
  readonly profileBroadcasts: number
  readonly description: string
}

export interface FanoutMeasureResult {
  readonly durationMs: number
  readonly broadcastsPerSec: number
  readonly deliveriesPerSec: number
  readonly missedDeliveries: number
  readonly errors: number
  readonly wireFrameBytes: number
  readonly wireThroughputMBs: number
  readonly firstLatency: LatencyStats
  readonly lastLatency: LatencyStats
  readonly clientResources: ResourceDelta
}

export interface FanoutScenarioResult extends FanoutScenarioConfig, FanoutMeasureResult {
  readonly serverResources: ResourceDelta
  readonly serverProfile: ProfileSummary
}

export interface FanoutRunReport {
  readonly schemaVersion: typeof BENCHMARK_SCHEMA_VERSION
  readonly kind: 'ws-fanout'
  readonly target: BenchmarkTarget
  readonly generatedAt: string
  readonly date: string
  readonly mode: BenchmarkMode
  readonly environment: EnvironmentInfo
  readonly scenarios: readonly FanoutScenarioResult[]
  readonly notes: readonly string[]
}

export type FanoutWorkerIpcRequest =
  | {
      readonly id: string
      readonly type: 'prepareFanout'
      readonly port: number
      readonly subscribers: number
      readonly payloadKind: FanoutPayloadKind
    }
  | {
      readonly id: string
      readonly type: 'runFanoutMeasure'
      readonly broadcasts: number
      readonly payloadKind: FanoutPayloadKind
      readonly warmup: boolean
    }
  | { readonly id: string; readonly type: 'releaseFanout' }
  | { readonly id: string; readonly type: 'shutdown' }

export type FanoutWorkerIpcResponse =
  | { readonly id: string; readonly ok: true; readonly type: 'prepareFanout' }
  | {
      readonly id: string
      readonly ok: true
      readonly type: 'runFanoutMeasure'
      readonly data: FanoutMeasureResult
    }
  | { readonly id: string; readonly ok: true; readonly type: 'releaseFanout' }
  | { readonly id: string; readonly ok: true; readonly type: 'shutdown' }
  | { readonly id: string; readonly ok: false; readonly error: string }
