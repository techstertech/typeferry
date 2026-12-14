import type { FanoutRunReport, FanoutScenarioResult } from './types.ts'

function fmtInt(value: number): string {
  return Math.round(value).toLocaleString('en-US')
}

function fmtFloat(value: number, decimals = 2): string {
  return value.toFixed(decimals)
}

function fmtPctDelta(baseline: number, candidate: number): string {
  if (baseline === 0) return candidate === 0 ? '0.0%' : '+n/a'
  const pct = ((candidate - baseline) / baseline) * 100
  const sign = pct > 0 ? '+' : ''
  return `${sign}${pct.toFixed(1)}%`
}

function renderTopServerPhases(scenario: FanoutScenarioResult): string {
  const nonZero = scenario.serverProfile.phases
    .filter((p) => p.selfPct >= 0.5)
    .slice(0, 3)
  if (nonZero.length === 0) return 'none (>=0.5%)'
  return nonZero.map((p) => `${p.phase} (${p.selfPct.toFixed(1)}%)`).join(', ')
}

export function renderFanoutMarkdownReport(report: FanoutRunReport): string {
  const lines: string[] = []
  const serverLabel = report.environment.serverRuntime ?? `target=${report.target}`

  lines.push(`# TypeFerry WebSocket Event Fan-Out Benchmark (${report.date})`)
  lines.push('')
  lines.push(
    `Reference report measuring single-room WebSocket channel broadcast throughput, first-recipient and last-recipient completion latency across 50–500 subscribers, and isolated server CPU profiles for \`${serverLabel}\`.`,
  )
  lines.push('')
  lines.push('## Run Metadata')
  lines.push('')
  lines.push('| Field | Value |')
  lines.push('| --- | --- |')
  lines.push(`| Date | \`${report.date}\` (\`${report.generatedAt}\`) |`)
  lines.push(`| Target | \`${report.target}\` (\`${serverLabel}\`) |`)
  lines.push(`| Mode | \`${report.mode}\` |`)
  lines.push(
    `| Git Commit | \`${report.environment.gitSha}\`${report.environment.gitDirty ? ' (dirty)' : ''} |`,
  )
  lines.push(`| Host | ${report.environment.hostMachine} (${report.environment.cpuCores} cores) |`)
  lines.push(`| Node.js | \`${report.environment.nodeVersion}\` |`)
  lines.push('')
  lines.push('## Scenario Throughput & Completion Latency')
  lines.push('')
  lines.push(
    '| Scenario | Subs | Kind | Frame (B) | Broadcasts | Broadcasts/s | Deliveries/s | Wire MB/s | 1st p50 (ms) | Last p50 (ms) | Last p95 (ms) | Last p99 (ms) | Missed | Server CPU (ms) | Top Server Phases |',
  )
  lines.push(
    '| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |',
  )

  for (const s of report.scenarios) {
    const serverCpuMs = s.serverResources.cpuUserMs + s.serverResources.cpuSystemMs
    lines.push(
      `| \`${s.id}\` | ${s.subscribers} | ${s.payloadKind} | ${s.wireFrameBytes} | ${s.measureBroadcasts} | ${fmtInt(s.broadcastsPerSec)} | **${fmtInt(s.deliveriesPerSec)}** | ${fmtFloat(s.wireThroughputMBs)} | ${fmtFloat(s.firstLatency.p50Ms)} | ${fmtFloat(s.lastLatency.p50Ms)} | ${fmtFloat(s.lastLatency.p95Ms)} | ${fmtFloat(s.lastLatency.p99Ms)} | ${s.missedDeliveries} | ${fmtFloat(serverCpuMs)} | ${renderTopServerPhases(s)} |`,
    )
  }

  lines.push('')
  lines.push('## Top Server CPU Hotspots by Scenario')
  lines.push('')
  for (const s of report.scenarios) {
    lines.push(`### \`${s.id}\` — ${s.title}`)
    lines.push('')
    lines.push(
      `- Server profile: ${fmtFloat(s.serverProfile.activeUs / 1000, 1)} ms active (${fmtFloat(s.serverProfile.idlePct, 1)}% idle) -> \`${s.serverProfile.profilePath}\``,
    )
    if (s.serverProfile.topHotspots.length === 0) {
      lines.push('- No active samples captured.')
    } else {
      lines.push('')
      lines.push('| Function | Location | Phase | Self % | Inclusive % |')
      lines.push('| --- | --- | --- | ---: | ---: |')
      for (const h of s.serverProfile.topHotspots.slice(0, 5)) {
        lines.push(
          `| \`${h.functionName}\` | \`${h.location}\` | \`${h.phase}\` | ${fmtFloat(h.selfPct, 1)}% | ${fmtFloat(h.inclusivePct, 1)}% |`,
        )
      }
    }
    lines.push('')
  }

  if (report.notes.length > 0) {
    lines.push('## Notes')
    lines.push('')
    for (const note of report.notes) {
      lines.push(`- ${note}`)
    }
    lines.push('')
  }

  return lines.join('\n')
}

