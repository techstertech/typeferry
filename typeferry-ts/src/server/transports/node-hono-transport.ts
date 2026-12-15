import { getConnInfo } from '@hono/node-server/conninfo'
import { getRequestListener, type HttpBindings } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import type { Context, MiddlewareHandler } from 'hono'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { cors } from 'hono/cors'
import {
  createServer,
  type IncomingMessage,
  type Server as NodeHttpServer,
  type ServerResponse,
} from 'node:http'
import type { AddressInfo } from 'node:net'
import { PassThrough } from 'node:stream'

import { EJSON } from '../../ejson'
import {
  CLIENT_ID_HEADER_KEY,
  Errors,
  PayloadType,
  Presentation,
  PublicError,
  SchemaValidationError,
  ServerEvents,
  TOKEN_HEADER_KEY,
} from '../../utils'
import { ClientNode } from '../client-node'
import type { ClientNodeContext } from '../client-node'
import { redactMethodTelemetry, type Method } from '../method'
import type { TypeFerryRequest, TypeFerryResponse } from '../request-types'
import type { RateLimit, RequestBodySizeLimit, Server } from '../server'
import { rateLimiter, type DisposableRateLimiter } from './hono-rate-limit'
import { streamingBodyLimit } from './hono-streaming-body-limit'
import { createOriginChecker } from './origin-policy'
import {
  HttpTransportEvents,
  SERVER_NOT_READY_RESPONSE,
} from './node-hono-transport-contract'
import {
  createSecurityHeadersMiddleware,
  resolveSecurityHeaders,
  type ResolvedSecurityHeaders,
  type SecurityHeadersOptions,
} from './security-headers'
import { AUTH_TIMEOUT_MS } from './ws-shared'

const RPC_PATH = '/__h'
const CLIENT_ID_HEADER_PATTERN = /^[a-zA-Z0-9-]{1,64}$/
const FAST_TEXT_CONTENT_TYPE = 'text/plain; charset=UTF-8'

interface NodeTransportRoutes {
  readonly baseRouteCount: number
  readonly originAllowed: (origin: string | undefined) => boolean
  readonly origins: readonly string[] | undefined
  readonly rpcBodyPolicy: { readonly maxSize: number; readonly streaming: boolean }
}

/**
 * Node.js HTTP transport backed by a Hono application.
 *
 * The adapter server is created without listening so the WebSocket transport
 * can attach its upgrade handler before the listener accepts traffic.
 */
export class NodeHonoTransport {
  server: Server
  app: Hono
  http: NodeHttpServer | undefined
  private httpRateLimiter: DisposableRateLimiter | undefined
  private authTimeoutMs: number
  private securityHeaders: ResolvedSecurityHeaders
  private healthPath: string | undefined
  private listeningStarted = false
  private fastRouteState: NodeTransportRoutes

  constructor(
    server: Server,
    origins: string[] | undefined,
    limit: RateLimit,
    maxRequestBodySize: number,
    requestBodySizeLimits: readonly RequestBodySizeLimit[] = [],
    allowOriginless = false,
    authTimeoutMs: number = AUTH_TIMEOUT_MS,
    securityHeaders?: boolean | SecurityHeadersOptions,
    healthPath?: string,
  ) {
    if (!Number.isFinite(authTimeoutMs) || authTimeoutMs <= 0) {
      throw new Error('HTTP authTimeoutMs must be a positive finite number')
    }
    if (healthPath !== undefined) {
      validateHealthPath(healthPath)
    }
    this.server = server
    this.authTimeoutMs = authTimeoutMs
    this.healthPath = healthPath
    this.securityHeaders = resolveSecurityHeaders(
      securityHeaders,
      process.env.NODE_ENV === 'production',
    )
    this.app = new Hono()

    const originAllowed = createOriginChecker(origins, allowOriginless)

    this.setupMiddleware(
      origins,
      originAllowed,
      limit,
      maxRequestBodySize,
      requestBodySizeLimits,
    )
    this.fastRouteState = {
      baseRouteCount: this.app.routes.length,
      originAllowed,
      origins,
      rpcBodyPolicy: getRequestBodyPolicy(
        RPC_PATH,
        maxRequestBodySize,
        requestBodySizeLimits,
      ),
    }

    const honoListener = getRequestListener((request, env) =>
      this.handleFetch(request, env as HttpBindings),
    )
    this.http = createServer((request, response) => {
      if (isRpcPath(request.url) && hasDuplicateRawOrigin(request.rawHeaders)) {
        this.applyNodeSecurityHeaders(response)
        response.statusCode = 403
        response.end('Forbidden')
        return
      }

      if (this.canUseFastRpcPath(request)) {
        void this.handleFastNodeRpc(request, response)
        return
      }

      if (!this.server.requestListener) {
        void honoListener(request, response)
        return
      }

      this.dispatchObservedRequest(request, response, honoListener)
    })
  }

