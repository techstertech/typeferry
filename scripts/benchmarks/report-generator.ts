import type {
  BenchmarkComparison,
  BenchmarkRunReport,
  MicroPhaseComparison,
  PhaseBreakdownEntry,
  ScenarioComparison,
  ScenarioResult,
} from './types.ts'
import { CLIENT_PHASES, SERVER_PHASES } from './types.ts'

function formatNum(value: number, decimals = 2): string {
  return Number.isFinite(value) ? value.toFixed(decimals) : '0.00'
}

function formatInt(value: number): string {
  return Math.round(value).toLocaleString('en-US')
}

function formatPct(value: number): string {
  return `${value.toFixed(1)}%`
}

function formatSignedPct(value: number): string {
  const sign = value > 0 ? '+' : ''
  return `${sign}${value.toFixed(1)}%`
}

function formatSignedPoints(value: number): string {
  const sign = value > 0 ? '+' : ''
  return `${sign}${value.toFixed(1)}pp`
}

function formatCpuPer1kCalls(totalMs: number, calls: number): string {
  if (calls <= 0) return '0.00'
  return ((totalMs / calls) * 1000).toFixed(2)
}

function topPhasesText(phases: readonly PhaseBreakdownEntry[], limit = 3): string {
  return [...phases]
    .filter((p) => p.selfPct >= 0.5)
    .sort((a, b) => b.selfPct - a.selfPct)
    .slice(0, limit)
    .map((p) => `${p.phase} (${p.selfPct.toFixed(1)}%)`)
    .join(', ')
}

function findScenario(
  scenarios: readonly ScenarioResult[],
  id: string,
): ScenarioResult | undefined {
  return scenarios.find((s) => s.id === id)
}

function buildKeyFindings(report: BenchmarkRunReport): readonly string[] {
  const findings: string[] = []
  const byThroughput = [...report.scenarios].sort(
    (a, b) => b.throughputCallsPerSec - a.throughputCallsPerSec,
  )

  const fastest = byThroughput[0]
  const slowest = byThroughput[byThroughput.length - 1]
  if (fastest && slowest) {
    findings.push(
      `Peak measured throughput: **${fastest.id}** at **${formatInt(fastest.throughputCallsPerSec)} calls/s** (p50 ${formatNum(fastest.latency.p50Ms)} ms); lowest throughput: **${slowest.id}** at **${formatInt(slowest.throughputCallsPerSec)} calls/s** (p50 ${formatNum(slowest.latency.p50Ms)} ms).`,
    )
  }

  const wsEcho = findScenario(report.scenarios, 'ws-echo-seq')
  const httpEcho = findScenario(report.scenarios, 'http-echo-seq')
  if (wsEcho && httpEcho && httpEcho.throughputCallsPerSec > 0) {
    const ratio = wsEcho.throughputCallsPerSec / httpEcho.throughputCallsPerSec
    findings.push(
      `Sequential echo: WebSocket achieved **${formatNum(ratio, 2)}x** HTTP throughput (${formatInt(wsEcho.throughputCallsPerSec)} vs ${formatInt(httpEcho.throughputCallsPerSec)} calls/s); server top CPU phases — WS: ${topPhasesText(wsEcho.serverProfile.phases)}; HTTP: ${topPhasesText(httpEcho.serverProfile.phases)}.`,
    )
  }

  const wsCrud = findScenario(report.scenarios, 'ws-crud-auth-seq')
  const httpCrud = findScenario(report.scenarios, 'http-crud-auth-seq')
  if (wsCrud && httpCrud && httpCrud.throughputCallsPerSec > 0) {
    const ratio = wsCrud.throughputCallsPerSec / httpCrud.throughputCallsPerSec
    findings.push(
      `Authenticated Zod CRUD: WebSocket achieved **${formatNum(ratio, 2)}x** sequential HTTP throughput (${formatInt(wsCrud.throughputCallsPerSec)} vs ${formatInt(httpCrud.throughputCallsPerSec)} calls/s) because WS authenticates once at handshake while HTTP verifies JWT and builds a ClientNode on every POST.`,
    )
  }

  const wsConc = findScenario(report.scenarios, 'ws-crud-concurrent')
  const httpConc = findScenario(report.scenarios, 'http-crud-concurrent')
  if (wsConc && httpConc) {
    findings.push(
      `Concurrent CRUD scaling: WS (16x4=64 in-flight) reached **${formatInt(wsConc.throughputCallsPerSec)} calls/s** (p99 ${formatNum(wsConc.latency.p99Ms)} ms); HTTP (16 workers) reached **${formatInt(httpConc.throughputCallsPerSec)} calls/s** (p99 ${formatNum(httpConc.latency.p99Ms)} ms).`,
    )
  }

  const cacheHit = findScenario(report.scenarios, 'ws-cache-hit-seq')
  const cacheMiss = findScenario(report.scenarios, 'ws-cache-miss-seq')
  if (cacheHit && cacheMiss && cacheMiss.throughputCallsPerSec > 0) {
    const ratio = cacheHit.throughputCallsPerSec / cacheMiss.throughputCallsPerSec
    findings.push(
      `Anonymous method cache: **${formatNum(ratio, 2)}x** throughput on cache hits vs misses (${formatInt(cacheHit.throughputCallsPerSec)} vs ${formatInt(cacheMiss.throughputCallsPerSec)} calls/s); server \`method-cache\` self CPU: ${formatPct(cacheHit.serverProfile.phases.find((p) => p.phase === 'method-cache')?.selfPct ?? 0)} (hit) vs ${formatPct(cacheMiss.serverProfile.phases.find((p) => p.phase === 'method-cache')?.selfPct ?? 0)} (miss).`,
    )
  }

  const wsLarge = findScenario(report.scenarios, 'ws-large-ejson-seq')
  const httpLarge = findScenario(report.scenarios, 'http-large-ejson-seq')
  if (wsLarge && httpLarge) {
    const wsEjsonPct =
      (wsLarge.serverProfile.phases.find((p) => p.phase === 'ejson-encode')?.selfPct ?? 0) +
      (wsLarge.serverProfile.phases.find((p) => p.phase === 'ejson-decode')?.selfPct ?? 0)
    const clientEjsonPct =
      (wsLarge.clientProfile.phases.find((p) => p.phase === 'ejson-encode')?.selfPct ?? 0) +
      (wsLarge.clientProfile.phases.find((p) => p.phase === 'ejson-decode')?.selfPct ?? 0)
    findings.push(
      `Large ~${Math.round(wsLarge.approxResponseBytes / 1024)} KB EJSON payload: EJSON encode+decode accounted for **${formatPct(wsEjsonPct)}** of active server CPU and **${formatPct(clientEjsonPct)}** of active client CPU on WS (${formatInt(wsLarge.throughputCallsPerSec)} calls/s WS vs ${formatInt(httpLarge.throughputCallsPerSec)} calls/s HTTP).`,
    )
  }

  return findings
}

