import { execFileSync, fork, spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import {
  renderFanoutComparisonMarkdown,
  renderFanoutMarkdownReport,
} from './fanout-report.ts'
import { buildFanoutScenarios, parseFanoutFilter } from './fanout-scenarios.ts'
import { analyzeGoPprofFile } from './pprof-analyzer.ts'
import type {
  BenchmarkMode,
  BenchmarkTarget,
  EnvironmentInfo,
  FanoutRunReport,
  FanoutScenarioId,
  FanoutScenarioResult,
  FanoutWorkerIpcRequest,
  FanoutWorkerIpcResponse,
  ProfileSummary,
  ServerIpcRequest,
  ServerIpcResponse,
} from './types.ts'
import { BENCHMARK_SCHEMA_VERSION, BENCHMARK_TARGETS } from './types.ts'

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..')
const DEFAULT_CONTROL_TIMEOUT_MS = 30_000
const DEFAULT_RUN_TIMEOUT_MS = 180_000

interface CliOptions {
  readonly target: BenchmarkTarget
  readonly mode: BenchmarkMode
  readonly scenarioIds: readonly FanoutScenarioId[] | undefined
  readonly outDir: string
  readonly profileDir: string
  readonly name: string
  readonly comparePaths: readonly [string, string, string] | undefined
}

function formatLocalDate(now: Date): string {
  const year = now.getFullYear()
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function parseCliArgs(argv: readonly string[]): CliOptions {
  const today = formatLocalDate(new Date())

  let target: BenchmarkTarget = 'ts'
  let mode: BenchmarkMode = 'full'
  let scenarioCsv: string | undefined
  let outDir: string | undefined
  let profileDir: string | undefined
  let name: string | undefined
  let comparePaths: readonly [string, string, string] | undefined

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg) continue

    if (arg === '--quick') {
      mode = 'quick'
    } else if (arg === '--target') {
      const value = argv[i + 1]
      if (!value || !(BENCHMARK_TARGETS as readonly string[]).includes(value)) {
        throw new Error(
          `Invalid --target "${String(value)}". Expected one of: ${BENCHMARK_TARGETS.join(', ')}`,
        )
      }
      target = value as BenchmarkTarget
      i += 1
    } else if (arg === '--scenarios') {
      scenarioCsv = argv[i + 1]
      i += 1
    } else if (arg === '--out-dir') {
      outDir = argv[i + 1]
      i += 1
    } else if (arg === '--profile-dir') {
      profileDir = argv[i + 1]
      i += 1
    } else if (arg === '--name') {
      name = argv[i + 1]
      i += 1
    } else if (arg === '--compare') {
      const tsJson = argv[i + 1]
      const goJson = argv[i + 2]
      const outMd = argv[i + 3]
      if (!tsJson || !goJson || !outMd) {
        throw new Error('--compare requires <ts-json> <go-json> <out-md>')
      }
      comparePaths = [tsJson, goJson, outMd]
      i += 3
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`)
    }
  }

  return {
    target,
    mode,
    scenarioIds: scenarioCsv ? parseFanoutFilter(scenarioCsv) : undefined,
    outDir:
      outDir ??
      (mode === 'quick' ? path.join('.benchmarks', 'latest') : path.join('docs', 'benchmarks')),
    profileDir:
      profileDir ?? path.join('.benchmarks', 'profiles', `fanout-${target}-${today}`),
    name:
      name ??
      (mode === 'quick'
        ? `ws-fanout-${target}-quick`
        : `${today}-ws-fanout-${target}`),
    comparePaths,
  }
}

function readGitMetadata(): { sha: string; dirty: boolean } {
  try {
    const sha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    }).trim()
    const status = execFileSync('git', ['status', '--porcelain'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    }).trim()
    return { sha: sha || 'unknown', dirty: status.length > 0 }
  } catch {
    return { sha: 'unknown', dirty: true }
  }
}

function readHostMachineName(): string {
  try {
    return execFileSync(
      '/usr/sbin/system_profiler',
      ['-json', 'SPHardwareDataType'],
      { encoding: 'utf8', timeout: 5_000 },
    ).includes('Mac Studio')
      ? 'Mac Studio (Apple M3 Ultra)'
      : os.hostname()
  } catch {
    return os.hostname()
  }
}

async function readTypeFerryVersion(): Promise<string> {
  const pkgRaw = await readFile(path.join(REPO_ROOT, 'typeferry-ts', 'package.json'), 'utf8')
  const pkg = JSON.parse(pkgRaw) as { version?: string }
  return pkg.version ?? 'unknown'
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

class NodeIpcClient<
  TReq extends { readonly id: string; readonly type: string },
  TRes extends { readonly id: string; readonly ok: boolean },
> {
  private readonly child: ChildProcess
  private readonly label: string
  private seq = 0
  private readonly pending = new Map<
    string,
    {
      resolve: (response: TRes) => void
      reject: (error: Error) => void
      timer: ReturnType<typeof setTimeout>
    }
  >()

  constructor(child: ChildProcess, label: string) {
    this.child = child
    this.label = label

    child.on('message', (raw: unknown) => {
      const response = raw as TRes
      if (!response || typeof response.id !== 'string') return
      const waiter = this.pending.get(response.id)
      if (!waiter) return
      clearTimeout(waiter.timer)
      this.pending.delete(response.id)
      waiter.resolve(response)
    })

    child.on('exit', (code, signal) => {
      const reason = new Error(
        `${this.label} exited unexpectedly (code=${String(code)}, signal=${String(signal)})`,
      )
      for (const [id, waiter] of this.pending) {
        clearTimeout(waiter.timer)
        this.pending.delete(id)
        waiter.reject(reason)
      }
    })
  }

  async call<TSuccess extends Extract<TRes, { readonly ok: true }>>(
    request: DistributiveOmit<TReq, 'id'>,
    timeoutMs: number = DEFAULT_CONTROL_TIMEOUT_MS,
  ): Promise<TSuccess> {
    this.seq += 1
    const id = `${this.label}-${this.seq}`
    const fullRequest = { ...request, id } as unknown as TReq

    const response = await new Promise<TRes>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`${this.label} timed out on ${request.type} after ${timeoutMs}ms`))
      }, timeoutMs)

      this.pending.set(id, { resolve, reject, timer })
      this.child.send(fullRequest)
    })

    if (!response.ok) {
      const errResp = response as Extract<TRes, { readonly ok: false }> & { error?: string }
      throw new Error(errResp.error ?? `${this.label} request failed`)
    }

    return response as unknown as TSuccess
  }
}

class StdioJsonIpcClient<
  TReq extends { readonly id: string; readonly type: string },
  TRes extends { readonly id: string; readonly ok: boolean },
> {
  private readonly child: ChildProcess
  private readonly label: string
  private seq = 0
  private buffer = ''
  private readonly pending = new Map<
    string,
    {
      resolve: (response: TRes) => void
      reject: (error: Error) => void
      timer: ReturnType<typeof setTimeout>
    }
  >()

  constructor(child: ChildProcess, label: string) {
    this.child = child
    this.label = label

    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      this.buffer += chunk
      while (true) {
        const newline = this.buffer.indexOf('\n')
        if (newline === -1) break
        const line = this.buffer.slice(0, newline).trim()
        this.buffer = this.buffer.slice(newline + 1)
        if (!line) continue
        const response = JSON.parse(line) as TRes
        if (!response || typeof response.id !== 'string') continue
        const waiter = this.pending.get(response.id)
        if (!waiter) continue
        clearTimeout(waiter.timer)
        this.pending.delete(response.id)
        waiter.resolve(response)
      }
    })

    child.on('exit', (code, signal) => {
      const reason = new Error(
        `${this.label} exited unexpectedly (code=${String(code)}, signal=${String(signal)})`,
      )
      for (const [id, waiter] of this.pending) {
        clearTimeout(waiter.timer)
        this.pending.delete(id)
        waiter.reject(reason)
      }
    })
  }

  async call<TSuccess extends Extract<TRes, { readonly ok: true }>>(
    request: DistributiveOmit<TReq, 'id'>,
    timeoutMs: number = DEFAULT_CONTROL_TIMEOUT_MS,
  ): Promise<TSuccess> {
    this.seq += 1
    const id = `${this.label}-${this.seq}`
    const fullRequest = { ...request, id } as unknown as TReq

    const response = await new Promise<TRes>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`${this.label} timed out on ${request.type} after ${timeoutMs}ms`))
      }, timeoutMs)

      this.pending.set(id, { resolve, reject, timer })
      if (!this.child.stdin || !this.child.stdin.writable) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(new Error(`${this.label} stdin is not writable`))
        return
      }
      this.child.stdin.write(`${JSON.stringify(fullRequest)}\n`)
    })

    if (!response.ok) {
      const errResp = response as Extract<TRes, { readonly ok: false }> & { error?: string }
      throw new Error(errResp.error ?? `${this.label} request failed`)
    }

    return response as unknown as TSuccess
  }
}

function goEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, MISE_GO_SET_GOROOT: 'false' }
  delete env.GOROOT
  return env
}

function buildAndVerifyGoBinary(): { binaryPath: string; goVersion: string } {
  const goDir = path.join(REPO_ROOT, 'typeferry-go')
  const binDir = path.join(REPO_ROOT, '.benchmarks', 'bin')
  const binaryPath = path.join(binDir, 'typeferry-bench-server')

  execFileSync('mkdir', ['-p', binDir], { cwd: REPO_ROOT })
  execFileSync('go', ['build', '-o', binaryPath, './cmd/typeferry-bench-server'], {
    cwd: goDir,
    env: goEnv(),
    stdio: 'inherit',
  })

  const goVersion = execFileSync('go', ['version'], {
    cwd: goDir,
    env: goEnv(),
    encoding: 'utf8',
  }).trim()

  return { binaryPath, goVersion }
}

async function runComparisonCli(paths: readonly [string, string, string]): Promise<void> {
  const [tsRel, goRel, outRel] = paths
  const tsRaw = await readFile(path.resolve(REPO_ROOT, tsRel), 'utf8')
  const goRaw = await readFile(path.resolve(REPO_ROOT, goRel), 'utf8')
  const tsReport = JSON.parse(tsRaw) as FanoutRunReport
  const goReport = JSON.parse(goRaw) as FanoutRunReport
  const markdown = renderFanoutComparisonMarkdown(tsReport, goReport)
  const absOut = path.resolve(REPO_ROOT, outRel)

  await mkdir(path.dirname(absOut), { recursive: true })
  await writeFile(absOut, `${markdown}\n`, 'utf8')
  console.log(`[fanout] Wrote comparison report: ${outRel}`)
}

async function main(): Promise<void> {
  const options = parseCliArgs(process.argv.slice(2))

  if (options.comparePaths) {
    await runComparisonCli(options.comparePaths)
    return
  }

  if (!existsSync(path.join(REPO_ROOT, 'typeferry-ts', 'dist', 'server', 'index.js'))) {
    throw new Error('Missing typeferry-ts/dist build. Run "npm run build" in typeferry-ts first.')
  }

  const scenarios = buildFanoutScenarios(options.mode, options.scenarioIds)
  if (scenarios.length === 0) {
    throw new Error('No fan-out scenarios matched')
  }

  const now = new Date()
  const gitMeta = readGitMetadata()
  const hostMachine = readHostMachineName()
  const typeferryVersion = await readTypeFerryVersion()
  const cpus = os.cpus()

  let goBinaryPath: string | undefined
  let serverRuntime = `Node.js ${process.version} (typeferry-ts)`

  if (options.target === 'go') {
    const built = buildAndVerifyGoBinary()
    goBinaryPath = built.binaryPath
    serverRuntime = `${built.goVersion} (typeferry-go)`
  }

  const environment: EnvironmentInfo = {
    date: formatLocalDate(now),
    generatedAt: now.toISOString(),
    gitSha: gitMeta.sha,
    gitDirty: gitMeta.dirty,
    hostMachine,
    cpuModel: cpus[0]?.model ?? 'unknown',
    cpuCores: cpus.length,
    osPlatform: os.platform(),
    osRelease: os.release(),
    nodeVersion: process.version,
    typeferryVersion,
    serverRuntime,
  }

  console.log(
    `[fanout] Starting ${options.mode} run target=${options.target} (${scenarios.length} scenarios) server=${serverRuntime}`,
  )

  const serverChild =
    options.target === 'go'
      ? spawn(goBinaryPath!, [], {
          cwd: REPO_ROOT,
          env: goEnv(),
          stdio: ['pipe', 'pipe', 'inherit'],
        })
      : fork(path.join(import.meta.dirname, 'server-worker.ts'), [], {
          cwd: REPO_ROOT,
          stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
        })

  const fanoutChild = fork(path.join(import.meta.dirname, 'fanout-worker.ts'), [], {
    cwd: REPO_ROOT,
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  })

  const serverIpc =
    options.target === 'go'
      ? new StdioJsonIpcClient<ServerIpcRequest, ServerIpcResponse>(serverChild, 'go-server')
      : new NodeIpcClient<ServerIpcRequest, ServerIpcResponse>(serverChild, 'ts-server')

  const fanoutIpc = new NodeIpcClient<FanoutWorkerIpcRequest, FanoutWorkerIpcResponse>(
    fanoutChild,
    'fanout-worker',
  )

  try {
    const initResp = await serverIpc.call<
      Extract<ServerIpcResponse, { ok: true; type: 'init' }>
    >({ type: 'init' })
    const { port } = initResp.data

    console.log(`[fanout] Server listening on 127.0.0.1:${port}`)

    const results: FanoutScenarioResult[] = []

    for (const scenario of scenarios) {
      await serverIpc.call({ type: 'resetState' })

      await fanoutIpc.call<
        Extract<FanoutWorkerIpcResponse, { ok: true; type: 'prepareFanout' }>
      >(
        {
          type: 'prepareFanout',
          port,
          subscribers: scenario.subscribers,
          payloadKind: scenario.payloadKind,
        },
        DEFAULT_RUN_TIMEOUT_MS,
      )

      // 1. Warmup
      await fanoutIpc.call<
        Extract<FanoutWorkerIpcResponse, { ok: true; type: 'runFanoutMeasure' }>
      >(
        {
          type: 'runFanoutMeasure',
          broadcasts: scenario.warmupBroadcasts,
          payloadKind: scenario.payloadKind,
          warmup: true,
        },
        DEFAULT_RUN_TIMEOUT_MS,
      )

      // 2. Unprofiled measurement pass
      await serverIpc.call({ type: 'beginScenario', scenarioId: scenario.id })
      const measureResp = await fanoutIpc.call<
        Extract<FanoutWorkerIpcResponse, { ok: true; type: 'runFanoutMeasure' }>
      >(
        {
          type: 'runFanoutMeasure',
          broadcasts: scenario.measureBroadcasts,
          payloadKind: scenario.payloadKind,
          warmup: false,
        },
        DEFAULT_RUN_TIMEOUT_MS,
      )
      const endResp = await serverIpc.call<
        Extract<ServerIpcResponse, { ok: true; type: 'endScenario' }>
      >({ type: 'endScenario' })

      // 3. Profiled pass (server CPU profile)
      const profileExt = options.target === 'go' ? 'server.pprof' : 'server.cpuprofile'
      const serverProfilePath = path.join(options.profileDir, `${scenario.id}.${profileExt}`)

      await serverIpc.call({ type: 'startProfile', scenarioId: scenario.id })
      await fanoutIpc.call<
        Extract<FanoutWorkerIpcResponse, { ok: true; type: 'runFanoutMeasure' }>
      >(
        {
          type: 'runFanoutMeasure',
          broadcasts: scenario.profileBroadcasts,
          payloadKind: scenario.payloadKind,
          warmup: false,
        },
        DEFAULT_RUN_TIMEOUT_MS,
      )
      const stopProfResp = await serverIpc.call<
        Extract<ServerIpcResponse, { ok: true; type: 'stopProfile' }>
      >({
        type: 'stopProfile',
        scenarioId: scenario.id,
        profilePath: serverProfilePath,
      })

      let serverProfile: ProfileSummary = stopProfResp.data
      if (options.target === 'go') {
        serverProfile = await analyzeGoPprofFile(serverProfilePath, REPO_ROOT)
      }

      await fanoutIpc.call({ type: 'releaseFanout' })

      const measure = measureResp.data
      const combined: FanoutScenarioResult = {
        ...scenario,
        ...measure,
        serverResources: endResp.data,
        serverProfile,
      }
      results.push(combined)

      const topPhases = serverProfile.phases
        .filter((p) => p.selfPct >= 0.5)
        .slice(0, 2)
        .map((p) => `${p.phase}:${Math.round(p.selfPct)}%`)
        .join(', ')

      console.log(
        `[fanout] ${scenario.id.padEnd(22)} ${String(Math.round(measure.deliveriesPerSec)).padStart(8)} deliv/s (${measure.broadcastsPerSec.toFixed(1)} bcast/s) | last p50=${measure.lastLatency.p50Ms.toFixed(2)}ms p99=${measure.lastLatency.p99Ms.toFixed(2)}ms | missed=${measure.missedDeliveries} | srv=[${topPhases || 'idle'}]`,
      )
    }

    const report: FanoutRunReport = {
      schemaVersion: BENCHMARK_SCHEMA_VERSION,
      kind: 'ws-fanout',
      target: options.target,
      generatedAt: environment.generatedAt,
      date: environment.date,
      mode: options.mode,
      environment,
      scenarios: results,
      notes: [
        `Target server (${options.target}) and subscriber fan-out worker ran in separate processes on 127.0.0.1 loopback.`,
        'Subscribers use lightweight ws sockets decoding event envelopes with JSON.parse (checking broadcastId) so single-process client deserialization does not throttle server fan-out.',
      ],
    }

    const absOutDir = path.resolve(REPO_ROOT, options.outDir)
    await mkdir(absOutDir, { recursive: true })

    const jsonRelPath = path.join(options.outDir, `${options.name}.json`)
    const mdRelPath = path.join(options.outDir, `${options.name}.md`)

    await writeFile(
      path.resolve(REPO_ROOT, jsonRelPath),
      `${JSON.stringify(report, null, 2)}\n`,
      'utf8',
    )
    await writeFile(
      path.resolve(REPO_ROOT, mdRelPath),
      `${renderFanoutMarkdownReport(report)}\n`,
      'utf8',
    )

    console.log(`[fanout] Wrote JSON report: ${jsonRelPath}`)
    console.log(`[fanout] Wrote Markdown report: ${mdRelPath}`)
  } finally {
    await fanoutIpc.call({ type: 'shutdown' }, 5_000).catch(() => undefined)
    await serverIpc.call({ type: 'shutdown' }, 5_000).catch(() => undefined)
    if (fanoutChild.exitCode === null) fanoutChild.kill('SIGTERM')
    if (serverChild.exitCode === null) serverChild.kill('SIGTERM')
  }
}

main().catch((error: unknown) => {
  console.error(error)
  process.exit(1)
})