  /**
   * Tees a request without allowing an optional observer to control Hono's
   * backpressure. Header-only observers receive metadata and completion without
   * buffering the body; body observers receive the same chunks synchronously.
   */
  private dispatchObservedRequest(
    request: IncomingMessage,
    response: ServerResponse,
    honoListener: ReturnType<typeof getRequestListener>,
  ): void {
    const honoRequest = this.createRequestMirror(request)
    const observerRequest = this.createRequestMirror(request)
    // A disconnect can precede the first authenticated body read. Keep the
    // mirror's errored state available to readers without an unhandled event
    // when no reader exists yet; Hono forwards response closure to its signal.
    honoRequest.once('error', () => undefined)
    void honoListener(honoRequest, response)
    const requestListener = this.server.requestListener
    if (!requestListener) return

    requestListener(observerRequest, response)

    request.on('data', (chunk: Buffer) => {
      if (!honoRequest.write(chunk)) request.pause()
      if (
        observerRequest.listenerCount('data') > 0 &&
        !observerRequest.destroyed
      ) {
        // Emit observational chunks synchronously without writing them into the
        // mirror's internal buffer. Pausing an observer therefore cannot retain
        // or backpressure the authoritative Hono body stream.
        observerRequest.emit('data', chunk)
      }
    })
    honoRequest.on('drain', () => request.resume())
    request.once('end', () => {
      honoRequest.end()
      observerRequest.end()
    })
    request.once('error', (error) => {
      honoRequest.destroy(error)
      // Metadata-only observers need not subscribe to errors. Preserve an
      // explicit observer's error notification without crashing other requests.
      observerRequest.destroy(
        observerRequest.listenerCount('error') ? error : undefined,
      )
    })
  }

  /** Creates an IncomingMessage-compatible stream with immutable request metadata. */
  private createRequestMirror(
    request: IncomingMessage,
  ): PassThrough & IncomingMessage {
    const mirror = new PassThrough() as PassThrough & IncomingMessage
    Object.assign(mirror, {
      headers: request.headers,
      httpVersion: request.httpVersion,
      method: request.method,
      rawHeaders: request.rawHeaders,
      socket: request.socket,
      trailers: request.trailers,
      url: request.url,
    })
    return mirror
  }

  // ---------------------------------------------------------------------------
  // Middleware setup
  // ---------------------------------------------------------------------------

