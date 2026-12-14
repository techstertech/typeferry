import { randomBytes } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { Session } from 'node:inspector/promises'
import path from 'node:path'
import { performance } from 'node:perf_hooks'

import {
  ClientNode,
  EJSON,
  Presentation,
  Server,
  signAccessToken,
  verifyAccessToken,
  z,
  type ClientNodeContext,
} from './deps.ts'
import { analyzeCpuProfile, type V8CpuProfile } from './profile-analyzer.ts'
import {
  BENCHMARK_CONFIG_CONSTANTS,
  BENCHMARK_METHODS,
  buildCrudUpdatePayload,
  buildEchoPayload,
  buildLargeEjsonPayload,
  type CrudUpdatePayload,
} from './scenarios.ts'
import {
  buildFanoutPayload,
  FANOUT_BROADCAST_METHOD,
  FANOUT_CHANNEL,
  FANOUT_EVENT_NAME,
} from './fanout-scenarios.ts'
import type {
  BenchmarkMode,
  FanoutPayloadKind,
  MicroPhaseResult,
  ProfileSummary,
  ResourceDelta,
  ServerIpcRequest,
  ServerIpcResponse,
} from './types.ts'

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..')

interface StoredCrudRecord {
  readonly id: string
  readonly title: string
  readonly count: number
  readonly tags: readonly string[]
  readonly active: boolean
  readonly updatedAt: Date
  readonly revision: number
}

const crudSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  count: z.number().int().nonnegative(),
  tags: z.array(z.string().min(1)).min(1),
  active: z.boolean(),
})

type CrudInput = CrudUpdatePayload

const largeEjsonResponseTemplate = buildLargeEjsonPayload(0, 2026)
const crudStore = new Map<string, StoredCrudRecord>()
let voidProcessedCount = 0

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

async function runSyncMicro(
  id: string,
  label: string,
  iterations: number,
  payloadBytes: number,
  fn: () => void,
): Promise<MicroPhaseResult> {
  const warmup = Math.min(250, Math.max(25, Math.floor(iterations / 10)))
  for (let i = 0; i < warmup; i++) fn()

  const start = performance.now()
  for (let i = 0; i < iterations; i++) fn()
  const totalMs = Math.max(0.001, performance.now() - start)

  return {
    id,
    label,
    iterations,
    totalMs,
    usPerOp: (totalMs * 1000) / iterations,
    opsPerSec: (iterations / totalMs) * 1000,
    payloadBytes,
  }
}

async function runAsyncMicro(
  id: string,
  label: string,
  iterations: number,
  payloadBytes: number,
  fn: () => Promise<unknown>,
): Promise<MicroPhaseResult> {
  const warmup = Math.min(200, Math.max(25, Math.floor(iterations / 10)))
  for (let i = 0; i < warmup; i++) await fn()

  const start = performance.now()
  for (let i = 0; i < iterations; i++) await fn()
  const totalMs = Math.max(0.001, performance.now() - start)

  return {
    id,
    label,
    iterations,
    totalMs,
    usPerOp: (totalMs * 1000) / iterations,
    opsPerSec: (iterations / totalMs) * 1000,
    payloadBytes,
  }
}

