/**
 * Test-only TypeScript loopback conformance server exposing `/__test/*`.
 *
 * Never imported or re-exported by production `typeferry/server` entrypoints.
 * Each `POST /__test/configure` spins up a fresh unmodified TypeFerry `Server`
 * bound to `127.0.0.1:0` and returns its `wirePort` so HTTP and WebSocket
 * scenarios exercise the exact production transports with zero proxy layer.
 */

import http, {
  type IncomingMessage,
  type Server as NodeHttpServer,
  type ServerResponse,
} from 'node:http'
import type { AddressInfo } from 'node:net'

import {
  type ClientNode,
  Server,
  type ServerOptions,
} from '../../server'
import { getRoomName } from '../../server/methods'
import { ServerEvents } from '../../utils'
import { PublicError } from '../../utils/errors'

import { buildSchema } from './harness'
import {
  type ConformanceCapability,
  type HandlerSpec,
  type ProtocolSetup,
  TFTEST_IR_SCHEMA_VERSION,
} from './ir-schema'

export const TS_CONFORMANCE_CAPABILITIES: readonly ConformanceCapability[] = [
  'ejson',
  'http',
  'ws',
  'multi_client',
  'frame_size_limit',
  'origin_admission',
  'body_limit',
  'rate_limit',
  'response_headers',
  'auth',
  'cache',
  'rooms',
  'room_caps',
  'redis_codec',
  'room_name',
  'auth_primitives',
  'concurrency_latch',
]

export interface RunningTsConformanceServer {
  port: number
  close(): Promise<void>
}

interface EmitRequest {
  channel: string
  event: string
  params?: unknown
  excludeUuid?: string
}

type InspectRequest =
  | { kind: 'roomSize'; channel: string; event: string }
  | { kind: 'clientCount' }
  | { kind: 'clientAuthenticated'; uuid: string }

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []

  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }

  const text = Buffer.concat(chunks).toString('utf8').trim()

  return text ? JSON.parse(text) : {}
}

function sendJson(
  response: ServerResponse,
  status: number,
  body: unknown,
): void {
  response.statusCode = status
  response.setHeader('content-type', 'application/json')
  response.end(JSON.stringify(body))
}

function createLatches(): {
  wait: (key: string) => Promise<string>
  release: (key: string) => boolean
  releaseAll: () => void
} {
  const pending = new Map<string, () => void>()

  return {
    async wait(key: string): Promise<string> {
      if (pending.has(key)) {
        throw new PublicError('wait key already active')
      }

      await new Promise<void>(resolve => {
        pending.set(key, resolve)
      })

      pending.delete(key)

      return 'released'
    },
    release(key: string): boolean {
      const resolve = pending.get(key)

      if (!resolve) return false

      pending.delete(key)
      resolve()

      return true
    },
    releaseAll(): void {
      for (const resolve of pending.values()) {
        resolve()
      }
      pending.clear()
    },
  }
}

function buildIrHandler(
  spec: HandlerSpec,
  latches: ReturnType<typeof createLatches>,
): (this: ClientNode, params: unknown) => Promise<unknown> | unknown {
  switch (spec.kind) {
    case 'const':
      return async () => spec.value

    case 'echo':
      return async (params: unknown) => params

    case 'add_two_integers':
      return async (params: unknown) => {
        const record = (params ?? {}) as { a: number; b: number }
        return Number(record.a) + Number(record.b)
      }

    case 'increment_counter': {
      let calls = 0

      return () => ++calls
    }

    case 'return_user_id':
      return async function (this: ClientNode) {
        return this.userId ?? null
      }

    case 'inspect_client':
      return async function (this: ClientNode) {
        return {
          uuid: this.uuid,
          remoteAddress: Array.isArray(this.remoteAddress)
            ? (this.remoteAddress[0] ?? '')
            : this.remoteAddress,
          userId: this.userId ?? null,
        }
      }

    case 'public_error':
      return async () => {
        throw new PublicError(spec.message)
      }

    case 'internal_error':
      return async () => {
        throw new Error(spec.detail)
      }

    case 'set_response_headers':
      return async function (this: ClientNode) {
        for (const [name, value] of spec.headers) {
          this.res?.setHeader(name, value)
        }
        return spec.value
      }

    case 'latch_wait':
      return async (params: unknown) => {
        const key = String(((params ?? {}) as { key?: string }).key ?? '')
        return await latches.wait(key)
      }

    case 'latch_release':
      return async (params: unknown) => {
        const key = String(((params ?? {}) as { key?: string }).key ?? '')
        return latches.release(key)
      }
  }
}