  private setupMiddleware(
    origins: string[] | undefined,
    originAllowed: (origin: string | undefined) => boolean,
    limit: RateLimit,
    maxRequestBodySize: number,
    requestBodySizeLimits: readonly RequestBodySizeLimit[],
  ): void {
    validateRequestBodyLimits(maxRequestBodySize, requestBodySizeLimits)

    if (origins === undefined && process.env.NODE_ENV === 'production') {
      console.warn(
        '[TypeFerry] HTTP transport started without an origins allowlist in production',
      )
    }

    if (
      this.securityHeaders.headers.length > 0 ||
      this.securityHeaders.removePoweredBy
    ) {
      this.app.use('*', createSecurityHeadersMiddleware(this.securityHeaders))
    }

    // Application routes such as static assets and health checks are outside
    // RPC origin admission. Browser navigation does not supply an Origin.
    this.app.use('/__h', async (context, next) => {
      if (hasMultipleOriginHeaders(context.req.raw.headers)) {
        return context.text('Forbidden', 403)
      }
      if (!originAllowed(context.req.header('origin'))) {
        return context.text('Forbidden', 403)
      }
      await next()
    })

    if (origins !== undefined) {
      this.app.use(
        '*',
        cors({
          origin: (origin: string) =>
            origins.includes(origin) ? origin : null,
          credentials: true,
        }),
      )
    }

    // Oversized RPC attempts consume quota after origin admission.
    if (limit) {
      const opts =
        limit === true
          ? { windowMs: 60_000, max: 120 }
          : { windowMs: limit.interval, max: limit.max }
      this.httpRateLimiter = rateLimiter(opts)
      this.app.use('/__h', this.httpRateLimiter)
    }

    this.app.use('*', (c, next) => {
      const policy = getRequestBodyPolicy(
        c.req.path,
        maxRequestBodySize,
        requestBodySizeLimits,
      )
      if (policy.streaming) return streamingBodyLimit(policy.maxSize)(c, next)
      return bodyLimit({
        maxSize: policy.maxSize,
        onError: (context) => context.text('Request Entity Too Large', 413),
      })(c, next)
    })

    if (this.healthPath !== undefined) {
      this.app.get(this.healthPath, (c) => {
        if (!this.server.ready || !this.server.acceptConnections) {
          c.header(
            'Retry-After',
            String(SERVER_NOT_READY_RESPONSE.retryAfterSeconds),
          )
          return c.text(
            SERVER_NOT_READY_RESPONSE.body,
            SERVER_NOT_READY_RESPONSE.status,
          )
        }
        return c.text('OK', 200)
      })
    }

    this.app.post('/__h', (c) => this.handleRpc(c))
  }

  // ---------------------------------------------------------------------------
  // Fetch handler
  // ---------------------------------------------------------------------------

  private handleFetch(
    req: Request,
    env: HttpBindings,
  ): Promise<Response> | Response {
    if (!this.server.acceptConnections) {
      const headers = new Headers({
        'Retry-After': String(SERVER_NOT_READY_RESPONSE.retryAfterSeconds),
      })

      for (const [name, value] of this.securityHeaders.headers) {
        if (!headers.has(name)) {
          headers.set(name, value)
        }
      }

      return new Response(SERVER_NOT_READY_RESPONSE.body, {
        status: SERVER_NOT_READY_RESPONSE.status,
        headers,
      })
    }

    return this.app.fetch(req, env)
  }

  /** Starts the listener after all protocol transports have attached. */
  listen(onListening: () => void): void {
    if (this.listeningStarted) return
    this.listeningStarted = true
    this.http?.listen(this.server.port, this.server.host, () => {
      const address = this.http?.address() as AddressInfo | null | undefined
      if (address) this.server.port = address.port
      onListening()
    })
  }

  // ---------------------------------------------------------------------------
  // TypeFerry RPC handler
  // ---------------------------------------------------------------------------

  private hasCustomRpcMiddleware(): boolean {
    const { routes } = this.app
    if (routes.length === this.fastRouteState.baseRouteCount) {
      return false
    }

    for (let i = this.fastRouteState.baseRouteCount; i < routes.length; i++) {
      const route = routes[i]
      if (!route) continue
      if (route.method !== 'ALL' && route.method !== 'POST') continue
      if (
        route.path === '*' ||
        route.path === '/*' ||
        route.path === RPC_PATH ||
        route.path.startsWith(`${RPC_PATH}/`) ||
        route.path.includes(':') ||
        route.path.includes('*') ||
        route.path.includes('{')
      ) {
        return true
      }
    }

    return false
  }

