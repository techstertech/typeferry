import { mkdir, writeFile } from 'node:fs/promises'
import { Session } from 'node:inspector/promises'
import path from 'node:path'
import { performance } from 'node:perf_hooks'

import { Client, EJSON, LogLevel } from './deps.ts'
import { analyzeCpuProfile, type V8CpuProfile } from './profile-analyzer.ts'
import {
  BENCHMARK_CONFIG_CONSTANTS,
  BENCHMARK_METHODS,
  buildCachedReadPayload,
  buildCrudUpdatePayload,
  buildEchoPayload,
  buildLargeEjsonPayload,
  buildVoidTrackPayload,
  computeLatencyStats,
} from './scenarios.ts'
import type {
  ClientIpcRequest,
  ClientIpcResponse,
  ClientMeasureResult,
  ProfileSummary,
  ResourceDelta,
  ScenarioConfig,
} from './types.ts'

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..')

interface CpuMemSnapshot {
  readonly cpu: NodeJS.CpuUsage
  readonly mem: NodeJS.MemoryUsage
}

function captureSnapshot(): CpuMemSnapshot {
  return {
    cpu: process.cpuUsage(),
    mem: process.memoryUsage(),
  }
}

function computeResourceDelta(
  start: CpuMemSnapshot,
  end: CpuMemSnapshot,
): ResourceDelta {
  return {
    cpuUserMs: (end.cpu.user - start.cpu.user) / 1000,
    cpuSystemMs: (end.cpu.system - start.cpu.system) / 1000,
    rssDeltaBytes: end.mem.rss - start.mem.rss,
    heapUsedDeltaBytes: end.mem.heapUsed - start.mem.heapUsed,
    rssEndBytes: end.mem.rss,
    heapUsedEndBytes: end.mem.heapUsed,
  }
}

async function createClients(
  port: number,
  count: number,
  authToken: string | undefined,
): Promise<Client[]> {
  const clients: Client[] = []

  try {
    for (let i = 0; i < count; i++) {
      const client = new Client({
        host: '127.0.0.1',
        port,
        secure: false,
        logLevel: LogLevel.ERROR,
        ...(authToken ? { initialContext: { token: authToken } } : {}),
      })
      clients.push(client)
    }

    await Promise.all(clients.map((client) => client.isConnected()))
    return clients
  } catch (error) {
    await Promise.all(clients.map((client) => client.close().catch(() => undefined)))
    throw error
  }
}

async function closeClients(clients: readonly Client[]): Promise<void> {
  await Promise.all(clients.map((client) => client.close().catch(() => undefined)))
}

const LARGE_EJSON_POOL_SIZE = 32
const largeEjsonPool = Array.from({ length: LARGE_EJSON_POOL_SIZE }, (_, idx) =>
  buildLargeEjsonPayload(idx, 1337),
)
let nextCacheMissSeq = 1

async function executeSingleOperation(
  client: Client,
  scenario: ScenarioConfig,
  seq: number,
): Promise<{ callsExecuted: number }> {
  const callOpts = scenario.transport === 'http' ? { http: true } : {}

  switch (scenario.callMode) {
    case 'echo': {
      await client.call(BENCHMARK_METHODS.ECHO, buildEchoPayload(seq), callOpts)
      return { callsExecuted: 1 }
    }
    case 'crud-auth': {
      await client.call(
        BENCHMARK_METHODS.CRUD_UPDATE,
        buildCrudUpdatePayload(seq),
        callOpts,
      )
      return { callsExecuted: 1 }
    }
    case 'large-ejson': {
      const payload =
        largeEjsonPool[seq % largeEjsonPool.length] ?? buildLargeEjsonPayload(seq)
      await client.call(BENCHMARK_METHODS.LARGE_EJSON, payload, callOpts)
      return { callsExecuted: 1 }
    }
    case 'cache-hit': {
      await client.call(
        BENCHMARK_METHODS.CACHED_READ,
        buildCachedReadPayload(seq, true),
        callOpts,
      )
      return { callsExecuted: 1 }
    }
    case 'cache-miss': {
      const uniqueSeq = nextCacheMissSeq
      nextCacheMissSeq += 1
      await client.call(
        BENCHMARK_METHODS.CACHED_READ,
        buildCachedReadPayload(uniqueSeq, false),
        callOpts,
      )
      return { callsExecuted: 1 }
    }
    case 'void-ws-batch': {
      const batchSize = BENCHMARK_CONFIG_CONSTANTS.WS_VOID_BATCH_SIZE
      for (let i = 0; i < batchSize; i++) {
        void client.void(
          BENCHMARK_METHODS.VOID_TRACK,
          buildVoidTrackPayload(seq * batchSize + i, 'ws'),
        )
      }
      await client.call(BENCHMARK_METHODS.VOID_BARRIER, {})
      return { callsExecuted: batchSize }
    }
    case 'void-http': {
      const controller = new AbortController()
      await client.void(
        BENCHMARK_METHODS.VOID_TRACK,
        buildVoidTrackPayload(seq, 'http'),
        {
          http: true,
          signal: controller.signal,
        },
      )
      return { callsExecuted: 1 }
    }
  }
}

