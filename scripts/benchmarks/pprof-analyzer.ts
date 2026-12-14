import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'

import {
  SERVER_PHASES,
  type HotspotEntry,
  type PhaseBreakdownEntry,
  type ProfileSummary,
} from './types.ts'

const execFileAsync = promisify(execFile)
const PPROF_TIMEOUT_MS = 15_000
const DEFAULT_SAMPLE_PERIOD_US = 10_000

function parseUnitToUs(token: string): number {
  const trimmed = token.trim()
  if (trimmed === '0') return 0
  const match = /^([0-9.eE+-]+)(us|ms|s|ns)?$/.exec(trimmed)
  if (!match) return 0

  const value = Number(match[1])
  if (!Number.isFinite(value)) return 0

  switch (match[2]) {
    case 'ns':
      return value / 1000
    case 'ms':
      return value * 1000
    case 's':
      return value * 1_000_000
    case 'us':
    default:
      return value
  }
}

const GO_IDLE_SYMBOL_PREFIXES = [
  'runtime.usleep',
  'runtime.pthread_cond_wait',
  'runtime.pthread_cond_signal',
  'runtime.kevent',
  'runtime.pthread_kill',
  'runtime.madvise',
  'runtime.park_m',
  'runtime.nanotime1',
  'runtime.mach_semaphore_',
] as const

function isGoIdleSymbol(symbol: string): boolean {
  return GO_IDLE_SYMBOL_PREFIXES.some((prefix) => symbol.startsWith(prefix))
}

/**
 * Classifies a Go pprof symbol name into a TypeFerry server execution phase.
 */
export function classifyGoSymbol(symbol: string): string {
  if (
    symbol.includes('runtime.gc') ||
    symbol.includes('runtime.mallocgc') ||
    symbol.includes('runtime.sweep') ||
    symbol.includes('runtime.bgMark') ||
    symbol.includes('runtime.deductSweepCredit') ||
    symbol.includes('runtime.scanObject') ||
    symbol.includes('runtime.wbBuf') ||
    symbol.includes('runtime.(*mspan)') ||
    symbol.includes('runtime.(*spanSet)')
  ) {
    return 'gc'
  }

  if (
    symbol.includes('typeferry-go/ejson') ||
    symbol.startsWith('encoding/json')
  ) {
    if (
      symbol.includes('Stringify') ||
      symbol.includes('encode') ||
      symbol.includes('Encode') ||
      symbol.includes('Marshal') ||
      symbol.includes('writeString') ||
      symbol.includes('AppendQuote')
    ) {
      return 'ejson-encode'
    }
    return 'ejson-decode'
  }

  if (symbol.includes('encoding/base64')) {
    return symbol.includes('Encode') ? 'ejson-encode' : 'ejson-decode'
  }

  if (
    symbol.includes('typeferry-go/auth') ||
    symbol.includes('crypto/hmac') ||
    symbol.includes('crypto/sha') ||
    symbol.includes('crypto/internal')
  ) {
    return 'auth-and-context'
  }

  if (
    symbol.includes('typeferry-go/websocket') ||
    symbol.includes('coder/websocket')
  ) {
    return 'transport-ws'
  }

  if (
    symbol.includes('typeferry-go/httptransport') ||
    symbol.startsWith('net/http') ||
    symbol.startsWith('vendor/golang.org/x/net/http')
  ) {
    return 'transport-http'
  }

  if (symbol.includes('typeferry-go/runtime')) {
    if (symbol.includes('cache')) return 'method-cache'
    if (symbol.includes('emit') || symbol.includes('Event')) {
      return 'telemetry-and-events'
    }
    return 'middleware-and-dispatch'
  }

  if (symbol.includes('typeferry-bench-server') || symbol.startsWith('main.')) {
    if (symbol.includes('validateCrud')) return 'schema-validation'
    return 'handler-work'
  }

  return 'node-runtime-other'
}

/**
 * Parses `go tool pprof -top -nodecount=100 -unit=us` output into a ProfileSummary.
 */