  private canUseFastRpcPath(request: IncomingMessage): boolean {
    return (
      request.method === 'POST' &&
      isExactRpcPath(request.url) &&
      !this.server.requestListener &&
      !this.fastRouteState.rpcBodyPolicy.streaming &&
      !this.hasCustomRpcMiddleware()
    )
  }

  private applyNodeSecurityHeaders(response: ServerResponse): void {
    for (const [name, value] of this.securityHeaders.headers) {
      if (!response.hasHeader(name)) {
        response.setHeader(name, value)
      }
    }
    if (
      this.securityHeaders.removePoweredBy &&
      response.hasHeader('X-Powered-By')
    ) {
      response.removeHeader('X-Powered-By')
    }
  }

  private async handleFastNodeRpc(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    try {
      if (!this.server.acceptConnections) {
        response.setHeader(
          'Retry-After',
          String(SERVER_NOT_READY_RESPONSE.retryAfterSeconds),
        )
        this.applyNodeSecurityHeaders(response)
        response.statusCode = SERVER_NOT_READY_RESPONSE.status
        response.end(SERVER_NOT_READY_RESPONSE.body)
        return
      }

      const rawOrigin = request.headers.origin
      const origin = Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin
      if (!this.fastRouteState.originAllowed(origin)) {
        this.applyNodeSecurityHeaders(response)
        response.statusCode = 403
        response.end('Forbidden')
        return
      }

      const allowedOrigins = this.fastRouteState.origins
      if (allowedOrigins !== undefined) {
        response.setHeader('Vary', 'Origin')
        response.setHeader('Access-Control-Allow-Credentials', 'true')
        if (origin !== undefined && allowedOrigins.includes(origin)) {
          response.setHeader('Access-Control-Allow-Origin', origin)
        }
      }

      if (this.httpRateLimiter) {
        const rateResult = this.httpRateLimiter.check(
          request.socket?.remoteAddress,
        )
        response.setHeader('RateLimit-Limit', String(rateResult.limit))
        response.setHeader(
          'RateLimit-Remaining',
          String(rateResult.remaining),
        )
        response.setHeader(
          'RateLimit-Reset',
          String(rateResult.resetSeconds),
        )
        if (!rateResult.allowed) {
          this.applyNodeSecurityHeaders(response)
          response.statusCode = 429
          response.end('Too Many Requests')
          return
        }
      }

      const body = await readBoundedNodeBody(
        request,
        this.fastRouteState.rpcBodyPolicy.maxSize,
      )
      if (body === null) {
        this.applyNodeSecurityHeaders(response)
        response.setHeader('Connection', 'close')
        response.statusCode = 413
        response.once('finish', () => {
          if (!request.destroyed) request.destroy()
        })
        response.end('Request Entity Too Large')
        return
      }

      const req = this.buildNodeTypeFerryRequest(request)
      const res = this.buildNodeTypeFerryResponse(response)
      const rawClientIdHeader = request.headers[CLIENT_ID_HEADER_KEY]
      const rawClientId = Array.isArray(rawClientIdHeader)
        ? rawClientIdHeader[0]
        : rawClientIdHeader

      const encoded = await this.dispatchRpcCore(req, res, rawClientId, body)
      if (response.writableEnded || response.destroyed) return

      this.applyNodeSecurityHeaders(response)
      response.statusCode = 200
      response.setHeader('Content-Type', FAST_TEXT_CONTENT_TYPE)
      response.end(encoded)
    } catch {
      if (!response.writableEnded && !response.destroyed) {
        if (!response.headersSent) {
          this.applyNodeSecurityHeaders(response)
          response.statusCode = 500
          response.end('Internal Server Error')
        } else {
          response.end()
        }
      }
    }
  }

