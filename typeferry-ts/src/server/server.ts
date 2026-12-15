import * as assert from 'assert'
import type { RequestListener } from 'node:http'

import type { Hono } from 'hono'
import type { z } from 'zod'

import { EJSON } from '../ejson'
import type { MethodParams as MethodParameters, ServerMethods } from '../utils'
import {
  Errors,
  TypeFerryEvents,
  Methods,
  NO_CHANNEL,
  Presentation,
  PublicError,
  ServerEvents,
  waitForAll,
} from '../utils'
import {
  buildClusterNodePresence,
  resolveClusterPresenceOptions,
  type ClusterClientPresence,
  type ClusterNodePresence,
  type ClusterPresenceOptions,
  type ResolvedClusterPresenceOptions,
} from './cluster-presence'
import { ClientNode } from './client-node'
import type { ClientNodeContext } from './client-node'
import { createMethodProxy } from './create-method-proxy'
import { DefaultMethods } from './default-methods'
import type { Event } from './event'
import type { ServerHttpMiddleware } from './http-middleware'
import type { MethodFunction, MethodOptions } from './method'
import { Method } from './method'
import { ServerChannel } from './server-channel'
import type { TypeFerrySocket } from './types'
import { WorkDrainRegistry, type TrackedWork } from './work-drain-registry'
import {
  NodeHonoTransport,
  RedisTransport,
  WebSocketTransport,
} from './transports'
import type { RedisTransportOptions } from './transports/redis-transport'
import type { SecurityHeadersOptions } from './transports/security-headers'
import type { WebSocketTransportOptions } from './transports/websocket-transport'

declare global {
  var TypeFerry: Server | undefined
}

export type ChannelChecker = (
  node: ClientNode,
  channel: string,
) => Promise<boolean>

export type AuthFunction = (
  this: ClientNode,
  context: ClientNodeContext,
) =>
  | ClientNodeContext
  | false
  | null
  | undefined
  | Promise<ClientNodeContext | false | null | undefined>

/**
 * Configuration for server authentication.
 */
export type AuthSetup<TParameters = unknown, TResult = unknown> = {
  /** Authentication function called to validate tokens */
  auth: AuthFunction
  /** Login method handler */
  logIn: MethodFunction<TParameters, TResult>
}

export interface RateLimitConfig {
  readonly max: number
  readonly interval: number
  readonly shouldBypass?: (node: ClientNode) => boolean
}

export type RateLimit = boolean | RateLimitConfig

export interface SlowMethodEvent {
  readonly method: string
  readonly time: number
  readonly params: unknown
  readonly result: unknown
}

export interface InvokeMethodOptions<
  TContext extends ClientNodeContext = ClientNodeContext,
> {
  readonly context?: TContext
  readonly authenticated?: boolean
  /**
   * When `true`, passes the handler result through `EJSON.parse(EJSON.stringify(result))`
   * to enforce wire-serialization parity. Defaults to `false`.
   */
  readonly serialize?: boolean
  /**
   * When `false`, skips `@Protected()` / `protected: true` authorization enforcement
   * for in-process calls. Defaults to `true`.
   */
  readonly enforceProtected?: boolean
}

export interface ShutdownHook {
  readonly name: string
  readonly handler: () => void | Promise<void>
}

export interface ShutdownOptions {
  readonly timeoutMs?: number
  readonly drainTimeoutMs?: number
  readonly onDrainTimeout?: (remaining: readonly TrackedWork[]) => void
}

export interface SignalHandlerOptions extends ShutdownOptions {
  readonly signals?: readonly NodeJS.Signals[]
  readonly exitProcess?: boolean
}

/** Default request-body ceiling retained across the runtime migration. */
export const DEFAULT_MAX_REQUEST_BODY_SIZE_BYTES = 128 * 1024 * 1024

/**
 * A segment-scoped HTTP body ceiling selected before any body buffering.
 * Matching rules only lower the global ceiling; overlapping rules use the minimum.
 */
export interface RequestBodySizeLimit {
  readonly pathPrefix: string
  readonly maxSize: number
  /**
   * Buffered (the default) rejects chunked overflow before application handlers.
   * Streaming passes bounded chunks to handlers, allowing early authentication;
   * handlers must consume and validate EOF before committing upload side effects.
   * Every matching rule must opt in; any buffered rule retains buffering.
   */
  readonly bodyMode?: 'buffered' | 'streaming'
}