function renderPhaseMatrix(
  scenarios: readonly ScenarioResult[],
  role: 'server' | 'client',
  phaseOrder: readonly string[],
): string {
  const headerCols = ['Scenario', 'Active ms', 'Idle %', ...phaseOrder]
  const lines: string[] = [
    `| ${headerCols.join(' | ')} |`,
    `| ${headerCols.map((_, idx) => (idx === 0 ? '---' : '---:')).join(' | ')} |`,
  ]

  for (const scenario of scenarios) {
    const profile = role === 'server' ? scenario.serverProfile : scenario.clientProfile
    const byPhase = new Map(profile.phases.map((p) => [p.phase, p]))
    const row = [
      `\`${scenario.id}\``,
      formatNum(profile.activeUs / 1000, 1),
      formatPct(profile.idlePct),
      ...phaseOrder.map((phase) => formatPct(byPhase.get(phase)?.selfPct ?? 0)),
    ]
    lines.push(`| ${row.join(' | ')} |`)
  }

  return lines.join('\n')
}

function renderInclusiveServerMatrix(scenarios: readonly ScenarioResult[]): string {
  const selectedPhases = [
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
  ] as const

  const headerCols = ['Scenario', ...selectedPhases]
  const lines: string[] = [
    `| ${headerCols.join(' | ')} |`,
    `| ${headerCols.map((_, idx) => (idx === 0 ? '---' : '---:')).join(' | ')} |`,
  ]

  for (const scenario of scenarios) {
    const byPhase = new Map(scenario.serverProfile.phases.map((p) => [p.phase, p]))
    const row = [
      `\`${scenario.id}\``,
      ...selectedPhases.map((phase) => formatPct(byPhase.get(phase)?.inclusivePct ?? 0)),
    ]
    lines.push(`| ${row.join(' | ')} |`)
  }

  return lines.join('\n')
}

/**
 * Renders a full dated Markdown benchmark and CPU profile reference report.
 */