  private async handleRpc(c: Context): Promise<Response> {
    const body = await c.req.text()
    const encoded = await this.dispatchRpcCore(
      this.buildTypeFerryRequest(c),
      this.buildTypeFerryResponse(c),
      c.req.header(CLIENT_ID_HEADER_KEY),
      body,
    )
    return c.text(encoded)
  }

  private async dispatchRpcCore(
    req: TypeFerryRequest,
    res: TypeFerryResponse,
    rawClientId: string | undefined,
    body: string,
  ): Promise<string> {
    const transport = this.parseTransport(body)
    if (!transport.payload) {
      return Presentation.encode({
        type: PayloadType.ERROR,
        message: Errors.INVALID_REQUEST,
      })
    }

    const { payload } = transport
    const method = this.server.getMethod(payload.method as string)
    if (!method) {
      if (payload.void === true) return ''

      return this.encodeRpcError(Errors.METHOD_NOT_FOUND, {
        method: payload.method,
      })
    }

    const clientNode = await this.buildClientNodeFromParts(
      req,
      res,
      rawClientId,
      transport.context,
    )

    try {
      if (method.isProtected && !clientNode.authenticated) {
        if (payload.void === true) return ''

        return this.encodeRpcError(Errors.METHOD_FORBIDDEN, {
          method: payload.method,
        })
      }

      try {
        const result = await method.exec(payload.params, clientNode)
        return this.encodeRpcSuccess(result, payload)
      } catch (error) {
        return this.handleRpcErrorCore(error, payload, clientNode, method)
      }
    } finally {
      this.server.removeClientFromUserIndex(clientNode)
    }
  }

  // ---------------------------------------------------------------------------
  // Auth middleware (exposed for route files)
  // ---------------------------------------------------------------------------

  /** Hono middleware that requires authentication. Returns 403 on failure. */
  authMiddleware: MiddlewareHandler = async (c, next) => {
    const clientNode = this.buildClientNodeFromContext(c)
    try {
      const ctx = await this.getServerContext(clientNode)

      if (ctx === false) {
        return c.text('403 Forbidden', 403)
      }

      c.set('context', ctx)
      await next()
    } finally {
      this.server.removeClientFromUserIndex(clientNode)
    }
  }

