import { execFileSync, fork, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { renderMarkdownReport } from './report-generator.ts'
import { buildScenarios, parseScenarioFilter } from './scenarios.ts'
import type {
  BenchmarkMode,
  BenchmarkRunReport,
  ClientIpcRequest,
  ClientIpcResponse,
  EnvironmentInfo,
  ScenarioId,
  ScenarioResult,
  ServerIpcRequest,
  ServerIpcResponse,
} from './types.ts'
import { BENCHMARK_SCHEMA_VERSION } from './types.ts'

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..')
const DEFAULT_CONTROL_TIMEOUT_MS = 30_000
const DEFAULT_RUN_TIMEOUT_MS = 180_000

interface CliOptions {
  readonly mode: BenchmarkMode
  readonly scenarioIds: readonly ScenarioId[] | undefined
  readonly outDir: string
  readonly profileDir: string
  readonly name: string
  readonly writeReport: boolean
}

function formatLocalDate(now: Date): string {
  const year = now.getFullYear()
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function formatTimestampSlug(now: Date): string {
  const hh = String(now.getHours()).padStart(2, '0')
  const mm = String(now.getMinutes()).padStart(2, '0')
  const ss = String(now.getSeconds()).padStart(2, '0')
  return `${formatLocalDate(now)}-${hh}${mm}${ss}`
}

function parseCliArgs(argv: readonly string[]): CliOptions {
  const now = new Date()
  const today = formatLocalDate(now)

  let mode: BenchmarkMode = 'full'
  let scenarioCsv: string | undefined
  let outDir: string | undefined
  let profileDir: string | undefined
  let name = `${today}-ts-method-call-baseline`
  let writeReport = true

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg) continue

    if (arg === '--quick') {
      mode = 'quick'
    } else if (arg === '--no-write-report') {
      writeReport = false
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
      name = argv[i + 1] ?? name
      i += 1
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        [
          'Usage: node scripts/benchmarks/run-benchmarks.ts [options]',
          '',
          'Options:',
          '  --quick                 Run reduced iteration counts for fast local checks',
          '  --scenarios <csv>       Comma-separated list of scenario IDs',
          '  --out-dir <path>        Output directory for JSON and Markdown reports',
          '  --profile-dir <path>    Directory for raw .cpuprofile artifacts',
          '  --name <slug>           Base filename for generated reports',
          '  --no-write-report       Print summary without writing report files',
        ].join('\n'),
      )
      process.exit(0)
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`)
    }
  }

  return {
    mode,
    scenarioIds: parseScenarioFilter(scenarioCsv),
    outDir: outDir ?? (mode === 'quick' ? '.benchmarks/latest' : 'docs/benchmarks'),
    profileDir: profileDir ?? `.benchmarks/profiles/${formatTimestampSlug(now)}`,
    name,
    writeReport,
  }
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

class IpcClient<
  TReq extends { readonly id: string; readonly type: string },
  TRes extends { readonly id: string; readonly ok: boolean },
> {
  private readonly child: ChildProcess
  private readonly name: string
  private nextId = 1
  private readonly pending = new Map<
    string,
    {
      resolve: (value: TRes) => void
      reject: (error: Error) => void
      timer: ReturnType<typeof setTimeout>
    }
  >()

  constructor(scriptPath: string, name: string) {
    this.name = name
    this.child = fork(scriptPath, [], {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    })

    this.child.on('message', (raw: unknown) => {
      const response = raw as TRes
      const entry = this.pending.get(response.id)
      if (!entry) return
      clearTimeout(entry.timer)
      this.pending.delete(response.id)
      entry.resolve(response)
    })

    this.child.on('exit', (code, signal) => {
      for (const [id, entry] of this.pending) {
        clearTimeout(entry.timer)
        entry.reject(
          new Error(
            `${this.name} exited unexpectedly (code=${String(code)}, signal=${String(signal)})`,
          ),
        )
        this.pending.delete(id)
      }
    })
  }

  async call<TExpected extends TRes & { readonly ok: true }>(
    request: DistributiveOmit<TReq, 'id'>,
    timeoutMs = DEFAULT_CONTROL_TIMEOUT_MS,
  ): Promise<TExpected> {
    const id = `${this.name}-${this.nextId++}`
    const fullRequest = { ...request, id } as TReq

    const response = await new Promise<TRes>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(
          new Error(
            `${this.name} IPC timeout after ${timeoutMs}ms for "${request.type}"`,
          ),
        )
      }, timeoutMs)

      this.pending.set(id, { resolve, reject, timer })
      this.child.send(fullRequest, (error) => {
        if (error) {
          clearTimeout(timer)
          this.pending.delete(id)
          reject(error)
        }
      })
    })

    if (!response.ok) {
      const errMsg =
        (response as unknown as { error?: string }).error ?? 'Unknown worker error'
      throw new Error(`${this.name} "${request.type}" failed: ${errMsg}`)
    }

    return response as unknown as TExpected
  }

  async shutdown(): Promise<void> {
    if (this.child.exitCode !== null || this.child.killed) return
    try {
      await this.call({ type: 'shutdown' } as DistributiveOmit<TReq, 'id'>, 5_000)
    } catch {
      this.child.kill('SIGKILL')
    }
  }
}

function readGitInfo(): { gitSha: string; gitDirty: boolean } {
  try {
    const gitSha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    }).trim()
    const status = execFileSync('git', ['status', '--porcelain'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    }).trim()
    return {
      gitSha: gitSha || 'unknown',
      gitDirty: status.length > 0,
    }
  } catch {
    return { gitSha: 'unknown', gitDirty: false }
  }
}

function readHostMachine(): string {
  if (process.platform === 'darwin') {
    try {
      const hwJson = execFileSync(
        '/usr/sbin/system_profiler',
        ['-json', 'SPHardwareDataType'],
        { encoding: 'utf8', timeout: 5_000 },
      )
      const parsed = JSON.parse(hwJson) as {
        SPHardwareDataType?: Array<{ machine_name?: string; chip_type?: string }>
      }
      const hw = parsed.SPHardwareDataType?.[0]
      if (hw?.machine_name) {
        return hw.chip_type ? `${hw.machine_name} (${hw.chip_type})` : hw.machine_name
      }
    } catch {
      // Fall back to hostname below.
    }
  }

  return os.hostname()
}

async function collectEnvironmentInfo(now: Date): Promise<EnvironmentInfo> {
  const pkgRaw = await readFile(
    path.join(REPO_ROOT, 'typeferry-ts', 'package.json'),
    'utf8',
  )
  const pkg = JSON.parse(pkgRaw) as { version?: string }
  const { gitSha, gitDirty } = readGitInfo()
  const cpus = os.cpus()

  return {
    date: formatLocalDate(now),
    generatedAt: now.toISOString(),
    gitSha,
    gitDirty,
    hostMachine: readHostMachine(),
    cpuModel: cpus[0]?.model ?? 'unknown',
    cpuCores: cpus.length,
    osPlatform: os.platform(),
    osRelease: os.release(),
    nodeVersion: process.version,
    typeferryVersion: pkg.version ?? 'unknown',
  }
}

async function main(): Promise<void> {
  const options = parseCliArgs(process.argv.slice(2))
  const distServerEntry = path.join(REPO_ROOT, 'typeferry-ts', 'dist', 'server', 'index.js')

  if (!existsSync(distServerEntry)) {
    throw new Error(
      'Missing compiled typeferry-ts/dist artifacts. Run `cd typeferry-ts && npm run build` first.',
    )
  }

  const scenarios = buildScenarios(options.mode, options.scenarioIds)
  if (scenarios.length === 0) {
    throw new Error('No scenarios selected to run')
  }

  const now = new Date()
  const environment = await collectEnvironmentInfo(now)
  const serverWorkerPath = path.join(import.meta.dirname, 'server-worker.ts')
  const clientWorkerPath = path.join(import.meta.dirname, 'client-worker.ts')

  const serverIpc = new IpcClient<ServerIpcRequest, ServerIpcResponse>(
    serverWorkerPath,
    'server-worker',
  )
  const clientIpc = new IpcClient<ClientIpcRequest, ClientIpcResponse>(
    clientWorkerPath,
    'client-worker',
  )

  try {
    console.log(
      `[bench] Starting ${options.mode} run (${scenarios.length} scenarios) on Node ${environment.nodeVersion} (${environment.hostMachine})`,
    )

    const initRes = await serverIpc.call<
      Extract<ServerIpcResponse, { ok: true; type: 'init' }>
    >({ type: 'init' })
    const { port, authToken } = initRes.data

    console.log(`[bench] Server listening on 127.0.0.1:${port}. Running server micro-phases...`)

    const microRes = await serverIpc.call<
      Extract<ServerIpcResponse, { ok: true; type: 'runMicroPhases' }>
    >({ type: 'runMicroPhases', mode: options.mode }, DEFAULT_RUN_TIMEOUT_MS)

    const results: ScenarioResult[] = []
    const notes: string[] = [
      'Server and client ran in separate Node.js processes with 100 µs V8 CPU sampling profiles captured in a dedicated second pass after unprofiled throughput/latency measurement.',
      'http-void-burst passes an AbortController signal so client.void() awaits HTTP POST completion instead of resolving before the fetch completes.',
    ]

    for (const scenario of scenarios) {
      await serverIpc.call({ type: 'resetState' })

      await clientIpc.call<
        Extract<ClientIpcResponse, { ok: true; type: 'prepareScenario' }>
      >(
        {
          type: 'prepareScenario',
          port,
          authToken,
          scenario,
        },
        DEFAULT_RUN_TIMEOUT_MS,
      )

      const voidBeforeMeasure =
        scenario.callMode === 'void-ws-batch' || scenario.callMode === 'void-http'
          ? (
              await serverIpc.call<
                Extract<ServerIpcResponse, { ok: true; type: 'getVoidCount' }>
              >({ type: 'getVoidCount' })
            ).data
          : 0

      await serverIpc.call({ type: 'beginScenario', scenarioId: scenario.id })
      const measureRes = await clientIpc.call<
        Extract<ClientIpcResponse, { ok: true; type: 'runMeasure' }>
      >({ type: 'runMeasure', scenario }, DEFAULT_RUN_TIMEOUT_MS)
      const serverEndRes = await serverIpc.call<
        Extract<ServerIpcResponse, { ok: true; type: 'endScenario' }>
      >({ type: 'endScenario' })

      let measureErrors = measureRes.data.errors
      if (scenario.callMode === 'void-ws-batch' || scenario.callMode === 'void-http') {
        const voidAfterMeasure = (
          await serverIpc.call<
            Extract<ServerIpcResponse, { ok: true; type: 'getVoidCount' }>
          >({ type: 'getVoidCount' })
        ).data
        const serverProcessed = voidAfterMeasure - voidBeforeMeasure
        if (serverProcessed !== measureRes.data.voidSentCount) {
          measureErrors += Math.abs(measureRes.data.voidSentCount - serverProcessed)
          notes.push(
            `Scenario ${scenario.id} void mismatch during measurement: sent=${measureRes.data.voidSentCount}, serverProcessed=${serverProcessed}`,
          )
        }
      }

      const serverProfilePath = path
        .join(options.profileDir, `${scenario.id}.server.cpuprofile`)
        .replaceAll('\\', '/')
      const clientProfilePath = path
        .join(options.profileDir, `${scenario.id}.client.cpuprofile`)
        .replaceAll('\\', '/')

      await serverIpc.call({ type: 'startProfile', scenarioId: scenario.id })
      const clientProfRes = await clientIpc.call<
        Extract<ClientIpcResponse, { ok: true; type: 'runProfile' }>
      >(
        {
          type: 'runProfile',
          scenario,
          profilePath: clientProfilePath,
        },
        DEFAULT_RUN_TIMEOUT_MS,
      )
      const serverProfRes = await serverIpc.call<
        Extract<ServerIpcResponse, { ok: true; type: 'stopProfile' }>
      >({
        type: 'stopProfile',
        scenarioId: scenario.id,
        profilePath: serverProfilePath,
      })

      await clientIpc.call({ type: 'releaseScenario' })

      const totalErrors = measureErrors + clientProfRes.data.errors
      const scenarioResult: ScenarioResult = {
        id: scenario.id,
        title: scenario.title,
        transport: scenario.transport,
        authenticated: scenario.authenticated,
        clients: scenario.clients,
        inFlightPerClient: scenario.inFlightPerClient,
        concurrency: scenario.concurrency,
        warmupCalls: scenario.warmupCalls,
        measureCalls: scenario.measureCalls,
        profileCalls: scenario.profileCalls,
        description: scenario.description,
        durationMs: measureRes.data.durationMs,
        throughputCallsPerSec: measureRes.data.throughputCallsPerSec,
        errors: totalErrors,
        approxRequestBytes: measureRes.data.approxRequestBytes,
        approxResponseBytes: measureRes.data.approxResponseBytes,
        latency: measureRes.data.latency,
        serverResources: serverEndRes.data,
        clientResources: measureRes.data.clientResources,
        serverProfile: serverProfRes.data,
        clientProfile: clientProfRes.data.profile,
      }

      results.push(scenarioResult)

      const topServer = [...scenarioResult.serverProfile.phases]
        .sort((a, b) => b.selfPct - a.selfPct)
        .slice(0, 2)
        .map((p) => `${p.phase}:${p.selfPct.toFixed(0)}%`)
        .join(', ')

      console.log(
        `[bench] ${scenario.id.padEnd(22)} ${Math.round(scenarioResult.throughputCallsPerSec).toString().padStart(7)} calls/s | p50=${scenarioResult.latency.p50Ms.toFixed(2)}ms p99=${scenarioResult.latency.p99Ms.toFixed(2)}ms | err=${totalErrors} | srv=[${topServer}]`,
      )
    }

    const report: BenchmarkRunReport = {
      schemaVersion: BENCHMARK_SCHEMA_VERSION,
      generatedAt: environment.generatedAt,
      date: environment.date,
      mode: options.mode,
      environment,
      microPhases: microRes.data,
      scenarios: results,
      notes,
    }

    if (options.writeReport) {
      const absOutDir = path.resolve(REPO_ROOT, options.outDir)
      await mkdir(absOutDir, { recursive: true })
      const jsonPath = path.join(absOutDir, `${options.name}.json`)
      const mdPath = path.join(absOutDir, `${options.name}.md`)

      await writeFile(jsonPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
      await writeFile(mdPath, renderMarkdownReport(report), 'utf8')

      console.log(`[bench] Wrote JSON baseline: ${path.relative(REPO_ROOT, jsonPath)}`)
      console.log(`[bench] Wrote Markdown report: ${path.relative(REPO_ROOT, mdPath)}`)
    }
  } finally {
    await Promise.all([clientIpc.shutdown(), serverIpc.shutdown()])
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error))
  process.exitCode = 1
})