export type ServerOptions = {
  host?: string
  port?: number
  auth?: AuthFunction
  origins?: string[]
  /**
   * Admits HTTP RPC calls without Origin when an allowlist is configured.
   * WebSocket admission has its own `ws.allowOriginless` option.
   */
  allowOriginless?: boolean
  debug?: boolean
  ws?: WebSocketTransportOptions & Record<string, unknown>
  redis?: RedisTransportOptions | boolean
  /**
   * Controls Redis-backed cluster node and client presence tracking.
   * Defaults to enabled whenever `redis` is configured.
   */
  clusterPresence?: boolean | ClusterPresenceOptions
  /** Timeout applied to HTTP auth callbacks before failing closed (ms). */
  authTimeoutMs?: number
  /**
   * Observes Node request metadata and synchronous `data` events without owning
   * transport backpressure. Pausing or reading the observer does not pause Hono.
   */
  requestListener?: RequestListener
  globalInstance?: boolean
  allowedContextKeys?: string[]
  rateLimit?: RateLimit
  /** Maximum request body accepted by the HTTP listener. */
  maxRequestBodySize?: number
  /**
   * Additional route ceilings evaluated by the first HTTP middleware, including
   * requests without Content-Length. Prefixes match complete path segments.
   */
  requestBodySizeLimits?: readonly RequestBodySizeLimit[]
  /**
   * HTTP security response headers policy. Baseline headers default to enabled;
   * `Strict-Transport-Security` and `Content-Security-Policy` default to enabled
   * when `NODE_ENV === 'production'`. Set `false` to disable completely.
   */
  securityHeaders?: boolean | SecurityHeadersOptions | undefined
  shouldAllowChannelSubscribe?: ChannelChecker
  /**
   * Controls whether constructing the server immediately binds its listening
   * socket (`true`, default) or defers binding until `await server.start()`
   * (`false`).
   */
  listen?: boolean
  /**
   * Registers an optional built-in HTTP GET readiness route returning 200 when
   * `server.ready && server.acceptConnections`, and 503 with `Retry-After`
   * otherwise.
   */
  healthPath?: string
  /**
   * Minimum execution duration (in ms) before `ServerEvents.METHOD_EXECUTION`
   * triggers slow-method diagnostics logging or `onSlowMethod`.
   */
  slowMethodThresholdMs?: number
  /** Custom slow-method diagnostic handler invoked when `slowMethodThresholdMs` is exceeded. */
  onSlowMethod?: (event: SlowMethodEvent) => void
}

export type ProxyMethodCreation = {
  [key: string]: ProxyMethodCreation
} & any

export class Server<
  Methods extends ServerMethods = ServerMethods,