  /** Hono middleware that loads context without requiring auth. */
  contextMiddleware: MiddlewareHandler = async (c, next) => {
    const clientNode = this.buildClientNodeFromContext(c)
    try {
      c.set('context', await this.getServerContext(clientNode))
      await next()
    } finally {
      this.server.removeClientFromUserIndex(clientNode)
    }
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  private buildTypeFerryRequest(c: Context): TypeFerryRequest {
    const ip = getConnInfo(c).remote.address

    return {
      headers: Object.fromEntries(c.req.raw.headers.entries()),
      ...(ip === undefined ? {} : { ip }),
      path: c.req.path,
      get: (name: string) => c.req.header(name),
    }
  }

  private buildTypeFerryResponse(c: Context): TypeFerryResponse {
    return {
      setHeader: (name: string, value: string) => {
        c.header(name, value, {
          append: name.toLowerCase() === 'set-cookie',
        })
      },
    }
  }

  private buildNodeTypeFerryRequest(request: IncomingMessage): TypeFerryRequest {
    const ip = request.socket?.remoteAddress

    return {
      headers: request.headers,
      ...(ip === undefined ? {} : { ip }),
      path: RPC_PATH,
      get: (name: string) => {
        const raw = request.headers[name.toLowerCase()]
        return Array.isArray(raw) ? raw.join(', ') : raw
      },
    }
  }

  private buildNodeTypeFerryResponse(
    response: ServerResponse,
  ): TypeFerryResponse {
    return {
      setHeader: (name: string, value: string) => {
        if (name.toLowerCase() === 'set-cookie') {
          response.appendHeader(name, value)
        } else {
          response.setHeader(name, value)
        }
      },
    }
  }

  private buildClientNodeFromContext(c: Context): ClientNode {
    const req = this.buildTypeFerryRequest(c)
    const res = this.buildTypeFerryResponse(c)
    const node = new ClientNode(this.server, null, req, res)
    node.setTrackingProperties(req)
    return node
  }

  private async buildClientNodeFromParts(
    req: TypeFerryRequest,
    res: TypeFerryResponse,
    rawClientId: string | undefined,
    context: unknown,
  ): Promise<ClientNode> {
    const node = new ClientNode(this.server, null, req, res)
    node.setTrackingProperties(req)
    node.uuid =
      rawClientId && CLIENT_ID_HEADER_PATTERN.test(rawClientId)
        ? rawClientId
        : ''
    const filteredContext = filterAllowedContext(
      context,
      this.server.allowedContextKeys,
    )
    let serverContext: ClientNodeContext | false = false
    try {
      serverContext = await this.getServerContext(node, filteredContext)
    } catch {
      serverContext = false
    }
    node.authenticated = serverContext !== false
    node.setContext(serverContext === false ? null : serverContext)
    return node
  }

  private async getServerContext(
    clientNode: ClientNode,
    context: Record<string, unknown> = {},
  ): Promise<ClientNodeContext | false> {
    const token = clientNode.req?.headers?.[TOKEN_HEADER_KEY] as
      string | undefined

    if (typeof token === 'string' && token.length && token !== 'undefined') {
      context.token = token.replace(/^Bearer /, '')
    }

    if (this.server.auth instanceof Function) {
      const authFn = this.server.auth
      let authTimer: ReturnType<typeof setTimeout> | undefined
      const authPromise = Promise.resolve().then(() =>
        authFn.call(clientNode, context),
      )
      // Avoid unhandled rejection if a slow callback rejects after timeout.
      authPromise.catch(() => undefined)
      const timeoutPromise = new Promise<never>((_, reject) => {
        authTimer = setTimeout(
          () => reject(new Error('Auth timeout')),
          this.authTimeoutMs,
        )
      })
      try {
        const result = await Promise.race([authPromise, timeoutPromise])
        return result || false
      } catch {
        return false
      } finally {
        if (authTimer !== undefined) clearTimeout(authTimer)
      }
    }

    return false
  }

  private parseTransport(body: string): {
    payload?: Record<string, unknown>
    context: unknown
  } {
    if (!body) return { context: null }
    try {
      const decoded: unknown = EJSON.parse(body)
      if (!decoded || typeof decoded !== 'object') return { context: null }

      const transport = decoded as Record<string, unknown>
      const payload = transport.payload

      return {
        ...(payload && typeof payload === 'object'
          ? { payload: payload as Record<string, unknown> }
          : {}),
        context: transport.context,
      }
    } catch {
      return { context: null }
    }
  }

  private encodeRpcError(
    message: string,
    extra?: Record<string, unknown>,
  ): string {
    const payload: Record<string, unknown> = {
      type: PayloadType.ERROR,
      message,
      ...extra,
    }
    return Presentation.encode(payload)
  }

  private encodeRpcSuccess(
    result: unknown,
    payload: Record<string, unknown>,
  ): string {
    return Presentation.encode({
      type: PayloadType.RESULT,
      uuid: payload.uuid,
      method: payload.method,
      result,
    })
  }

  private handleRpcErrorCore(
    error: unknown,
    payload: Record<string, unknown>,
    clientNode: ClientNode,
    method: Method<any, any>,
  ): string {
    if (error instanceof PublicError) {
      if (payload.void) return ''

      return this.encodeRpcError(
        error.message,
        payload.uuid ? { uuid: payload.uuid } : undefined,
      )
    }

    if (method.isSensitive) {
      console.error(
        `[TypeFerry] Sensitive method "${String(payload.method)}" failed`,
      )
    } else {
      console.error(error)
    }

    this.server.emit(ServerEvents.METHOD_ERROR, {
      error: redactMethodTelemetry(method, error),
      method: payload.method,
      params: redactMethodTelemetry(method, payload.params),
      userId: clientNode.userId,
      userEmail: clientNode.context?.user?.email,
      remoteAddress: clientNode.remoteAddress,
      userAgent: clientNode.userAgent,
    })

    if (payload.void) return ''

    if (error instanceof SchemaValidationError) {
      const p: Record<string, unknown> = {
        type: PayloadType.ERROR,
        message: error.message,
        errors: error.errors,
      }
      if (payload.uuid) p.uuid = payload.uuid
      return Presentation.encode(p)
    }

    return this.encodeRpcError(
      Errors.INTERNAL_ERROR,
      payload.uuid ? { uuid: payload.uuid } : undefined,
    )
  }

  /** Registers a static root and optional single-page application fallback. */
  static(path: string, catchAll: boolean): void {
    this.app.use('*', serveStatic({ root: path }))
    if (catchAll) {
      this.app.get('*', serveStatic({ path: `${path}/index.html` }))
    }
  }

  async close(): Promise<void> {
    this.httpRateLimiter?.close()
    this.httpRateLimiter = undefined

    const http = this.http
    this.http = undefined
    if (!http) {
      this.server.emit(HttpTransportEvents.HTTP_SERVER_CLOSED)
      return
    }

    http.closeAllConnections()
    await new Promise<void>((resolve, reject) => {
      http.close((error) => {
        if (
          error &&
          (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING'
        ) {
          reject(error)
          return
        }
        http.unref()
        resolve()
      })
    })
    this.server.emit(HttpTransportEvents.HTTP_SERVER_CLOSED)
  }
}

function validateHealthPath(healthPath: string): void {
  if (
    !healthPath.startsWith('/') ||
    healthPath === '/' ||
    healthPath.endsWith('/') ||
    healthPath.includes('\0') ||
    /[?#%\s]/u.test(healthPath)
  ) {
    throw new Error(
      'Health check path must be a non-root path without query, fragment, encoding or trailing slash',
    )
  }
}

/**
 * Rejects invalid limits before the listener starts accepting requests.
 */
function validateRequestBodyLimits(
  globalLimit: number,
  limits: readonly RequestBodySizeLimit[],
): void {
  for (const limit of [globalLimit, ...limits.map((rule) => rule.maxSize)]) {
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new Error('Request body limits must be positive safe integers')
    }
  }
  for (const { pathPrefix, bodyMode } of limits) {
    if (
      bodyMode !== undefined &&
      bodyMode !== 'buffered' &&
      bodyMode !== 'streaming'
    ) {
      throw new Error('Request body mode must be buffered or streaming')
    }
    if (
      !pathPrefix.startsWith('/') ||
      pathPrefix === '/' ||
      pathPrefix.endsWith('/') ||
      pathPrefix.includes('\0') ||
      /[?#%\\\s]/u.test(pathPrefix)
    ) {
      throw new Error(
        'Request body limit prefixes must be non-root paths without query, fragment, encoding or trailing slash',
      )
    }
  }
}

/**
 * Decode once because Hono route parameters decode encoded input. Otherwise
 * percent-encoded equivalents could bypass a more restrictive prefix ceiling.
 */
function getRequestBodyPolicy(
  path: string,
  globalLimit: number,
  limits: readonly RequestBodySizeLimit[],
): { maxSize: number; streaming: boolean } {
  let decodedPath: string
  try {
    decodedPath = decodeURIComponent(path)
  } catch {
    // Malformed encodings should not receive a more permissive buffering limit.
    return {
      maxSize: Math.min(globalLimit, ...limits.map((rule) => rule.maxSize)),
      streaming: false,
    }
  }
  const matching = limits.filter(
    (rule) =>
      decodedPath === rule.pathPrefix ||
      decodedPath.startsWith(`${rule.pathPrefix}/`),
  )
  return {
    maxSize: Math.min(globalLimit, ...matching.map((rule) => rule.maxSize)),
    streaming:
      matching.length > 0 &&
      matching.every((rule) => rule.bodyMode === 'streaming'),
  }
}

const FORBIDDEN_CONTEXT_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function filterAllowedContext(
  context: unknown,
  allowedKeys: readonly string[],
): Record<string, unknown> {
  if (
    !context ||
    typeof context !== 'object' ||
    Array.isArray(context) ||
    allowedKeys.length === 0
  ) {
    return {}
  }

  const source = context as Record<string, unknown>
  const filtered: Record<string, unknown> = {}
  for (const key of allowedKeys) {
    if (!FORBIDDEN_CONTEXT_KEYS.has(key) && Object.hasOwn(source, key)) {
      filtered[key] = source[key]
    }
  }
  return filtered
}

function isExactRpcPath(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false
  if (rawUrl === RPC_PATH) return true
  const queryIndex = rawUrl.indexOf('?')
  return queryIndex !== -1 && rawUrl.slice(0, queryIndex) === RPC_PATH
}

function readBoundedNodeBody(
  request: IncomingMessage,
  maxSize: number,
): Promise<string | null> {
  const rawLength = request.headers['content-length']
  if (typeof rawLength === 'string') {
    const parsedLength = Number(rawLength)
    if (Number.isFinite(parsedLength) && parsedLength > maxSize) {
      request.pause()
      return Promise.resolve(null)
    }
  }

  return new Promise((resolve, reject) => {
    let firstChunk: Buffer | undefined
    let chunks: Buffer[] | undefined
    let totalBytes = 0
    let settled = false

    const cleanup = (): void => {
      request.off('data', onData)
      request.off('end', onEnd)
      request.off('error', onError)
      request.off('aborted', onAborted)
      request.off('close', onClose)
    }

    const onData = (chunk: Buffer): void => {
      totalBytes += chunk.length
      if (totalBytes > maxSize) {
        settled = true
        cleanup()
        request.pause()
        resolve(null)
        return
      }
      if (firstChunk === undefined) {
        firstChunk = chunk
      } else if (chunks === undefined) {
        chunks = [firstChunk, chunk]
      } else {
        chunks.push(chunk)
      }
    }

    const onEnd = (): void => {
      if (settled) return
      settled = true
      cleanup()
      if (firstChunk === undefined) {
        resolve('')
      } else if (chunks === undefined) {
        resolve(firstChunk.toString('utf8'))
      } else {
        resolve(Buffer.concat(chunks, totalBytes).toString('utf8'))
      }
    }

    const onError = (error: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }

    const onAborted = (): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(new Error('Request aborted'))
    }

    const onClose = (): void => {
      if (settled || request.readableEnded) return
      settled = true
      cleanup()
      reject(new Error('Request closed before completion'))
    }

    request.on('data', onData)
    request.once('end', onEnd)
    request.once('error', onError)
    request.once('aborted', onAborted)
    request.once('close', onClose)
  })
}

function isRpcPath(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false
  try {
    const { pathname } = new URL(rawUrl, 'http://localhost')
    const decoded = decodeURIComponent(pathname)
    return decoded === '/__h' || decoded.startsWith('/__h/')
  } catch {
    return true
  }
}

function hasDuplicateRawOrigin(rawHeaders: readonly string[]): boolean {
  let count = 0
  for (let i = 0; i < rawHeaders.length; i += 2) {
    if (rawHeaders[i]?.toLowerCase() === 'origin') {
      count += 1
      if (count > 1) return true
    }
  }
  return false
}

function hasMultipleOriginHeaders(headers: Headers): boolean {
  let count = 0
  headers.forEach((_value, name) => {
    if (name.toLowerCase() === 'origin') count += 1
  })
  return count > 1
}