export function renderMarkdownReport(report: BenchmarkRunReport): string {
  const env = report.environment
  const findings = buildKeyFindings(report)

  const sections: string[] = []

  sections.push(
    `# TypeFerry TypeScript Method Call Benchmark & CPU Profile Report (${report.date})`,
    '',
    'Reference baseline measuring end-to-end TypeScript client + server (`typeferry-ts`) method call throughput, latency percentiles, isolated server micro-phase costs, and separate-process V8 CPU phase profiles.',
    '',
    '## Run Metadata',
    '',
    '| Field | Value |',
    '| --- | --- |',
    `| Date | \`${report.date}\` (\`${report.generatedAt}\`) |`,
    `| Mode | \`${report.mode}\` |`,
    `| Git Commit | \`${env.gitSha}\`${env.gitDirty ? ' (dirty)' : ''} |`,
    `| Host Machine | ${env.hostMachine} |`,
    `| CPU | ${env.cpuModel} (${env.cpuCores} logical cores) |`,
    `| OS | \`${env.osPlatform} ${env.osRelease}\` |`,
    `| Node.js | \`${env.nodeVersion}\` |`,
    `| TypeFerry Package | \`typeferry@${env.typeferryVersion}\` |`,
    ...(env.serverRuntime
      ? [`| Server Runtime | \`${env.serverRuntime}\` |`]
      : []),
    '',
    '## Method Call Phase Architecture',
    '',
    '```text',
    'Client Process (V8 Profile)                         Server Process (V8 Profile)',
    '───────────────────────────                         ───────────────────────────',
    'call/void                                           WS: ws.on(message) / ws-shared.handleRpc',
    '  ├─► client-dispatch (Client.call/retry/admitted)  HTTP: NodeHonoTransport + Hono + rateLimit',
    '  ├─► ejson-encode (Presentation.encode/EJSON)         │',
    '  └─► transport-ws / transport-http                    ├─► ejson-decode (Presentation.decode)',
    '         │                                             ├─► auth-and-context (WS handshake or HTTP JWT verify)',
    '         └────────────────── loopback ────────────────►├─► schema-validation (Zod safeParse)',
    '                                                       ├─► middleware-and-dispatch (ALS + interceptors)',
    '  ┌───────────────────────── loopback ─────────────────├─► method-cache (customMemoize EJSON key)',
    '  ▼                                                    ├─► handler-work (Method fn)',
    'transport-ws / transport-http                          ├─► telemetry-and-events (METHOD_EXECUTION emit)',
    '  ├─► ejson-decode (Presentation.decode)               └─► ejson-encode (Presentation.encode)',
    '  └─► events-and-promises (INBOUND_MESSAGE/resolve)',
    '```',
    '',
    '## Key Findings',
    '',
    ...findings.map((f) => `- ${f}`),
    ...(report.notes.length > 0 ? report.notes.map((n) => `- Note: ${n}`) : []),
    '',
    '## Scenario Throughput & Latency Summary',
    '',
    '| Scenario | Transport | Conc. | Calls | Throughput (calls/s) | p50 (ms) | p95 (ms) | p99 (ms) | max (ms) | Errors | Req / Res (B) | Server CPU (ms/1k) | Client CPU (ms/1k) |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: |',
  )

  for (const s of report.scenarios) {
    const serverCpuMs = s.serverResources.cpuUserMs + s.serverResources.cpuSystemMs
    const clientCpuMs = s.clientResources.cpuUserMs + s.clientResources.cpuSystemMs
    sections.push(
      `| \`${s.id}\` | ${s.transport.toUpperCase()} | ${s.concurrency} | ${formatInt(s.measureCalls)} | **${formatInt(s.throughputCallsPerSec)}** | ${formatNum(s.latency.p50Ms)} | ${formatNum(s.latency.p95Ms)} | ${formatNum(s.latency.p99Ms)} | ${formatNum(s.latency.maxMs)} | ${s.errors} | ${s.approxRequestBytes} / ${s.approxResponseBytes} | ${formatCpuPer1kCalls(serverCpuMs, s.measureCalls)} | ${formatCpuPer1kCalls(clientCpuMs, s.measureCalls)} |`,
    )
  }

  sections.push(
    '',
    '## Isolated Server Micro-Phase Costs',
    '',
    'Single-process server microbenchmarks isolating individual pipeline phases without socket/HTTP I/O:',
    '',
    '| Micro-Phase | Iterations | Mean (µs/op) | Throughput (ops/s) | Payload (B) |',
    '| --- | ---: | ---: | ---: | ---: |',
  )

  for (const m of report.microPhases) {
    sections.push(
      `| ${m.label} (\`${m.id}\`) | ${formatInt(m.iterations)} | ${formatNum(m.usPerOp, 2)} | ${formatInt(m.opsPerSec)} | ${m.payloadBytes} |`,
    )
  }

  sections.push(
    '',
    '## Server CPU Phase Breakdown (Active Self %)',
    '',
    'Percentages are normalized against active (non-idle) V8 CPU samples so event-loop I/O wait does not obscure execution bottlenecks.',
    '',
    renderPhaseMatrix(report.scenarios, 'server', SERVER_PHASES),
    '',
    '## Server CPU Phase Breakdown (Active Inclusive %)',
    '',
    'Inclusive percentages show the share of active server CPU samples where each phase appears anywhere on the call stack (non-additive across nested callers):',
    '',
    renderInclusiveServerMatrix(report.scenarios),
    '',
    '## Client CPU Phase Breakdown (Active Self %)',
    '',
    renderPhaseMatrix(report.scenarios, 'client', CLIENT_PHASES),
    '',
    '## Top CPU Hotspots by Scenario',
    '',
  )

  for (const s of report.scenarios) {
    sections.push(`### \`${s.id}\` — ${s.title}`, '')
    sections.push(
      `- Server profile: ${formatNum(s.serverProfile.activeUs / 1000, 1)} ms active (${formatPct(s.serverProfile.idlePct)} idle, ${formatInt(s.serverProfile.sampleCount)} samples) -> \`${s.serverProfile.profilePath}\``,
    )
    sections.push(
      `- Client profile: ${formatNum(s.clientProfile.activeUs / 1000, 1)} ms active (${formatPct(s.clientProfile.idlePct)} idle, ${formatInt(s.clientProfile.sampleCount)} samples) -> \`${s.clientProfile.profilePath}\``,
      '',
    )

    sections.push(
      '| Role | Function | Location | Phase | Self % | Inclusive % |',
      '| --- | --- | --- | --- | ---: | ---: |',
    )

    for (const h of s.serverProfile.topHotspots.slice(0, 5)) {
      sections.push(
        `| server | \`${h.functionName}\` | \`${h.location}\` | \`${h.phase}\` | ${formatPct(h.selfPct)} | ${formatPct(h.inclusivePct)} |`,
      )
    }

    for (const h of s.clientProfile.topHotspots.slice(0, 5)) {
      sections.push(
        `| client | \`${h.functionName}\` | \`${h.location}\` | \`${h.phase}\` | ${formatPct(h.selfPct)} | ${formatPct(h.inclusivePct)} |`,
      )
    }

    sections.push('')
  }

  sections.push(
    '## Reproducibility',
    '',
    '```sh',
    '# Quick local feedback loop (~10-20s, writes to .benchmarks/latest/)',
    'just bench-ts-quick',
    '',
    '# Full reference run (writes dated Markdown + JSON under docs/benchmarks/)',
    'just bench-ts',
    '',
    '# Compare a new JSON snapshot against this baseline',
    `just bench-compare docs/benchmarks/${report.date}-ts-method-call-baseline.json <candidate.json>`,
    '```',
    '',
  )

  return sections.join('\n')
}