export function renderFanoutComparisonMarkdown(
  tsReport: FanoutRunReport,
  goReport: FanoutRunReport,
): string {
  const lines: string[] = []
  const goById = new Map(goReport.scenarios.map((s) => [s.id, s]))

  lines.push(`# TypeFerry WebSocket Event Fan-Out: TypeScript vs Go (${goReport.date})`)
  lines.push('')
  lines.push(
    `- TS Baseline: \`${tsReport.environment.serverRuntime ?? tsReport.target}\` (\`${tsReport.environment.gitSha}\`, mode=\`${tsReport.mode}\`)`,
  )
  lines.push(
    `- Go Candidate: \`${goReport.environment.serverRuntime ?? goReport.target}\` (\`${goReport.environment.gitSha}\`, mode=\`${goReport.mode}\`)`,
  )
  lines.push('')
  lines.push('## Architecture')
  lines.push('')
  lines.push('```text')
  lines.push('Trigger Client ──(rpc:call bench.fanoutBroadcast)──► Server (encode frame once)')
  lines.push('                                                       │')
  lines.push('Subscriber 1..N ◄──────(N × WS text frames)────────────┴─► RoomRegistry / rooms.broadcast')
  lines.push('  (track firstDeliveryMs + lastDeliveryMs across all N subscribers)')
  lines.push('```')
  lines.push('')
  lines.push('## Fan-Out Comparison (TS Base vs Go Cand)')
  lines.push('')
  lines.push(
    '| Scenario | Subs | Kind | TS Deliv/s | Go Deliv/s | Deliv Δ | TS Last p50 (ms) | Go Last p50 (ms) | p50 Δ | TS Last p99 (ms) | Go Last p99 (ms) | TS Top Phases | Go Top Phases |',
  )
  lines.push(
    '| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |',
  )

  for (const tsScenario of tsReport.scenarios) {
    const goScenario = goById.get(tsScenario.id)
    if (!goScenario) continue

    lines.push(
      `| \`${tsScenario.id}\` | ${tsScenario.subscribers} | ${tsScenario.payloadKind} | ${fmtInt(tsScenario.deliveriesPerSec)} | **${fmtInt(goScenario.deliveriesPerSec)}** | **${fmtPctDelta(tsScenario.deliveriesPerSec, goScenario.deliveriesPerSec)}** | ${fmtFloat(tsScenario.lastLatency.p50Ms)} | ${fmtFloat(goScenario.lastLatency.p50Ms)} | ${fmtPctDelta(tsScenario.lastLatency.p50Ms, goScenario.lastLatency.p50Ms)} | ${fmtFloat(tsScenario.lastLatency.p99Ms)} | ${fmtFloat(goScenario.lastLatency.p99Ms)} | ${renderTopServerPhases(tsScenario)} | ${renderTopServerPhases(goScenario)} |`,
    )
  }

  lines.push('')
  lines.push('## Notes')
  lines.push('')
  for (const note of new Set([...tsReport.notes, ...goReport.notes])) {
    lines.push(`- ${note}`)
  }
  lines.push('')

  return lines.join('\n')
}