function resolveTestRedisUrl(): string | undefined {
  return process.env.REDIS_URL || process.env.TYPEFERRY_TEST_REDIS_URL || undefined
}

function toServerOptions(setup: ProtocolSetup): ServerOptions {
  const opts = setup.serverOptions
  const rateLimit =
    opts?.disableRateLimit === true
      ? false
      : opts?.rateLimitMax !== undefined
        ? {
            max: opts.rateLimitMax,
            interval: opts.rateLimitWindowMs ?? 60_000,
          }
        : false

  const wsOpts: Record<string, unknown> = {}

  if (opts?.allowOriginless !== undefined) {
    wsOpts.allowOriginless = opts.allowOriginless
  }

  if (opts?.maxWsMessageBytes !== undefined) {
    wsOpts.maxPayload = opts.maxWsMessageBytes
  }

  const redisUrl = opts?.redisEnabled ? resolveTestRedisUrl() : undefined
  const redisOpts = redisUrl
    ? {
        url: redisUrl,
        ...(opts?.redisSigningSecret === undefined
          ? {}
          : { signingSecret: opts.redisSigningSecret }),
      }
    : undefined

  return {
    globalInstance: false,
    host: '127.0.0.1',
    port: 0,
    debug: false,
    rateLimit,
    ...(opts?.origins === undefined ? {} : { origins: opts.origins }),
    ...(opts?.allowOriginless === undefined
      ? {}
      : { allowOriginless: opts.allowOriginless }),
    ...(opts?.maxBodyBytes === undefined
      ? {}
      : { maxRequestBodySize: opts.maxBodyBytes }),
    ...(Object.keys(wsOpts).length === 0 ? {} : { ws: wsOpts }),
    ...(redisOpts === undefined ? {} : { redis: redisOpts }),
  }
}

/**
 * Starts the loopback TypeScript conformance control-plane server.
 */
