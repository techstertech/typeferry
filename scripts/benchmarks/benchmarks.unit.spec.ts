import assert from 'node:assert/strict'
import test from 'node:test'

import { EJSON } from './deps.ts'
import {
  renderFanoutComparisonMarkdown,
  renderFanoutMarkdownReport,
} from './fanout-report.ts'
import {
  buildFanoutPayload,
  buildFanoutScenarios,
  FANOUT_BROADCAST_METHOD,
  FANOUT_CHANNEL,
  FANOUT_EVENT_NAME,
  parseFanoutFilter,
} from './fanout-scenarios.ts'
import {
  analyzeCpuProfile,
  type V8CpuProfile,
  type V8ProfileNode,
} from './profile-analyzer.ts'
import { parseGoPprofTop } from './pprof-analyzer.ts'
import {
  compareBenchmarkReports,
  renderComparisonMarkdown,
  renderMarkdownReport,
} from './report-generator.ts'
import {
  buildCachedReadPayload,
  buildCrudUpdatePayload,
  buildEchoPayload,
  buildLargeEjsonPayload,
  buildScenarios,
  computeLatencyStats,
  parseScenarioFilter,
} from './scenarios.ts'
import type {
  BenchmarkRunReport,
  ProfileSummary,
  ResourceDelta,
  ScenarioResult,
} from './types.ts'
import { BENCHMARK_SCHEMA_VERSION } from './types.ts'

function makeNode(
  id: number,
  functionName: string,
  url: string,
  lineNumber: number,
  children: number[] = [],
  hitCount = 0,
): V8ProfileNode {
  return {
    id,
    hitCount,
    children,
    callFrame: {
      functionName,
      scriptId: String(id),
      url,
      lineNumber,
      columnNumber: 1,
    },
  }
}

test('computeLatencyStats computes exact quantiles and rejects empty input', () => {
  assert.throws(() => computeLatencyStats([]), /zero samples/i)

  const single = computeLatencyStats([12.5])
  assert.equal(single.count, 1)
  assert.equal(single.minMs, 12.5)
  assert.equal(single.p50Ms, 12.5)
  assert.equal(single.p99Ms, 12.5)
  assert.equal(single.maxMs, 12.5)

  const stats = computeLatencyStats([50, 10, 40, 20, 30])
  assert.equal(stats.count, 5)
  assert.equal(stats.minMs, 10)
  assert.equal(stats.meanMs, 30)
  assert.equal(stats.p50Ms, 30)
  assert.equal(stats.p95Ms, 48)
  assert.equal(stats.p99Ms, 49.6)
  assert.equal(stats.maxMs, 50)
})

test('procedural payload generators are deterministic and EJSON round-trip clean', () => {
  assert.deepEqual(buildEchoPayload(7), buildEchoPayload(7))
  assert.deepEqual(buildCrudUpdatePayload(12, 99), buildCrudUpdatePayload(12, 99))
  assert.notDeepEqual(buildCachedReadPayload(1, false), buildCachedReadPayload(2, false))
  assert.deepEqual(buildCachedReadPayload(1, true), buildCachedReadPayload(99, true))

  const largeA = buildLargeEjsonPayload(3, 555)
  const largeB = buildLargeEjsonPayload(3, 555)
  assert.ok(EJSON.equals(largeA, largeB))

  const wire = EJSON.stringify(largeA)
  const decoded = EJSON.parse(wire)
  assert.ok(EJSON.equals(largeA, decoded))
  assert.ok(
    Buffer.byteLength(wire, 'utf8') > 16_000,
    `Expected large payload > 16KB, got ${Buffer.byteLength(wire, 'utf8')}`,
  )
})

test('buildScenarios and parseScenarioFilter handle presets and invalid filters', () => {
  const full = buildScenarios('full')
  const quick = buildScenarios('quick')
  assert.equal(full.length, 12)
  assert.equal(quick.length, 12)

  for (const s of full) {
    assert.equal(s.concurrency, s.clients * s.inFlightPerClient)
  }

  const filtered = parseScenarioFilter('ws-echo-seq, http-crud-auth-seq')
  assert.deepEqual(filtered, ['ws-echo-seq', 'http-crud-auth-seq'])
  assert.equal(buildScenarios('quick', filtered).length, 2)
  assert.throws(() => parseScenarioFilter('nonexistent-scenario'), /Unknown scenario ID/)
})