async function estimatePayloadSizes(
  client: Client,
  scenario: ScenarioConfig,
): Promise<{ reqBytes: number; resBytes: number }> {
  let reqPayload: unknown
  let method: string = BENCHMARK_METHODS.ECHO

  switch (scenario.callMode) {
    case 'echo':
      method = BENCHMARK_METHODS.ECHO
      reqPayload = buildEchoPayload(0)
      break
    case 'crud-auth':
      method = BENCHMARK_METHODS.CRUD_UPDATE
      reqPayload = buildCrudUpdatePayload(0)
      break
    case 'large-ejson':
      method = BENCHMARK_METHODS.LARGE_EJSON
      reqPayload = buildLargeEjsonPayload(0)
      break
    case 'cache-hit':
    case 'cache-miss':
      method = BENCHMARK_METHODS.CACHED_READ
      reqPayload = buildCachedReadPayload(0, scenario.callMode === 'cache-hit')
      break
    case 'void-ws-batch':
    case 'void-http':
      method = BENCHMARK_METHODS.VOID_TRACK
      reqPayload = buildVoidTrackPayload(0, scenario.transport)
      break
  }

  const reqWire = EJSON.stringify({
    t: 'rpc',
    id: '00000000-0000-0000-0000-000000000000',
    method,
    params: reqPayload,
  })
  const reqBytes = Buffer.byteLength(reqWire, 'utf8')

  if (scenario.callMode === 'void-ws-batch' || scenario.callMode === 'void-http') {
    return { reqBytes, resBytes: 0 }
  }

  const resValue = await client.call(
    method,
    reqPayload,
    scenario.transport === 'http' ? { http: true } : {},
  )
  const resWire = EJSON.stringify({
    t: 'rpc:res',
    id: '00000000-0000-0000-0000-000000000000',
    result: resValue,
  })

  return {
    reqBytes,
    resBytes: Buffer.byteLength(resWire, 'utf8'),
  }
}

async function runLoadLoop(
  clients: readonly Client[],
  scenario: ScenarioConfig,
  totalCalls: number,
  recordLatencies: boolean,
): Promise<{
  durationMs: number
  latenciesMs: number[]
  errors: number
  voidSentCount: number
}> {
  const isWsBatch = scenario.callMode === 'void-ws-batch'
  const batchSize = BENCHMARK_CONFIG_CONSTANTS.WS_VOID_BATCH_SIZE
  const totalOps = isWsBatch ? Math.max(1, Math.ceil(totalCalls / batchSize)) : totalCalls
  const workerCount = isWsBatch ? 1 : scenario.concurrency

  let nextOpIndex = 0
  let errors = 0
  let voidSentCount = 0
  const latenciesMs: number[] = []

  const runWorker = async (workerIndex: number): Promise<void> => {
    const client = clients[workerIndex % clients.length]
    if (!client) {
      throw new Error(`Missing client for worker ${workerIndex}`)
    }

    while (true) {
      const seq = nextOpIndex
      nextOpIndex += 1
      if (seq >= totalOps) return

      const opStart = recordLatencies ? performance.now() : 0
      try {
        const { callsExecuted } = await executeSingleOperation(client, scenario, seq)
        if (isWsBatch || scenario.callMode === 'void-http') {
          voidSentCount += callsExecuted
        }
        if (recordLatencies) {
          latenciesMs.push(performance.now() - opStart)
        }
      } catch {
        errors += 1
        if (recordLatencies) {
          latenciesMs.push(performance.now() - opStart)
        }
      }
    }
  }

  const startMs = performance.now()
  await Promise.all(
    Array.from({ length: workerCount }, (_, index) => runWorker(index)),
  )
  const durationMs = Math.max(0.001, performance.now() - startMs)

  return {
    durationMs,
    latenciesMs,
    errors,
    voidSentCount,
  }
}