export async function startTsConformanceServer(): Promise<RunningTsConformanceServer> {
  let activeServer: Server | null = null
  let activeLatches = createLatches()

  const closeActiveServer = async (): Promise<void> => {
    activeLatches.releaseAll()

    if (activeServer) {
      const prev = activeServer
      activeServer = null
      await prev.close()
    }
  }

  const controlServer: NodeHttpServer = http.createServer(
    (request, response) => {
      void (async () => {
        try {
          const url = request.url ?? ''

          if (request.method === 'GET' && url === '/__test/capabilities') {
            const capabilities = [
              ...TS_CONFORMANCE_CAPABILITIES,
              ...(resolveTestRedisUrl() ? (['redis'] as const) : []),
            ]
            sendJson(response, 200, {
              target: 'ts',
              schemaVersion: TFTEST_IR_SCHEMA_VERSION,
              capabilities,
            })
            return
          }

          if (request.method === 'POST' && url === '/__test/configure') {
            const setup = (await readJsonBody(request)) as ProtocolSetup

            await closeActiveServer()
            activeLatches = createLatches()

            const serverOpts = toServerOptions(setup)
            const server = new Server(serverOpts)
            const redisReady =
              setup.serverOptions?.redisEnabled && resolveTestRedisUrl()
                ? new Promise<void>((resolve, reject) => {
                    const timer = setTimeout(
                      () => reject(new Error('Timed out waiting for TS Redis connect')),
                      5_000,
                    )
                    server.once(ServerEvents.REDIS_CONNECT, () => {
                      clearTimeout(timer)
                      resolve()
                    })
                  })
                : Promise.resolve()

            await Promise.all([server.isReady(), redisReady])

            for (const methodSpec of setup.methods ?? []) {
              const handler = buildIrHandler(methodSpec.handler, activeLatches)
              const schema = methodSpec.schema
                ? buildSchema({
                    reject_all: methodSpec.schema.rejectAll,
                    issues: methodSpec.schema.issues,
                  })
                : undefined

              server.addMethod(methodSpec.name, handler as never, {
                protected: Boolean(methodSpec.protected),
                cache: Boolean(methodSpec.cache),
                ...(schema ? { schema } : {}),
              })
            }

            for (const eventSpec of setup.events ?? []) {
              server.addEvent(eventSpec.name, {
                ...(eventSpec.protected === undefined
                  ? {}
                  : { protected: eventSpec.protected }),
                ...(eventSpec.user === undefined ? {} : { user: eventSpec.user }),
                ...(eventSpec.excludeOriginator === undefined
                  ? {}
                  : { excludeOriginator: eventSpec.excludeOriginator }),
                ...(eventSpec.cluster === undefined
                  ? {}
                  : { cluster: eventSpec.cluster }),
              })
            }

            if (setup.auth) {
              const { acceptToken, user } = setup.auth

              server.setAuth({
                auth: async function (this: ClientNode, context) {
                  if (context?.token === acceptToken) {
                    return { user }
                  }
                  return false
                },
                logIn: async () => true,
              })
            }

            activeServer = server
            sendJson(response, 200, { ok: true, wirePort: server.port })
            return
          }

          if (request.method === 'POST' && url === '/__test/emit') {
            if (!activeServer) {
              sendJson(response, 409, { error: 'Server not configured' })
              return
            }

            const payload = (await readJsonBody(request)) as EmitRequest
            const channel = activeServer.channel(payload.channel)
            const emitParams =
              payload.excludeUuid !== undefined &&
              payload.params !== null &&
              typeof payload.params === 'object' &&
              !Array.isArray(payload.params)
                ? { ...(payload.params as Record<string, unknown>), uuid: payload.excludeUuid }
                : payload.params

            channel.emit(payload.event, emitParams)

            sendJson(response, 200, { ok: true })
            return
          }

          if (request.method === 'POST' && url === '/__test/inspect') {
            if (!activeServer) {
              sendJson(response, 409, { error: 'Server not configured' })
              return
            }

            const query = (await readJsonBody(request)) as InspectRequest

            if (query.kind === 'roomSize') {
              const room = getRoomName(query.channel, query.event)
              const size =
                activeServer.webSocketTransport?.rooms.getRoomSize(room) ?? 0
              sendJson(response, 200, { roomSize: size })
              return
            }

            if (query.kind === 'clientCount') {
              sendJson(response, 200, {
                clientCount: activeServer.allClients.size,
              })
              return
            }

            if (query.kind === 'clientAuthenticated') {
              const node = activeServer.allClients.get(query.uuid)
              sendJson(response, 200, {
                authenticated: node ? node.authenticated : false,
              })
              return
            }

            sendJson(response, 400, { error: 'Unknown inspect query' })
            return
          }

          sendJson(response, 404, { error: 'Not found' })
        } catch (error) {
          sendJson(response, 500, {
            error: error instanceof Error ? error.message : String(error),
          })
        }
      })()
    },
  )

  await new Promise<void>((resolve, reject) => {
    controlServer.once('error', reject)
    controlServer.listen(0, '127.0.0.1', () => resolve())
  })

  const address = controlServer.address() as AddressInfo

  return {
    port: address.port,
    async close(): Promise<void> {
      await closeActiveServer()
      await new Promise<void>(resolve => controlServer.close(() => resolve()))
    },
  }
}