async function main(): Promise<void> {
  const jwtSecret = randomBytes(32).toString('hex')
  const authConfig = {
    secret: jwtSecret,
    algorithm: 'HS256' as const,
    accessTokenExpiryMinutes: BENCHMARK_CONFIG_CONSTANTS.AUTH_TOKEN_EXPIRY_MINUTES,
  }

  const benchmarkUserId = 'bench-user-1'
  const nowSeconds = Math.floor(Date.now() / 1000)
  const expirySeconds =
    BENCHMARK_CONFIG_CONSTANTS.AUTH_TOKEN_EXPIRY_MINUTES * 60
  const authToken = signAccessToken(
    {
      userId: benchmarkUserId,
      sessionId: 'bench-session-1',
      iat: nowSeconds,
      exp: nowSeconds + expirySeconds,
    },
    authConfig,
  )

  const server = new Server({
    host: '127.0.0.1',
    port: 0,
    globalInstance: false,
    listen: false,
    debug: false,
    origins: ['http://127.0.0.1'],
    allowOriginless: true,
    ws: {
      allowOriginless: true,
      maxConcurrentRpcs: 64,
    },
    rateLimit: {
      max: 10_000_000,
      interval: 60_000,
    },
  })

  server.setAuth({
    auth: (context: ClientNodeContext): ClientNodeContext | false => {
      const token = context.token
      if (typeof token !== 'string' || token.length === 0) return false
      const verified = verifyAccessToken(token, authConfig)
      if (!verified) return false
      return {
        user: {
          _id: verified.userId,
          email: 'bench@example.test',
        },
      }
    },
    logIn: () => ({ token: authToken }),
  })

  server.addMethod<{ seq: number; msg: string }, { ok: boolean; seq: number; echo: string }>(
    BENCHMARK_METHODS.ECHO,
    (params) => ({
      ok: true,
      seq: params.seq,
      echo: params.msg,
    }),
  )

  const stampMiddleware = (params: CrudInput): CrudInput => ({
    ...params,
    title: params.title.trim(),
  })

  const tagNormalizeMiddleware = (params: CrudInput): CrudInput => ({
    ...params,
    tags: params.tags.map((tag: string) => tag.toLowerCase()),
  })

  server.addMethod<CrudInput, StoredCrudRecord, typeof crudSchema>(
    BENCHMARK_METHODS.CRUD_UPDATE,
    function (params) {
      const existing = crudStore.get(params.id)
      const next: StoredCrudRecord = {
        id: params.id,
        title: params.title,
        count: params.count + 1,
        tags: params.tags,
        active: params.active,
        updatedAt: new Date(),
        revision: (existing?.revision ?? 0) + 1,
      }
      crudStore.set(params.id, next)
      return next
    },
    {
      protected: true,
      schema: crudSchema,
      middleware: [stampMiddleware, tagNormalizeMiddleware],
    },
  )

  server.addMethod(
    BENCHMARK_METHODS.LARGE_EJSON,
    (params: { batchId?: string }) => ({
      ...largeEjsonResponseTemplate,
      echoBatchId: params?.batchId ?? largeEjsonResponseTemplate.batchId,
    }),
  )

  server.addMethod<{ key: string; bucket: number }, { key: string; bucket: number; computed: number }>(
    BENCHMARK_METHODS.CACHED_READ,
    (params) => ({
      key: params.key,
      bucket: params.bucket,
      computed: params.bucket * 31 + params.key.length,
    }),
    {
      cache: true,
      maxAge: BENCHMARK_CONFIG_CONSTANTS.CACHE_MAX_AGE_MS,
    },
  )

  server.addMethod<{ seq: number; source: string }, void>(
    BENCHMARK_METHODS.VOID_TRACK,
    () => {
      voidProcessedCount += 1
    },
  )

  server.addMethod<Record<string, never>, { voidProcessedCount: number }>(
    BENCHMARK_METHODS.VOID_BARRIER,
    () => ({ voidProcessedCount }),
  )

  server.addEvent(FANOUT_EVENT_NAME)

  server.addMethod<
    { channel?: string; broadcastId: number; payloadKind: FanoutPayloadKind },
    { ok: boolean; broadcastId: number }
  >(FANOUT_BROADCAST_METHOD, (params) => {
    const channelName = params?.channel ?? FANOUT_CHANNEL
    const broadcastId = params?.broadcastId ?? 0
    const payloadKind = params?.payloadKind ?? 'small'
    const payload = buildFanoutPayload(broadcastId, payloadKind)

    server.channel(channelName).emit(FANOUT_EVENT_NAME, payload)
    return { ok: true, broadcastId }
  })

  let inspectorSession: Session | undefined
  let scenarioStartSnapshot: CpuMemSnapshot | undefined
  let profilingActive = false

  const sendResponse = (response: ServerIpcResponse): void => {
    if (typeof process.send === 'function') {
      process.send(response)
    }
  }

  const runMicroPhases = async (mode: BenchmarkMode): Promise<readonly MicroPhaseResult[]> => {
    const scale = mode === 'full' ? 1 : 0.2
    const smallIterations = Math.round(50_000 * scale)
    const mediumIterations = Math.round(25_000 * scale)
    const largeIterations = Math.round(1_500 * scale)
    const invokeIterations = Math.round(15_000 * scale)

    const echoSample = buildEchoPayload(1)
    const echoWire = EJSON.stringify(echoSample)
    const crudSample = buildCrudUpdatePayload(1)
    const crudWire = EJSON.stringify(crudSample)
    const largeSample = buildLargeEjsonPayload(1)
    const largeWire = EJSON.stringify(largeSample)

    const crudMethod = server.getMethod(BENCHMARK_METHODS.CRUD_UPDATE)
    if (!crudMethod) {
      throw new Error('Missing bench.crudUpdate method')
    }

    const dummyNode = new ClientNode(server)
    dummyNode.isServer = true
    dummyNode.authenticated = true
    dummyNode.setContext({
      user: { _id: benchmarkUserId, email: 'bench@example.test' },
    })

    const results: MicroPhaseResult[] = []

    results.push(
      await runSyncMicro(
        'ejson.encode.small',
        'EJSON.stringify (small echo)',
        smallIterations,
        Buffer.byteLength(echoWire, 'utf8'),
        () => {
          void Presentation.encode(echoSample)
        },
      ),
    )

    results.push(
      await runSyncMicro(
        'ejson.decode.small',
        'EJSON.parse (small echo)',
        smallIterations,
        Buffer.byteLength(echoWire, 'utf8'),
        () => {
          void Presentation.decode(echoWire)
        },
      ),
    )

    results.push(
      await runSyncMicro(
        'ejson.encode.crud',
        'EJSON.stringify (CRUD payload)',
        mediumIterations,
        Buffer.byteLength(crudWire, 'utf8'),
        () => {
          void Presentation.encode(crudSample)
        },
      ),
    )

    results.push(
      await runSyncMicro(
        'ejson.decode.crud',
        'EJSON.parse (CRUD payload)',
        mediumIterations,
        Buffer.byteLength(crudWire, 'utf8'),
        () => {
          void Presentation.decode(crudWire)
        },
      ),
    )

    results.push(
      await runSyncMicro(
        'ejson.encode.large',
        'EJSON.stringify (large nested EJSON)',
        largeIterations,
        Buffer.byteLength(largeWire, 'utf8'),
        () => {
          void Presentation.encode(largeSample)
        },
      ),
    )

    results.push(
      await runSyncMicro(
        'ejson.decode.large',
        'EJSON.parse (large nested EJSON)',
        largeIterations,
        Buffer.byteLength(largeWire, 'utf8'),
        () => {
          void Presentation.decode(largeWire)
        },
      ),
    )

    results.push(
      await runSyncMicro(
        'auth.verifyAccessToken',
        'JWT verifyAccessToken (HS256)',
        mediumIterations,
        Buffer.byteLength(authToken, 'utf8'),
        () => {
          void verifyAccessToken(authToken, authConfig)
        },
      ),
    )

    results.push(
      await runSyncMicro(
        'schema.zodSafeParse',
        'Zod crudSchema.safeParse',
        mediumIterations,
        Buffer.byteLength(crudWire, 'utf8'),
        () => {
          void crudSchema.safeParse(crudSample)
        },
      ),
    )

    results.push(
      await runAsyncMicro(
        'method.middlewareChain',
        'Method.runMiddleware (2 interceptors)',
        invokeIterations,
        Buffer.byteLength(crudWire, 'utf8'),
        () => crudMethod.runMiddleware(crudSample, dummyNode),
      ),
    )

    results.push(
      await runAsyncMicro(
        'method.invokeDirect',
        'Server.invoke (CRUD auth+schema+middleware)',
        invokeIterations,
        Buffer.byteLength(crudWire, 'utf8'),
        () =>
          server.invoke(BENCHMARK_METHODS.CRUD_UPDATE, crudSample, {
            authenticated: true,
            context: { user: { _id: benchmarkUserId, email: 'bench@example.test' } },
          }),
      ),
    )

    return results
  }

  const cleanup = async (): Promise<void> => {
    try {
      if (profilingActive && inspectorSession) {
        await inspectorSession.post('Profiler.stop').catch(() => undefined)
        profilingActive = false
      }
      inspectorSession?.disconnect()
      inspectorSession = undefined
    } finally {
      await server.close().catch(() => undefined)
    }
  }

  const handleRequest = async (message: ServerIpcRequest): Promise<void> => {
    try {
      switch (message.type) {
        case 'init': {
          await server.start()
          inspectorSession = new Session()
          inspectorSession.connect()
          await inspectorSession.post('Profiler.enable')
          await inspectorSession.post('Profiler.setSamplingInterval', {
            interval: BENCHMARK_CONFIG_CONSTANTS.PROFILER_INTERVAL_US,
          })
          sendResponse({
            id: message.id,
            ok: true,
            type: 'init',
            data: {
              port: server.port,
              authToken,
              userId: benchmarkUserId,
            },
          })
          return
        }
        case 'runMicroPhases': {
          const data = await runMicroPhases(message.mode)
          sendResponse({
            id: message.id,
            ok: true,
            type: 'runMicroPhases',
            data,
          })
          return
        }
        case 'beginScenario': {
          scenarioStartSnapshot = captureSnapshot()
          sendResponse({ id: message.id, ok: true, type: 'beginScenario' })
          return
        }
        case 'endScenario': {
          const endSnapshot = captureSnapshot()
          const startSnapshot = scenarioStartSnapshot ?? endSnapshot
          scenarioStartSnapshot = undefined
          sendResponse({
            id: message.id,
            ok: true,
            type: 'endScenario',
            data: computeResourceDelta(startSnapshot, endSnapshot),
          })
          return
        }
        case 'startProfile': {
          if (!inspectorSession) {
            throw new Error('Server inspector session not initialized')
          }
          profilingActive = true
          await inspectorSession.post('Profiler.start')
          sendResponse({ id: message.id, ok: true, type: 'startProfile' })
          return
        }
        case 'stopProfile': {
          if (!inspectorSession) {
            throw new Error('Server inspector session not initialized')
          }
          const result = await inspectorSession.post('Profiler.stop')
          profilingActive = false
          const profile = result.profile as unknown as V8CpuProfile
          const absOut = path.resolve(REPO_ROOT, message.profilePath)
          await mkdir(path.dirname(absOut), { recursive: true })
          await writeFile(absOut, JSON.stringify(profile), 'utf8')
          const summary: ProfileSummary = analyzeCpuProfile(profile, 'server', {
            repoRoot: REPO_ROOT,
            profilePath: message.profilePath,
          })
          sendResponse({
            id: message.id,
            ok: true,
            type: 'stopProfile',
            data: summary,
          })
          return
        }
        case 'getVoidCount': {
          sendResponse({
            id: message.id,
            ok: true,
            type: 'getVoidCount',
            data: voidProcessedCount,
          })
          return
        }
        case 'resetState': {
          crudStore.clear()
          voidProcessedCount = 0
          sendResponse({ id: message.id, ok: true, type: 'resetState' })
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
    void handleRequest(msg as ServerIpcRequest)
  })

  process.on('SIGTERM', () => {
    void cleanup().finally(() => process.exit(0))
  })
}

main().catch((error: unknown) => {
  console.error(error)
  process.exit(1)
})