test('analyzeCpuProfile attributes server phases with ancestor-aware EJSON encode/decode and deduplicates recursion', () => {
  const nodes: V8ProfileNode[] = [
    makeNode(1, '(root)', '', 0, [2, 3, 9, 10, 11, 13]),
    makeNode(2, '(idle)', '', 0, []),
    // Recursive ws handler -> ejson decode -> built-in-converters -> JSON.parse
    makeNode(3, 'handleMessage', 'file:///Users/leonardo/Repositories/typeferry/typeferry-ts/dist/server/transports/ws-shared.js', 200, [4]),
    makeNode(4, 'parse', 'file:///Users/leonardo/Repositories/typeferry/typeferry-ts/dist/ejson/parse.js', 10, [5]),
    makeNode(5, 'fromJSONValue', 'file:///Users/leonardo/Repositories/typeferry/typeferry-ts/dist/ejson/from-json-value.js', 12, [6]),
    makeNode(6, 'fromJSONValue', 'file:///Users/leonardo/Repositories/typeferry/typeferry-ts/dist/ejson/from-json-value.js', 24, [7]),
    makeNode(7, 'decodeUint8Array', 'file:///Users/leonardo/Repositories/typeferry/typeferry-ts/dist/ejson/built-in-converters.js', 40, [8]),
    makeNode(8, 'parse', '', 0, []), // native JSON.parse style frame
    // Encode path -> built-in-converters
    makeNode(9, 'stringify', 'file:///Users/leonardo/Repositories/typeferry/typeferry-ts/dist/ejson/stringify.js', 15, [12]),
    makeNode(12, 'encodeUint8Array', 'file:///Users/leonardo/Repositories/typeferry/typeferry-ts/dist/ejson/built-in-converters.js', 20, []),
    // Auth verify
    makeNode(10, 'verifyAccessToken', 'file:///Users/leonardo/Repositories/typeferry/typeferry-ts/dist/auth/server/jwt-utils.js', 130, []),
    // Zod validation
    makeNode(11, 'safeParse', 'file:///Users/leonardo/Repositories/typeferry/typeferry-ts/node_modules/zod/index.js', 55, []),
    // Telemetry
    makeNode(13, 'emit', 'file:///Users/leonardo/Repositories/typeferry/typeferry-ts/dist/utils/event-emitter.js', 90, [14]),
    makeNode(14, '(garbage collector)', '', 0, []),
  ]

  // Leaf samples: idle(500), decode-converter(300), encode-converter(200), jwt(200), zod(150), gc(150)
  // Active total = 1000us, idle = 500us
  const profile: V8CpuProfile = {
    nodes,
    startTime: 0,
    endTime: 1500,
    samples: [2, 7, 12, 10, 11, 14],
    timeDeltas: [500, 300, 200, 200, 150, 150],
  }

  const summary = analyzeCpuProfile(profile, 'server', {
    repoRoot: '/Users/leonardo/Repositories/typeferry',
    profilePath: '.benchmarks/profiles/test-server.cpuprofile',
  })

  assert.equal(summary.role, 'server')
  assert.equal(summary.totalUs, 1500)
  assert.equal(summary.idleUs, 500)
  assert.equal(summary.activeUs, 1000)
  assert.equal(summary.sampleCount, 6)

  const byPhase = new Map(summary.phases.map((p) => [p.phase, p]))
  assert.equal(byPhase.get('ejson-decode')?.selfUs, 300)
  assert.equal(byPhase.get('ejson-decode')?.inclusiveUs, 300) // recursive fromJSONValue not double counted!
  assert.equal(byPhase.get('ejson-encode')?.selfUs, 200)
  assert.equal(byPhase.get('auth-and-context')?.selfUs, 200)
  assert.equal(byPhase.get('schema-validation')?.selfUs, 150)
  assert.equal(byPhase.get('gc')?.selfUs, 150)
  assert.equal(byPhase.get('transport-ws')?.inclusiveUs, 300)
  assert.equal(byPhase.get('telemetry-and-events')?.inclusiveUs, 150)

  const selfPctSum = summary.phases.reduce((acc, p) => acc + p.selfPct, 0)
  assert.ok(Math.abs(selfPctSum - 100) < 0.05, `Expected selfPct sum ~100, got ${selfPctSum}`)
  assert.ok(summary.topHotspots.every((h) => h.functionName !== '(idle)' && h.functionName !== '(root)'))
  assert.ok(summary.topHotspots.some((h) => h.location.startsWith('typeferry-ts/dist/')))
})