function pctChange(baseline: number, candidate: number): number {
  if (baseline === 0) return candidate === 0 ? 0 : 100
  return ((candidate - baseline) / baseline) * 100
}

/**
 * Compares two benchmark JSON reports and computes throughput, latency, and phase deltas.
 */
export function compareBenchmarkReports(
  baseline: BenchmarkRunReport,
  candidate: BenchmarkRunReport,
): BenchmarkComparison {
  const baselineScenarios = new Map(baseline.scenarios.map((s) => [s.id, s]))
  const scenarioComparisons: ScenarioComparison[] = []

  for (const cand of candidate.scenarios) {
    const base = baselineScenarios.get(cand.id)
    if (!base) continue

    const basePhases = new Map(base.serverProfile.phases.map((p) => [p.phase, p.selfPct]))
    const serverPhaseShifts = cand.serverProfile.phases
      .map((p) => {
        const baselinePct = basePhases.get(p.phase) ?? 0
        return {
          phase: p.phase,
          baselinePct,
          candidatePct: p.selfPct,
          deltaPctPoints: p.selfPct - baselinePct,
        }
      })
      .filter((shift) => Math.abs(shift.deltaPctPoints) >= 0.5)
      .sort((a, b) => Math.abs(b.deltaPctPoints) - Math.abs(a.deltaPctPoints))

    scenarioComparisons.push({
      id: cand.id,
      title: cand.title,
      baselineThroughput: base.throughputCallsPerSec,
      candidateThroughput: cand.throughputCallsPerSec,
      throughputDeltaPct: pctChange(
        base.throughputCallsPerSec,
        cand.throughputCallsPerSec,
      ),
      baselineP50Ms: base.latency.p50Ms,
      candidateP50Ms: cand.latency.p50Ms,
      p50DeltaPct: pctChange(base.latency.p50Ms, cand.latency.p50Ms),
      baselineP95Ms: base.latency.p95Ms,
      candidateP95Ms: cand.latency.p95Ms,
      p95DeltaPct: pctChange(base.latency.p95Ms, cand.latency.p95Ms),
      baselineP99Ms: base.latency.p99Ms,
      candidateP99Ms: cand.latency.p99Ms,
      p99DeltaPct: pctChange(base.latency.p99Ms, cand.latency.p99Ms),
      serverPhaseShifts,
    })
  }

  const baselineMicro = new Map(baseline.microPhases.map((m) => [m.id, m]))
  const microComparisons: MicroPhaseComparison[] = []

  for (const cand of candidate.microPhases) {
    const base = baselineMicro.get(cand.id)
    if (!base) continue

    microComparisons.push({
      id: cand.id,
      label: cand.label,
      baselineUsPerOp: base.usPerOp,
      candidateUsPerOp: cand.usPerOp,
      usPerOpDeltaPct: pctChange(base.usPerOp, cand.usPerOp),
    })
  }

  return {
    baselineDate: baseline.date,
    candidateDate: candidate.date,
    baselineGitSha: baseline.environment.gitSha,
    candidateGitSha: candidate.environment.gitSha,
    baselineMode: baseline.mode,
    candidateMode: candidate.mode,
    scenarios: scenarioComparisons,
    microPhases: microComparisons,
  }
}