async function main(): Promise<void> {
  const inspectorSession = new Session()
  inspectorSession.connect()
  await inspectorSession.post('Profiler.enable')
  await inspectorSession.post('Profiler.setSamplingInterval', {
    interval: BENCHMARK_CONFIG_CONSTANTS.PROFILER_INTERVAL_US,
  })

  let profilingActive = false
  let activeClients: Client[] = []
  let activePayloadSizes = { reqBytes: 0, resBytes: 0 }

  const sendResponse = (response: ClientIpcResponse): void => {
    if (typeof process.send === 'function') {
      process.send(response)
    }
  }

  const cleanup = async (): Promise<void> => {
    try {
      if (profilingActive) {
        await inspectorSession.post('Profiler.stop').catch(() => undefined)
        profilingActive = false
      }
      await closeClients(activeClients)
      activeClients = []
    } finally {
      inspectorSession.disconnect()
    }
  }

  const handleRequest = async (message: ClientIpcRequest): Promise<void> => {
    try {
      switch (message.type) {
        case 'prepareScenario': {
          await closeClients(activeClients)
          activeClients = await createClients(
            message.port,
            message.scenario.clients,
            message.scenario.authenticated ? message.authToken : undefined,
          )
          const firstClient = activeClients[0]
          if (!firstClient) {
            throw new Error('No clients initialized')
          }
          activePayloadSizes = await estimatePayloadSizes(
            firstClient,
            message.scenario,
          )
          await runLoadLoop(
            activeClients,
            message.scenario,
            message.scenario.warmupCalls,
            false,
          )
          sendResponse({
            id: message.id,
            ok: true,
            type: 'prepareScenario',
            data: activePayloadSizes,
          })
          return
        }
        case 'runMeasure': {
          if (activeClients.length === 0) {
            throw new Error('Scenario clients not prepared before runMeasure')
          }

          const startSnapshot = captureSnapshot()
          const measured = await runLoadLoop(
            activeClients,
            message.scenario,
            message.scenario.measureCalls,
            true,
          )
          const endSnapshot = captureSnapshot()

          const actualCalls =
            message.scenario.callMode === 'void-ws-batch'
              ? measured.voidSentCount
              : message.scenario.measureCalls

          const data: ClientMeasureResult = {
            durationMs: measured.durationMs,
            throughputCallsPerSec: (actualCalls / measured.durationMs) * 1000,
            errors: measured.errors,
            voidSentCount: measured.voidSentCount,
            approxRequestBytes: activePayloadSizes.reqBytes,
            approxResponseBytes: activePayloadSizes.resBytes,
            latency: computeLatencyStats(measured.latenciesMs),
            clientResources: computeResourceDelta(startSnapshot, endSnapshot),
          }

          sendResponse({
            id: message.id,
            ok: true,
            type: 'runMeasure',
            data,
          })
          return
        }
        case 'runProfile': {
          if (activeClients.length === 0) {
            throw new Error('Scenario clients not prepared before runProfile')
          }

          profilingActive = true
          await inspectorSession.post('Profiler.start')
          const profiled = await runLoadLoop(
            activeClients,
            message.scenario,
            message.scenario.profileCalls,
            false,
          )
          const stopResult = await inspectorSession.post('Profiler.stop')
          profilingActive = false

          const profile = stopResult.profile as unknown as V8CpuProfile
          const absOut = path.resolve(REPO_ROOT, message.profilePath)
          await mkdir(path.dirname(absOut), { recursive: true })
          await writeFile(absOut, JSON.stringify(profile), 'utf8')

          const summary: ProfileSummary = analyzeCpuProfile(profile, 'client', {
            repoRoot: REPO_ROOT,
            profilePath: message.profilePath,
          })

          sendResponse({
            id: message.id,
            ok: true,
            type: 'runProfile',
            data: {
              profile: summary,
              voidSentCount: profiled.voidSentCount,
              errors: profiled.errors,
            },
          })
          return
        }
        case 'releaseScenario': {
          await closeClients(activeClients)
          activeClients = []
          sendResponse({ id: message.id, ok: true, type: 'releaseScenario' })
          return
        }
        case 'shutdown': {
          await cleanup()
          sendResponse({ id: message.id, ok: true, type: 'shutdown' })
          process.exit(0)
        }
      }
    } catch (error) {
      sendResponse({
        id: message.id,
        ok: false,
        error: error instanceof Error ? error.stack ?? error.message : String(error),
      })
    }
  }

  process.on('message', (msg: unknown) => {
    void handleRequest(msg as ClientIpcRequest)
  })

  process.on('SIGTERM', () => {
    void cleanup().finally(() => process.exit(0))
  })
}

main().catch((error: unknown) => {
  console.error(error)
  process.exit(1)
})