test('analyzeCpuProfile supports client role, hitCount fallback, and empty profiles', () => {
  const clientProfile: V8CpuProfile = {
    nodes: [
      makeNode(1, '(root)', '', 0, [2, 3], 0),
      makeNode(2, 'emitWithAck', 'file:///repo/typeferry-ts/dist/client/client-socket.js', 310, [], 4),
      makeNode(3, 'stringify', 'file:///repo/typeferry-ts/dist/ejson/stringify.js', 12, [], 6),
    ],
    startTime: 0,
    endTime: 1000,
  }

  const clientSummary = analyzeCpuProfile(clientProfile, 'client', {
    repoRoot: '/repo',
    profilePath: '.benchmarks/profiles/test-client.cpuprofile',
  })

  assert.equal(clientSummary.activeUs, 1000)
  const clientByPhase = new Map(clientSummary.phases.map((p) => [p.phase, p]))
  assert.equal(clientByPhase.get('transport-ws')?.selfUs, 400)
  assert.equal(clientByPhase.get('ejson-encode')?.selfUs, 600)

  const emptySummary = analyzeCpuProfile(
    { nodes: [makeNode(1, '(root)', '', 0, [])], startTime: 0, endTime: 0, samples: [], timeDeltas: [] },
    'server',
    { repoRoot: '/repo', profilePath: 'empty.cpuprofile' },
  )
  assert.equal(emptySummary.activeUs, 0)
  assert.equal(emptySummary.topHotspots.length, 0)
})

test('analyzeCpuProfile excludes node:inspector frames and classifies undici + async_context_frame', () => {
  const profile: V8CpuProfile = {
    nodes: [
      makeNode(1, '(root)', '', 0, [2, 3, 4]),
      makeNode(2, 'post', 'node:inspector', 114, []),
      makeNode(3, 'append', 'node:internal/deps/undici/undici', 11209, []),
      makeNode(4, 'AsyncContextFrame', 'node:internal/async_context_frame', 66, []),
    ],
    startTime: 0,
    endTime: 1000,
    samples: [2, 3, 4],
    timeDeltas: [700, 200, 100],
  }

  const summary = analyzeCpuProfile(profile, 'server', {
    repoRoot: '/repo',
    profilePath: '.benchmarks/profiles/filter.cpuprofile',
  })

  assert.equal(summary.sampleCount, 2)
  assert.equal(summary.activeUs, 300)
  const byPhase = new Map(summary.phases.map((p) => [p.phase, p]))
  assert.equal(byPhase.get('transport-http')?.selfUs, 200)
  assert.equal(byPhase.get('middleware-and-dispatch')?.selfUs, 100)
  assert.ok(summary.topHotspots.every((h) => !h.location.startsWith('node:inspector')))
})

function makeSyntheticReport(
  date: string,
  gitSha: string,
  throughputScale: number,
): BenchmarkRunReport {
  const emptyResources: ResourceDelta = {
    cpuUserMs: 120 * (1 / throughputScale),
    cpuSystemMs: 15,
    rssDeltaBytes: 1024 * 1024,
    heapUsedDeltaBytes: 512 * 1024,
    rssEndBytes: 64 * 1024 * 1024,
    heapUsedEndBytes: 32 * 1024 * 1024,
  }

  const makeProfile = (role: 'server' | 'client', mainPhase: string, mainPct: number): ProfileSummary => ({
    role,
    totalUs: 100_000,
    activeUs: 80_000,
    idleUs: 20_000,
    idlePct: 20,
    sampleCount: 1000,
    phases: [
      { phase: mainPhase, selfUs: 80_000 * (mainPct / 100), selfPct: mainPct, inclusiveUs: 80_000 * (mainPct / 100), inclusivePct: mainPct },
      { phase: 'ejson-encode', selfUs: 80_000 * ((100 - mainPct) / 100), selfPct: 100 - mainPct, inclusiveUs: 80_000, inclusivePct: 100 },
    ],
    topHotspots: [
      {
        functionName: 'handleMessage',
        location: 'typeferry-ts/dist/server/transports/ws-shared.js:280',
        phase: mainPhase,
        selfUs: 20_000,
        selfPct: 25,
        inclusiveUs: 60_000,
        inclusivePct: 75,
      },
    ],
    profilePath: `.benchmarks/profiles/${role}.cpuprofile`,
  })

  const cfg = buildScenarios('quick')[0]!
  const scenario: ScenarioResult = {
    id: cfg.id,
    title: cfg.title,
    transport: cfg.transport,
    authenticated: cfg.authenticated,
    clients: cfg.clients,
    inFlightPerClient: cfg.inFlightPerClient,
    concurrency: cfg.concurrency,
    warmupCalls: cfg.warmupCalls,
    measureCalls: cfg.measureCalls,
    profileCalls: cfg.profileCalls,
    description: cfg.description,
    durationMs: 1000 / throughputScale,
    throughputCallsPerSec: 10_000 * throughputScale,
    errors: 0,
    approxRequestBytes: 64,
    approxResponseBytes: 48,
    latency: {
      count: 400,
      minMs: 0.05,
      meanMs: 0.1 / throughputScale,
      p50Ms: 0.09 / throughputScale,
      p90Ms: 0.14 / throughputScale,
      p95Ms: 0.18 / throughputScale,
      p99Ms: 0.25 / throughputScale,
      maxMs: 0.5 / throughputScale,
    },
    serverResources: emptyResources,
    clientResources: emptyResources,
    serverProfile: makeProfile('server', 'transport-ws', 60),
    clientProfile: makeProfile('client', 'transport-ws', 55),
  }

  return {
    schemaVersion: BENCHMARK_SCHEMA_VERSION,
    generatedAt: `${date}T20:00:00.000Z`,
    date,
    mode: 'quick',
    environment: {
      date,
      generatedAt: `${date}T20:00:00.000Z`,
      gitSha,
      gitDirty: false,
      hostMachine: 'Mac Studio',
      cpuModel: 'Apple M3 Ultra',
      cpuCores: 28,
      osPlatform: 'darwin',
      osRelease: '25.0.0',
      nodeVersion: 'v24.19.0',
      typeferryVersion: '0.40.2',
    },
    microPhases: [
      {
        id: 'ejson.encode.small',
        label: 'EJSON.stringify (small echo)',
        iterations: 5000,
        totalMs: 10 / throughputScale,
        usPerOp: 2 / throughputScale,
        opsPerSec: 500_000 * throughputScale,
        payloadBytes: 64,
      },
    ],
    scenarios: [scenario],
    notes: ['Synthetic test note'],
  }
}