/**
 * Renders a Markdown comparison table between a baseline and candidate benchmark run.
 */
export function renderComparisonMarkdown(comparison: BenchmarkComparison): string {
  const lines: string[] = [
    `# TypeFerry Benchmark Comparison (${comparison.baselineDate} vs ${comparison.candidateDate})`,
    '',
    `- Baseline: \`${comparison.baselineDate}\` (\`${comparison.baselineGitSha}\`, mode=\`${comparison.baselineMode}\`)`,
    `- Candidate: \`${comparison.candidateDate}\` (\`${comparison.candidateGitSha}\`, mode=\`${comparison.candidateMode}\`)`,
    '',
    '## Scenario Deltas',
    '',
    '| Scenario | Base (calls/s) | Cand (calls/s) | Throughput Δ | p50 Δ | p95 Δ | p99 Δ | Top Server Phase Shifts |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |',
  ]

  for (const s of comparison.scenarios) {
    const shiftSummary =
      s.serverPhaseShifts.length > 0
        ? s.serverPhaseShifts
            .slice(0, 3)
            .map((sh) => `${sh.phase} ${formatSignedPoints(sh.deltaPctPoints)}`)
            .join(', ')
        : 'none (>=0.5pp)'

    lines.push(
      `| \`${s.id}\` | ${formatInt(s.baselineThroughput)} | ${formatInt(s.candidateThroughput)} | ${formatSignedPct(s.throughputDeltaPct)} | ${formatSignedPct(s.p50DeltaPct)} | ${formatSignedPct(s.p95DeltaPct)} | ${formatSignedPct(s.p99DeltaPct)} | ${shiftSummary} |`,
    )
  }

  if (comparison.microPhases.length > 0) {
    lines.push(
      '',
      '## Micro-Phase Deltas',
      '',
      '| Micro-Phase | Base (µs/op) | Cand (µs/op) | Cost Δ |',
      '| --- | ---: | ---: | ---: |',
    )

    for (const m of comparison.microPhases) {
      lines.push(
        `| \`${m.id}\` | ${formatNum(m.baselineUsPerOp)} | ${formatNum(m.candidateUsPerOp)} | ${formatSignedPct(m.usPerOpDeltaPct)} |`,
      )
    }
  }

  lines.push('')
  return lines.join('\n')
}