> extends ServerChannel {
  uuid: string
  httpTransport: NodeHonoTransport
  webSocketTransport: WebSocketTransport
  redisTransport: RedisTransport | null
  host = 'localhost'
  port: number
  requestListener: RequestListener | undefined
  allowedContextKeys: string[]
  isAuthEnabled = false
  auth: AuthFunction | undefined
  debug = false
  rateLimit: RateLimit
  maxRequestBodySize: number

  methods: Map<string, Method<z.ZodType, unknown>> = new Map()
  allClients: Map<string, ClientNode> = new Map()
  private clientsBySocket = new WeakMap<TypeFerrySocket, ClientNode>()
  /** Reverse index: userId → connected client nodes for efficient user-level operations */
  private clientsByUserId: Map<string, Set<ClientNode>> = new Map()
  channels: Map<string, ServerChannel> = new Map()
  events: Map<string, Event> = new Map()

  m: ProxyMethodCreation

  acceptConnections = true

  ready = false

  shouldAllowChannelSubscribe: ChannelChecker = async () => true

  static ERROR_EVENT = 'error'

  public handlers: Methods = {} as Methods

  readonly workDrain: WorkDrainRegistry

  private closePromise?: Promise<boolean>
  private startPromise?: Promise<void>
  private shutdownPromise?: Promise<void>
  private listening = false
  private redisConnected = false
  private readonly clusterPresenceConfig: ResolvedClusterPresenceOptions
  private readonly shutdownHooks: ShutdownHook[] = []
  private cleanupSignalHandlers?: (() => void) | undefined

  private initializeGlobalInstance(globalInstance: boolean) {
    if (globalInstance) {
      if (global.TypeFerry) {
        throw new Error('There can only be one instance of TypeFerry.')
      }
      global.TypeFerry = this
    }
  }

  private setupHttpListening(): void {
    this.httpTransport.http?.on('error', (error) => {
      this.emit(Server.ERROR_EVENT, error)
    })

    this.httpTransport.listen(() => {
      setTimeout(() => this.emit(ServerEvents.HTTP_LISTENING), 0)
    })
  }

  constructor({
    host = 'localhost',
    port = 80,
    debug = false,
    origins,
    allowOriginless = false,
    ws,
    redis,
    clusterPresence,
    requestListener,
    globalInstance = true,
    allowedContextKeys = [],
    rateLimit = false,
    maxRequestBodySize = DEFAULT_MAX_REQUEST_BODY_SIZE_BYTES,
    requestBodySizeLimits = [],
    authTimeoutMs,
    securityHeaders,
    listen = true,
    healthPath,
    slowMethodThresholdMs,
    onSlowMethod,
  }: ServerOptions = {}) {
    super(NO_CHANNEL)

    this.m = createMethodProxy(this)
    this.setServer(this)
    this.workDrain = new WorkDrainRegistry()
    this.createDefaultMethods()

    this.initializeGlobalInstance(globalInstance)

    assert.ok(host, 'Invalid Host')
    assert.ok(port !== undefined && port !== null, 'Invalid Port')

    this.host = host
    this.port = Number(port)
    this.requestListener = requestListener
    this.debug = debug
    this.uuid = Presentation.uuid()
    this.rateLimit = rateLimit
    this.maxRequestBodySize = maxRequestBodySize
    this.allowedContextKeys = allowedContextKeys
    this.clusterPresenceConfig = resolveClusterPresenceOptions(
      clusterPresence ??
        (typeof redis === 'object' && redis !== null
          ? redis.clusterPresence
          : undefined),
    )

    if (slowMethodThresholdMs !== undefined) {
      if (!Number.isFinite(slowMethodThresholdMs) || slowMethodThresholdMs < 0) {
        throw new Error(
          'slowMethodThresholdMs must be a non-negative finite number',
        )
      }
      this.on(ServerEvents.METHOD_EXECUTION, (event: SlowMethodEvent) => {
        if (event.time < slowMethodThresholdMs) return
        if (onSlowMethod) {
          onSlowMethod(event)
          return
        }
        console.warn(
          `[TypeFerry] Slow method "${event.method}" took ${event.time.toFixed(2)}ms`,
          {
            method: event.method,
            time: event.time,
            params: event.params,
          },
        )
      })
    }

    if (redis) {
      this.once(ServerEvents.REDIS_CONNECT, () => {
        this.redisConnected = true
      })
    }

    this.httpTransport = new NodeHonoTransport(
      this,
      origins,
      this.rateLimit,
      this.maxRequestBodySize,
      requestBodySizeLimits,
      allowOriginless,
      authTimeoutMs,
      securityHeaders,
      healthPath,
    )
    this.webSocketTransport = new WebSocketTransport(this, origins, ws)
    if (redis) {
      const redisOptions: RedisTransportOptions | boolean =
        typeof redis === 'object' && redis !== null
          ? {
              ...redis,
              ...(clusterPresence !== undefined ? { clusterPresence } : {}),
            }
          : clusterPresence !== undefined
            ? { clusterPresence }
            : true
      this.redisTransport = new RedisTransport(this, redisOptions)
    } else {
      this.redisTransport = null
    }

    this.addEvent(TypeFerryEvents.METHOD_REFRESH)
    this.channels.set(NO_CHANNEL, this)

    if (listen) {
      this.listening = true
      this.setupHttpListening()
      this.startReadinessWatcher()
    } else {
      this.acceptConnections = false
    }
  }

  private startReadinessWatcher(): void {
    const readinessEvents: string[] = [ServerEvents.HTTP_LISTENING]
    if (this.redisTransport && !this.redisConnected) {
      readinessEvents.push(ServerEvents.REDIS_CONNECT)
    }

    waitForAll(this, readinessEvents)
      .then(() => {
        this.ready = true
        this.emit(ServerEvents.READY, true)
      })
      .catch((error: Error) => {
        console.error('[TypeFerry] Server readiness timeout:', error.message)
      })
  }

  /**
   * Starts listening (when constructed with `listen: false`), waits for
   * transport readiness, and opens connection acceptance.
   */
  start(): Promise<void> {
    this.startPromise ??= this.startInternal()
    return this.startPromise
  }

  private async startInternal(): Promise<void> {
    if (!this.listening) {
      this.listening = true
      this.setupHttpListening()
      this.startReadinessWatcher()
    }
    await this.isReady()
    this.acceptConnections = true
  }

  /**
   * Resolves when startup transports have emitted their readiness signals.
   *
   * Already-ready servers must not retain `READY` listeners because callers
   * commonly use this as a low-cost guard before request handling.
   */
  isReady(): Promise<boolean> {
    return new Promise((resolve) => {
      if (this.ready) {
        resolve(true)
        return
      }

      this.once(ServerEvents.READY, resolve)
    })
  }

  /**
   * Returns the authoritative Hono application for route registration.
   */
  get app(): Hono {
    return this.httpTransport.app
  }

  /**
   * Typed Hono middleware bound to this server's authentication and context
   * resolution pipeline.
   */
  get httpMiddleware(): ServerHttpMiddleware {
    return {
      auth: this.httpTransport.authMiddleware,
      context: this.httpTransport.contextMiddleware,
    }
  }

  setAuth<TParameters, TResult>({
    auth,
    logIn,
  }: AuthSetup<TParameters, TResult>) {
    this.isAuthEnabled = true
    this.auth = auth
    this.addMethod(Methods.RPC_LOGIN, logIn, { sensitive: true })
  }

  setChannelAuthorization(checker: ChannelChecker) {
    this.shouldAllowChannelSubscribe = checker
  }

  /**
   * Registers a named cleanup hook invoked sequentially during {@link shutdown}.
   * Returns a disposer that removes the hook if it is no longer needed.
   */
  registerShutdownHook(
    name: string,
    handler: () => void | Promise<void>,
  ): () => void {
    const hook: ShutdownHook = { name, handler }
    this.shutdownHooks.push(hook)

    return () => {
      const index = this.shutdownHooks.indexOf(hook)
      if (index !== -1) {
        this.shutdownHooks.splice(index, 1)
      }
    }
  }

  /**
   * Gracefully shuts down the server:
   * 1. Rejects new incoming requests (`acceptConnections = false`).
   * 2. Drains active `workDrain` operations up to `drainTimeoutMs ?? timeoutMs`,
   *    calling `onDrainTimeout` and `workDrain.abortAll()` if work remains.
   * 3. Executes registered shutdown hooks sequentially, isolating hook errors.
   * 4. Closes underlying transports via {@link close}.
   */
  shutdown(options: ShutdownOptions = {}): Promise<void> {
    this.shutdownPromise ??= this.runShutdown(options)
    return this.shutdownPromise
  }

  private async runShutdown(options: ShutdownOptions): Promise<void> {
    this.acceptConnections = false

    const drainTimeoutMs =
      options.drainTimeoutMs ?? options.timeoutMs ?? 30_000
    if (this.workDrain.getActiveCount() > 0) {
      const completed = await this.workDrain.waitForCompletion(drainTimeoutMs)
      if (!completed) {
        options.onDrainTimeout?.(this.workDrain.listActive())
        this.workDrain.abortAll()
      }
    }

    for (const hook of [...this.shutdownHooks]) {
      try {
        await hook.handler()
      } catch (error) {
        console.error(
          `[TypeFerry] Shutdown hook "${hook.name}" failed:`,
          error,
        )
      }
    }

    await this.close()
  }

  /**
   * Installs process signal handlers that execute {@link shutdown} cleanly and
   * returns an uninstall function that removes the listeners.
   */
  installSignalHandlers(options: SignalHandlerOptions = {}): () => void {
    const signals: readonly NodeJS.Signals[] = options.signals ?? [
      'SIGUSR2',
      'SIGINT',
      'SIGQUIT',
      'SIGTERM',
    ]
    const exitProcess = options.exitProcess ?? true

    const listener = () => {
      cleanup()
      void this.shutdown(options).then(
        () => {
          if (exitProcess) process.exit(0)
        },
        (error: unknown) => {
          console.error('[TypeFerry] Graceful shutdown failed:', error)
          if (exitProcess) process.exit(1)
        },
      )
    }

    const cleanup = () => {
      for (const signal of signals) {
        process.off(signal, listener)
      }
      if (this.cleanupSignalHandlers === cleanup) {
        this.cleanupSignalHandlers = undefined
      }
    }

    this.cleanupSignalHandlers?.()
    this.cleanupSignalHandlers = cleanup

    for (const signal of signals) {
      process.once(signal, listener)
    }

    return cleanup
  }

  close(): Promise<boolean> {
    this.closePromise ??= this.closeTransports()
    return this.closePromise
  }

  private async closeTransports(): Promise<boolean> {
    this.cleanupSignalHandlers?.()
    this.allClients.forEach((node) => node.close())
    this.allClients.clear()
    this.clientsByUserId.clear()
    this.methods.clear()
    this.channels.clear()

    await this.redisTransport?.close()
    await this.webSocketTransport?.close()
    await this.httpTransport?.close()

    Reflect.deleteProperty(global, 'TypeFerry')

    this.emit(ServerEvents.CLOSED)

    return true
  }

  static(path: string, catchAll: boolean) {
    return this.httpTransport.static(path, catchAll)
  }

  debugger(...args: any[]) {
    if (this.debug) console.debug(...args)
  }

  async call<T = Record<string, unknown>>(
    method: string,
    parameters?: MethodParameters<T>,
  ): Promise<unknown> {
    this.debugger(`[server] Calling ${method}`, parameters)

    const methodInstance = this.methods.get(method)

    if (!methodInstance) {
      throw new Error(`Method not found: ${method}`)
    }

    const node = new ClientNode(this)

    node.isServer = true

    return await methodInstance.exec(parameters, node)
  }

  /**
   * Executes a registered RPC method in-process using a constructed server-side
   * `ClientNode` with optional context, authentication state, and EJSON
   * serialization round-tripping.
   */
  async invoke<
    TResult = unknown,
    TParams = unknown,
    TContext extends ClientNodeContext = ClientNodeContext,
  >(
    method: string,
    params?: TParams,
    options: InvokeMethodOptions<TContext> = {},
  ): Promise<TResult> {
    this.debugger(`[server] Invoking ${method}`, params)

    const methodInstance = this.methods.get(method)
    if (!methodInstance) {
      throw new Error(`Method not found: ${method}`)
    }

    const node = new ClientNode<TContext>(this)
    node.isServer = true

    const authenticated =
      options.authenticated ?? Boolean(options.context?.user)
    node.authenticated = authenticated
    if (authenticated && options.context) {
      node.setContext(options.context)
    }

    try {
      if (
        options.enforceProtected !== false &&
        methodInstance.isProtected &&
        !node.authenticated
      ) {
        throw new PublicError(Errors.METHOD_FORBIDDEN)
      }

      const result = await methodInstance.exec(params, node as ClientNode)
      if (options.serialize && result !== undefined) {
        return EJSON.parse(EJSON.stringify(result)) as TResult
      }
      return result as TResult
    } finally {
      this.removeClientFromUserIndex(node as ClientNode)
    }
  }

  createDefaultMethods() {
    Object.entries(DefaultMethods).forEach(([key, value]) =>
      this.methods.set(key, value(this, key)),
    )
  }

  getMethod(method: string) {
    return this.methods.get(method)
  }

  addClient(node: ClientNode) {
    this.allClients.set(node.uuid, node)

    if (node.socket) this.clientsBySocket.set(node.socket, node)
  }

  /**
   * Resolves the live client owning a transport socket without scanning peers.
   */
  getClientBySocket(socket: TypeFerrySocket): ClientNode | undefined {
    return this.clientsBySocket.get(socket)
  }

  deleteClient(node: ClientNode) {
    if (this.allClients.get(node.uuid) === node) {
      this.allClients.delete(node.uuid)
    }
    this.removeClientFromUserIndex(node)

    if (node.socket) {
      this.clientsBySocket.delete(node.socket)
      this.webSocketTransport?.rooms?.leaveAll(node.socket)
    }
  }

  /** Registers a client node in the userId reverse index */
  indexClientByUserId(node: ClientNode): void {
    if (!node.userId) return

    const userId = String(node.userId)
    let nodes = this.clientsByUserId.get(userId)

    if (!nodes) {
      nodes = new Set()
      this.clientsByUserId.set(userId, nodes)
    }

    nodes.add(node)
  }

  /** Removes a client node from the userId reverse index */
  removeClientFromUserIndex(node: ClientNode): void {
    if (!node.userId) return

    const userId = String(node.userId)
    const nodes = this.clientsByUserId.get(userId)

    if (!nodes) return

    nodes.delete(node)

    if (nodes.size === 0) {
      this.clientsByUserId.delete(userId)
    }
  }

  /** Returns all connected client nodes for a given userId */
  getClientsByUserId(userId: string): ReadonlySet<ClientNode> {
    return this.clientsByUserId.get(userId) ?? new Set<ClientNode>()
  }

  /**
   * Disconnects all WebSocket clients for a userId.
   * Used during session revocation to enforce immediate logout.
   * @returns Number of clients disconnected
   */
  disconnectUser(userId: string, exceptNodeUuid?: string): number {
    const nodes = this.clientsByUserId.get(userId)
    if (!nodes) return 0

    /** Snapshot to avoid mutating the Set during iteration (close → deleteClient) */
    const snapshot = [...nodes]
    let count = 0

    for (const node of snapshot) {
      if (node.uuid === exceptNodeUuid) continue
      node.close()
      count++
    }

    this.emit(ServerEvents.USER_DISCONNECTED, { userId, count })
    return count
  }

  /**
   * Disconnects all live client connections matching `predicate`, optionally
   * forwarding a WebSocket close code and reason.
   */
  disconnectClients(
    predicate: (node: ClientNode) => boolean,
    code?: number,
    reason?: string,
  ): number {
    const snapshot = [...this.allClients.values()]
    let count = 0

    for (const node of snapshot) {
      if (!predicate(node)) continue
      node.close(code, reason)
      count++
    }

    return count
  }

  addMethod<T = any, R = any, Schema extends z.ZodType = z.ZodType>(
    method: string,
    fn: MethodFunction<T, R>,
    opts: MethodOptions<Schema> = {},
  ) {
    this.methods.set(method, new Method(this, method, fn, opts))
  }

  channel(name: string | object = NO_CHANNEL): ServerChannel {
    if (
      name != null &&
      typeof name === 'object' &&
      name.constructor.name === 'ObjectId' &&
      typeof name.toString === 'function'
    ) {
      name = name.toString()
    }

    if (!name || typeof name !== 'string') return this
    if (name === NO_CHANNEL) return this

    const channelName = name as string

    const existingChannel = this.channels.get(channelName)
    if (existingChannel) return existingChannel

    const channel = new ServerChannel(channelName)
    channel.setServer(this)
    this.channels.set(channelName, channel)
    return channel
  }

  /**
   * Resolves a channel for inbound propagation without inserting unknown names
   * into `this.channels`, preventing unbounded map allocation.
   */
  resolveTransientChannel(name: string): ServerChannel {
    if (!name || name === NO_CHANNEL) return this
    const existing = this.channels.get(name)
    if (existing) return existing
    const channel = new ServerChannel(name)
    channel.setServer(this)
    return channel
  }

  /**
   * Lists per-server presence snapshots across the active Redis cluster, or
   * falls back to the local server snapshot when Redis is not configured.
   */
  async listClusterNodes(): Promise<ClusterNodePresence[]> {
    if (
      this.redisTransport &&
      this.redisTransport.isClusterPresenceEnabled &&
      typeof this.redisTransport.listClusterNodes === 'function'
    ) {
      return await this.redisTransport.listClusterNodes()
    }

    return [
      buildClusterNodePresence(this, {
        ...(this.clusterPresenceConfig.selectClientMetadata
          ? {
              selectClientMetadata:
                this.clusterPresenceConfig.selectClientMetadata,
            }
          : {}),
      }),
    ]
  }

  /**
   * Lists connected client presence records across the active Redis cluster,
   * or falls back to local clients when Redis is not configured.
   */
  async listClusterClients(): Promise<ClusterClientPresence[]> {
    const nodes = await this.listClusterNodes()
    return nodes.flatMap((node) => node.clients)
  }
}

export type InferServerMethods<T extends Server<any>> = T['handlers']

export function createServer(options?: ServerOptions) {
  return new Server(options)
}