test('renderMarkdownReport and compareBenchmarkReports produce structured reports and accurate deltas', () => {
  const baseline = makeSyntheticReport('2026-12-13', 'aaaa1111', 1.0)
  const candidate = makeSyntheticReport('2026-12-20', 'bbbb2222', 1.25)

  const markdown = renderMarkdownReport(baseline)
  assert.ok(markdown.includes('2026-12-13'))
  assert.ok(markdown.includes('```text'))
  assert.ok(markdown.includes('ws-echo-seq'))
  assert.ok(markdown.includes('EJSON.stringify (small echo)'))
  assert.ok(markdown.includes('handleMessage'))
  assert.ok(markdown.includes('just bench-compare'))

  const comparison = compareBenchmarkReports(baseline, candidate)
  assert.equal(comparison.scenarios.length, 1)
  const delta = comparison.scenarios[0]!
  assert.ok(Math.abs(delta.throughputDeltaPct - 25) < 0.01)
  assert.ok(Math.abs(delta.p50DeltaPct - -20) < 0.01)

  const diffMd = renderComparisonMarkdown(comparison)
  assert.ok(diffMd.includes('+25.0%'))
  assert.ok(diffMd.includes('-20.0%'))
})

test('parseGoPprofTop parses go tool pprof -top output and maps Go packages to server phases', () => {
  const sampleTop = [
    'File: typeferry-bench-server',
    'Type: cpu',
    'Time: 2026-12-13 20:42:00 -04',
    'Duration: 500ms, Total samples = 100000us (20.00%)',
    'Showing nodes accounting for 100000us, 100% of 100000us total',
    '      flat  flat%   sum%        cum   cum%',
    '   30000us 30.00% 30.00%    40000us 40.00%  github.com/leonardoventurini/typeferry/typeferry-go/ejson.(*Codec).Stringify',
    '   25000us 25.00% 55.00%    35000us 35.00%  github.com/leonardoventurini/typeferry/typeferry-go/ejson.(*Codec).Parse',
    '   20000us 20.00% 75.00%    25000us 25.00%  github.com/leonardoventurini/typeferry/typeferry-go/httptransport.(*Handler).ServeHTTP',
    '   15000us 15.00% 90.00%    15000us 15.00%  github.com/leonardoventurini/typeferry/typeferry-go/auth.VerifyAccessToken',
    '   10000us 10.00%   100%    10000us 10.00%  runtime.mallocgc',
    '   50000us 50.00%   100%    50000us 50.00%  runtime.pthread_cond_wait',
  ].join('\n')

  const summary = parseGoPprofTop(sampleTop, '.benchmarks/profiles/go-sample.pprof')
  assert.equal(summary.role, 'server')
  assert.equal(summary.activeUs, 100_000)
  assert.equal(summary.totalUs, 500_000)
  assert.ok(Math.abs(summary.idlePct - 80) < 0.01)

  const byPhase = new Map(summary.phases.map((p) => [p.phase, p]))
  assert.equal(byPhase.get('ejson-encode')?.selfUs, 30_000)
  assert.equal(byPhase.get('ejson-decode')?.selfUs, 25_000)
  assert.equal(byPhase.get('transport-http')?.selfUs, 20_000)
  assert.equal(byPhase.get('auth-and-context')?.selfUs, 15_000)
  assert.equal(byPhase.get('gc')?.selfUs, 10_000)
  assert.equal(summary.topHotspots.length, 5)

  const emptySummary = parseGoPprofTop(
    'Duration: 100ms, Total samples = 0\n',
    '.benchmarks/profiles/empty.pprof',
  )
  assert.equal(emptySummary.activeUs, 0)
  assert.equal(emptySummary.topHotspots.length, 0)
})