export function parseGoPprofTop(
  stdout: string,
  profilePath: string,
): ProfileSummary {
  const phaseSelfUs = new Map<string, number>()
  const phaseInclusiveMaxUs = new Map<string, number>()
  for (const phase of SERVER_PHASES) {
    phaseSelfUs.set(phase, 0)
    phaseInclusiveMaxUs.set(phase, 0)
  }

  let durationUs = 0
  let totalSamplesUs = 0

  const durationMatch = /Duration:\s*([0-9.eE+-]+(?:ns|us|ms|s))/.exec(stdout)
  if (durationMatch?.[1]) {
    durationUs = parseUnitToUs(durationMatch[1])
  }

  const samplesMatch = /Total samples\s*=\s*([0-9.eE+-]+(?:ns|us|ms|s)?)/.exec(
    stdout,
  )
  if (samplesMatch?.[1]) {
    totalSamplesUs = parseUnitToUs(samplesMatch[1])
  }

  const hotspots: HotspotEntry[] = []
  let goSchedulerIdleUs = 0
  let goActiveSampledUs = 0
  const rowPattern =
    /^\s*([^\s]+)\s+([0-9.]+)%\s+[0-9.]+%\s+([^\s]+)\s+([0-9.]+)%\s+(.+?)\s*$/

  for (const line of stdout.split('\n')) {
    const match = rowPattern.exec(line)
    if (!match) continue

    const flatStr = match[1]
    const flatPctStr = match[2]
    const cumStr = match[3]
    const cumPctStr = match[4]
    const rawSymbol = match[5]
    if (!flatStr || !flatPctStr || !cumStr || !cumPctStr || !rawSymbol) {
      continue
    }

    const symbol = rawSymbol.replace(/\s+\(inline\)$/, '')
    const flatUs = parseUnitToUs(flatStr)
    const cumUs = parseUnitToUs(cumStr)

    if (isGoIdleSymbol(symbol)) {
      goSchedulerIdleUs += flatUs
      continue
    }

    goActiveSampledUs += flatUs
    const phase = classifyGoSymbol(symbol)

    phaseSelfUs.set(phase, (phaseSelfUs.get(phase) ?? 0) + flatUs)
    const prevCum = phaseInclusiveMaxUs.get(phase) ?? 0
    if (cumUs > prevCum) {
      phaseInclusiveMaxUs.set(phase, cumUs)
    }

    if (flatUs > 0) {
      hotspots.push({
        functionName: symbol,
        location: symbol,
        phase,
        selfUs: flatUs,
        selfPct: 0,
        inclusiveUs: cumUs,
        inclusivePct: Number(cumPctStr),
      })
    }
  }

  const activeUs =
    goActiveSampledUs > 0
      ? goActiveSampledUs
      : Math.max(0, totalSamplesUs - goSchedulerIdleUs)
  const totalUs = Math.max(durationUs, activeUs + goSchedulerIdleUs)
  const idleUs = Math.max(0, totalUs - activeUs)
  const idlePct = totalUs > 0 ? (idleUs / totalUs) * 100 : 0

  const normalizedHotspots = hotspots.map((h) => ({
    ...h,
    selfPct: activeUs > 0 ? (h.selfUs / activeUs) * 100 : 0,
    inclusivePct: activeUs > 0 ? Math.min(100, (h.inclusiveUs / activeUs) * 100) : 0,
  }))

  const phases: PhaseBreakdownEntry[] = SERVER_PHASES.map((phase) => {
    const selfUs = phaseSelfUs.get(phase) ?? 0
    const inclusiveUs = Math.min(
      activeUs,
      Math.max(selfUs, phaseInclusiveMaxUs.get(phase) ?? 0),
    )
    return {
      phase,
      selfUs,
      selfPct: activeUs > 0 ? (selfUs / activeUs) * 100 : 0,
      inclusiveUs,
      inclusivePct: activeUs > 0 ? (inclusiveUs / activeUs) * 100 : 0,
    }
  })

  normalizedHotspots.sort((a, b) => b.selfUs - a.selfUs)

  return {
    role: 'server',
    totalUs,
    activeUs,
    idleUs,
    idlePct,
    sampleCount:
      activeUs > 0 ? Math.max(1, Math.round(activeUs / DEFAULT_SAMPLE_PERIOD_US)) : 0,
    phases,
    topHotspots: normalizedHotspots.slice(0, 10),
    profilePath,
  }
}

/**
 * Runs `go tool pprof` on a written `.pprof` file and returns an analyzed server ProfileSummary.
 */
export async function analyzeGoPprofFile(
  profilePath: string,
  repoRoot: string,
): Promise<ProfileSummary> {
  const absProfilePath = path.resolve(repoRoot, profilePath)
  const env: NodeJS.ProcessEnv = { ...process.env, MISE_GO_SET_GOROOT: 'false' }
  delete env.GOROOT

  const { stdout } = await execFileAsync(
    'go',
    ['tool', 'pprof', '-top', '-nodecount=100', '-unit=us', absProfilePath],
    {
      cwd: path.join(repoRoot, 'typeferry-go'),
      env,
      timeout: PPROF_TIMEOUT_MS,
    },
  )

  return parseGoPprofTop(stdout, profilePath)
}
