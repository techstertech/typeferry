import type { Server as NodeHttpServer } from 'node:http'

import { Hono } from 'hono'
import { z } from 'zod'

import { EJSON } from '../ejson'
import type { Server } from '../server'
import { Methods, Presentation } from '../utils'

const LOOPBACK_NODE_CONN_INFO = {
  incoming: {
    socket: {
      remoteAddress: '127.0.0.1',
      remoteFamily: 'IPv4',
      remotePort: 0,
    },
  },
} as const

/** Structural HTTP response shape returned by `supertest`-compatible agents. */
export interface HttpTestResponse {
  readonly status: number
  readonly text: string
}

/** Structural request builder matching `supertest` `.post(...)` chains. */
export interface HttpTestRequestBuilder extends PromiseLike<HttpTestResponse> {
  set(field: string, value: string): this
  send(body: string | object): this
}

/** Structural HTTP client compatible with `supertest` agents. */
export interface HttpTestAgent {
  post(url: string): HttpTestRequestBuilder
}

const rpcAuthResponseSchema = z.object({
  result: z
    .object({
      token: z.string().optional(),
      accessToken: z.string().optional(),
      exp: z.number().optional(),
      iat: z.number().optional(),
    })
    .optional(),
  error: z.object({ message: z.string() }).optional(),
})

/** Decoded login RPC envelope returned by {@link parseRpcAuthResponse}. */
export type ParsedRpcAuthResponse = z.infer<typeof rpcAuthResponseSchema>

/** Parses an EJSON login response returned from `/__h`. */
export function parseRpcAuthResponse(text: string): ParsedRpcAuthResponse {
  return rpcAuthResponseSchema.parse(EJSON.parse(text))
}

/**
 * Creates a standalone Hono app whose in-memory `app.request()` / `app.fetch()`
 * calls supply `@hono/node-server` loopback connection bindings needed by
 * TypeFerry's HTTP middleware (`getConnInfo`).
 */
export function createNodeTestHonoApp(): Hono {
  const app = new Hono()
  const baseFetch = app.fetch.bind(app)

  app.fetch = (request, env, executionCtx) =>
    baseFetch(request, env ?? LOOPBACK_NODE_CONN_INFO, executionCtx)

  return app
}

/**
 * Returns the active Node.js HTTP listener owned by `server` (defaulting to
 * `global.TypeFerry`), failing clearly if no listener is initialized.
 */
export function getTypeFerryHttpServer(server?: Server): NodeHttpServer {
  const target = server ?? global.TypeFerry
  const httpServer = target?.httpTransport?.http
  if (!httpServer) {
    throw new Error('Expected the TypeFerry Node.js HTTP listener to exist')
  }
  return httpServer
}

/** Options accepted by {@link loginHttpUser}. */
export interface LoginHttpUserOptions {
  readonly method?: string
  readonly rpcPath?: string
}

/**
 * Logs in via TypeFerry's HTTP RPC transport (`/__h`) and returns the minted
 * bearer token.
 */
export async function loginHttpUser(
  agent: HttpTestAgent,
  params: Readonly<Record<string, unknown>>,
  options: LoginHttpUserOptions = {},
): Promise<{ readonly token: string }> {
  const loginBody = EJSON.stringify({
    payload: {
      uuid: Presentation.uuid(),
      method: options.method ?? Methods.RPC_LOGIN,
      params,
    },
    context: {},
  })

  const response = await agent
    .post(options.rpcPath ?? '/__h')
    .set('Content-Type', 'text/plain')
    .send(loginBody)

  if (response.status !== 200) {
    throw new Error(`HTTP login request returned status ${response.status}`)
  }

  const data = parseRpcAuthResponse(response.text)
  if (data.error) {
    throw new Error(`Login failed: ${data.error.message}`)
  }

  const token = data.result?.token ?? data.result?.accessToken
  if (!token) {
    throw new Error('Login returned no token')
  }

  return { token }
}

/**
 * Invokes a TypeFerry RPC method over HTTP (`/__h`) with an authenticated token
 * and decodes the EJSON response.
 */
export async function callHttpMethod<T = unknown>(
  agent: HttpTestAgent,
  token: string,
  method: string,
  parameters: Readonly<Record<string, unknown>> = {},
  rpcPath = '/__h',
): Promise<{ readonly result?: T; readonly error?: { readonly message: string } }> {
  const body = EJSON.stringify({
    payload: {
      uuid: Presentation.uuid(),
      method,
      params: parameters,
    },
    context: { token },
  })

  const response = await agent
    .post(rpcPath)
    .set('Content-Type', 'text/plain')
    .send(body)

  if (response.status !== 200) {
    throw new Error(`HTTP RPC call "${method}" returned status ${response.status}`)
  }

  return EJSON.parse(response.text) as {
    readonly result?: T
    readonly error?: { readonly message: string }
  }
}