test('fanout scenario builders, EJSON payloads, and markdown comparison report are valid', () => {
  const full = buildFanoutScenarios('full')
  const quick = buildFanoutScenarios('quick')
  assert.equal(full.length, 6)
  assert.equal(quick.length, 6)
  assert.deepEqual(
    full.map((s) => s.id),
    [
      'ws-fanout-50-small',
      'ws-fanout-50-medium',
      'ws-fanout-200-small',
      'ws-fanout-200-medium',
      'ws-fanout-500-small',
      'ws-fanout-500-medium',
    ],
  )
  assert.deepEqual(
    parseFanoutFilter('ws-fanout-50-small, ws-fanout-200-medium'),
    ['ws-fanout-50-small', 'ws-fanout-200-medium'],
  )
  assert.throws(() => parseFanoutFilter('ws-fanout-missing'), /Unknown fanout scenario/)

  const small = buildFanoutPayload(42, 'small')
  const medium = buildFanoutPayload(42, 'medium')
  assert.ok(EJSON.equals(small, EJSON.parse(EJSON.stringify(small))))
  assert.ok(EJSON.equals(medium, EJSON.parse(EJSON.stringify(medium))))
  const mediumBytes = Buffer.byteLength(EJSON.stringify(medium), 'utf8')
  assert.ok(mediumBytes > 1500 && mediumBytes < 5000, `Unexpected medium size: ${mediumBytes}`)
  assert.equal(FANOUT_EVENT_NAME, 'bench.fanout')
  assert.equal(FANOUT_BROADCAST_METHOD, 'bench.fanoutBroadcast')
  assert.equal(FANOUT_CHANNEL, 'bench-room')

  const baseEnv = makeSyntheticReport('2026-12-13', '1111aaaa', 1.0).environment
  const baseProfile = makeSyntheticReport('2026-12-13', '1111aaaa', 1.0).scenarios[0]!.serverProfile
  const baseRes = makeSyntheticReport('2026-12-13', '1111aaaa', 1.0).scenarios[0]!.serverResources
  const cfg = full[0]!

  const tsReport = {
    schemaVersion: BENCHMARK_SCHEMA_VERSION,
    kind: 'ws-fanout' as const,
    target: 'ts' as const,
    generatedAt: '2026-12-13T21:00:00.000Z',
    date: '2026-12-13',
    mode: 'quick' as const,
    environment: { ...baseEnv, serverRuntime: 'Node.js v24.19.0 (typeferry-ts)' },
    scenarios: [
      {
        ...cfg,
        durationMs: 500,
        broadcastsPerSec: 200,
        deliveriesPerSec: 10_000,
        missedDeliveries: 0,
        errors: 0,
        wireFrameBytes: 180,
        wireThroughputMBs: 1.8,
        firstLatency: computeLatencyStats([0.2, 0.3]),
        lastLatency: computeLatencyStats([1.0, 1.5]),
        serverResources: baseRes,
        clientResources: baseRes,
        serverProfile: baseProfile,
      },
    ],
    notes: ['Fanout test note'],
  }

  const goReport = {
    ...tsReport,
    target: 'go' as const,
    environment: { ...baseEnv, serverRuntime: 'go1.27.5 (typeferry-go)' },
    scenarios: [
      {
        ...tsReport.scenarios[0]!,
        broadcastsPerSec: 400,
        deliveriesPerSec: 20_000,
        lastLatency: computeLatencyStats([0.5, 0.75]),
      },
    ],
  }

  const singleMd = renderFanoutMarkdownReport(tsReport)
  assert.ok(singleMd.includes('ws-fanout-50-small'))
  assert.ok(singleMd.includes('10,000'))

  const cmpMd = renderFanoutComparisonMarkdown(tsReport, goReport)
  assert.ok(cmpMd.includes('ws-fanout-50-small'))
  assert.ok(cmpMd.includes('+100.0%'))
})
