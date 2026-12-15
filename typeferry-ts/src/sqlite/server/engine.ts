import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'

import {
  SocketState,
  type ClientNode,
  type Event,
  type Method,
  type Server,
} from '../../server'
import { EJSON } from '../../ejson'
import { NO_CHANNEL, Presentation, ServerEvents } from '../../utils'
import {
  SQLITE_LIVE_EVENT,
  SQLITE_LIVE_MAX_BUFFERED_BYTES,
  SQLITE_LIVE_MAX_SNAPSHOT_ROWS,
  SQLITE_LIVE_MAX_SUBSCRIPTIONS_PER_CONNECTION,
  SQLITE_LIVE_ORDERED_WINDOW_CAPABILITY,
  SQLITE_LIVE_RESYNC_METHOD,
  SQLITE_LIVE_SLOW_CONSUMER_GRACE_MS,
  SQLITE_LIVE_SUBSCRIBE_METHOD,
  SQLITE_LIVE_UNSUBSCRIBE_METHOD,
  type SqliteLiveDelta,
  type SqliteLiveResyncRequest,
  type SqliteLiveSnapshot,
  type SqliteLiveSubscribeRequest,
  type SqliteLiveUnsubscribeRequest,
} from '../types'
import { SqliteLiveObserver } from './observer'
import { SqliteTableChangeSource } from './source'
import type {
  SqliteLiveOptions,
  SqliteLiveRuntimePublication,
} from './types'

const SLOW_CONSUMER_CLOSE_CODE = 1013
const SLOW_CONSUMER_CLOSE_REASON = 'SQLite live resync required'
const PRESSURE_RETRY_INTERVAL_MS = 100

const subscriptionIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-zA-Z0-9-]+$/u)

const subscribeSchema = z.object({
  subscriptionId: subscriptionIdSchema,
  publication: z.string().min(1).max(128),
  args: z.unknown(),
  capabilities: z.array(z.string().max(64)).max(16).optional(),
})

const resyncSchema = z.object({
  subscriptionId: subscriptionIdSchema,
  staleGeneration: z.string().min(1).max(64),
})

const unsubscribeSchema = z.object({
  subscriptionId: subscriptionIdSchema,
})

interface SqliteLiveSubscription {
  readonly id: string
  readonly node: ClientNode
  readonly publication: SqliteLiveRuntimePublication
  readonly args: unknown
  readonly scopeKey?: string
  readonly authEpoch?: number
  readonly authorization: AbortController
  readonly supportsOrderedWindows: boolean
  observer: SqliteLiveObserver
  generation: string
  stale: boolean
  pressureTimer: ReturnType<typeof setTimeout> | null
}

/**
 * Dependencies required to construct `SqliteLiveEngine`.
 */
export interface SqliteLiveEngineDependencies {
  /**
   * TypeFerry server receiving reserved live RPC and event registrations.
   */
  readonly server: Server
  /**
   * Native `DatabaseSync` handle queried by observers and watched via `TEMP` triggers.
   */
  readonly db: DatabaseSync
  /**
   * Publications and capacity bounds.
   */
  readonly options: SqliteLiveOptions
}

/**
 * Owns SQLite live publications, transactional `TEMP` change tracking, and
 * connection-bound observer lifecycles.
 */
export class SqliteLiveEngine {
  private readonly publications = new Map<string, SqliteLiveRuntimePublication>()
  private readonly subscriptions = new Map<
    ClientNode,
    Map<string, SqliteLiveSubscription>
  >()
  private readonly pendingAuthorizations = new Map<
    ClientNode,
    Set<AbortController>
  >()
  private readonly resyncSnapshots = new WeakMap<
    ClientNode,
    Map<string, SqliteLiveSnapshot>
  >()
  private readonly nodeMutations = new WeakMap<ClientNode, Promise<void>>()
  private readonly activeMutations = new Set<Promise<unknown>>()
  private readonly ownedMethods = new Map<string, Method<z.ZodType, unknown>>()

  private readonly source: SqliteTableChangeSource
  private ownedEvent: Event | null = null
  private closed = false

  private readonly maxSubscriptionsPerConnection: number
  private readonly maxSnapshotRows: number
  private readonly maxBufferedBytes: number
  private readonly slowConsumerGraceMs: number

  /**
   * Validates options, initializes `SqliteTableChangeSource`, and registers
   * reserved server methods and event.
   */
  constructor(private readonly dependencies: SqliteLiveEngineDependencies) {
    this.maxSubscriptionsPerConnection =
      dependencies.options.maxSubscriptionsPerConnection ??
      SQLITE_LIVE_MAX_SUBSCRIPTIONS_PER_CONNECTION
    this.maxSnapshotRows =
      dependencies.options.maxSnapshotRows ?? SQLITE_LIVE_MAX_SNAPSHOT_ROWS
    this.maxBufferedBytes =
      dependencies.options.maxBufferedBytes ?? SQLITE_LIVE_MAX_BUFFERED_BYTES
    this.slowConsumerGraceMs =
      dependencies.options.slowConsumerGraceMs ??
      SQLITE_LIVE_SLOW_CONSUMER_GRACE_MS

    assertPositiveSafeInteger(
      'maxSubscriptionsPerConnection',
      this.maxSubscriptionsPerConnection,
    )
    assertPositiveSafeInteger('maxSnapshotRows', this.maxSnapshotRows)
    assertNonNegativeSafeInteger('maxBufferedBytes', this.maxBufferedBytes)
    assertNonNegativeSafeInteger('slowConsumerGraceMs', this.slowConsumerGraceMs)

    const watchedTables = new Set<string>()

    for (const publication of dependencies.options.publications) {
      if (this.publications.has(publication.name)) {
        throw new Error(
          `SQLite live publication "${publication.name}" is already registered.`,
        )
      }

      this.publications.set(publication.name, publication)
      for (const table of publication.tables) {
        watchedTables.add(table)
      }
    }

    this.preflightServerSurface()
    this.source = new SqliteTableChangeSource(dependencies.db, watchedTables)

    try {
      this.registerServerSurface()
    } catch (error) {
      this.source.close()
      throw error
    }
  }

  /**
   * Flushes committed dirty tables without re-querying `sqlite_master` triggers.
   */
  flushCommitted(): void {
    if (this.closed) {
      return
    }

    this.source.flush()
  }

  /**
   * Reconciles `TEMP` triggers and flushes committed dirty tables immediately.
   */
  flush(): void {
    if (this.closed) {
      return
    }

    this.source.reconcileTriggers()
    this.source.flush()
  }

  /**
   * Drains in-flight authorizations, stops observers, closes the change source,
   * and unregisters owned server methods and event.
   */
  async close(): Promise<void> {
    if (this.closed) {
      return
    }

    this.closed = true

    this.dependencies.server.off(
      ServerEvents.DISCONNECTION,
      this.handleDisconnection,
    )
    this.dependencies.server.off(ServerEvents.LOGOUT, this.handleLogout)

    for (const pending of this.pendingAuthorizations.values()) {
      for (const authorization of pending) {
        authorization.abort()
      }
    }

    await Promise.allSettled([...this.activeMutations])

    for (const nodeSubscriptions of this.subscriptions.values()) {
      for (const subscription of nodeSubscriptions.values()) {
        this.stopSubscription(subscription)
      }
    }
    this.subscriptions.clear()

    this.source.close()

    for (const [name, method] of this.ownedMethods) {
      if (this.dependencies.server.methods.get(name) === method) {
        this.dependencies.server.methods.delete(name)
      }
    }
    this.ownedMethods.clear()

    if (
      this.ownedEvent &&
      this.dependencies.server.events.get(SQLITE_LIVE_EVENT) === this.ownedEvent
    ) {
      this.dependencies.server.events.delete(SQLITE_LIVE_EVENT)
    }
    this.ownedEvent = null
  }

  private preflightServerSurface(): void {
    const server = this.dependencies.server
    const reservedMethods = [
      SQLITE_LIVE_SUBSCRIBE_METHOD,
      SQLITE_LIVE_RESYNC_METHOD,
      SQLITE_LIVE_UNSUBSCRIBE_METHOD,
    ]

    for (const name of reservedMethods) {
      if (server.methods.has(name)) {
        throw new Error(`TypeFerry method "${name}" is already registered.`)
      }
    }

    if (server.events.has(SQLITE_LIVE_EVENT)) {
      throw new Error(
        `TypeFerry event "${SQLITE_LIVE_EVENT}" is already registered.`,
      )
    }
  }

  private registerServerSurface(): void {
    const server = this.dependencies.server
    const subscribe = (
      node: ClientNode,
      request: SqliteLiveSubscribeRequest,
    ): Promise<SqliteLiveSnapshot> =>
      this.serialize(node, () => this.subscribe(node, request))

    const resync = (
      node: ClientNode,
      request: SqliteLiveResyncRequest,
    ): Promise<SqliteLiveSnapshot> =>
      this.serialize(node, () => this.resync(node, request))

    const unsubscribe = (
      node: ClientNode,
      request: SqliteLiveUnsubscribeRequest,
    ): Promise<boolean> =>
      this.serialize(node, () => Promise.resolve(this.unsubscribe(node, request)))

    server.addMethod(
      SQLITE_LIVE_SUBSCRIBE_METHOD,
      async function (request: SqliteLiveSubscribeRequest) {
        return subscribe(this, request)
      },
      { protected: false, schema: subscribeSchema, sensitive: true },
    )
    server.addMethod(
      SQLITE_LIVE_RESYNC_METHOD,
      async function (request: SqliteLiveResyncRequest) {
        return resync(this, request)
      },
      { protected: false, schema: resyncSchema, sensitive: true },
    )
    server.addMethod(
      SQLITE_LIVE_UNSUBSCRIBE_METHOD,
      async function (request: SqliteLiveUnsubscribeRequest) {
        return unsubscribe(this, request)
      },
      { protected: false, schema: unsubscribeSchema, sensitive: true },
    )

    for (const name of [
      SQLITE_LIVE_SUBSCRIBE_METHOD,
      SQLITE_LIVE_RESYNC_METHOD,
      SQLITE_LIVE_UNSUBSCRIBE_METHOD,
    ]) {
      const method = server.methods.get(name)
      if (method) {
        this.ownedMethods.set(name, method)
      }
    }

    server.addEvent(SQLITE_LIVE_EVENT, {
      shouldSubscribe: async () => false,
    })
    this.ownedEvent = server.events.get(SQLITE_LIVE_EVENT) ?? null

    server.on(ServerEvents.DISCONNECTION, this.handleDisconnection)
    server.on(ServerEvents.LOGOUT, this.handleLogout)
  }

  private async subscribe(
    node: ClientNode,
    request: SqliteLiveSubscribeRequest,
  ): Promise<SqliteLiveSnapshot> {
    this.assertWebSocket(node)
    if (this.closed) {
      throw new Error('SQLite live engine is closed.')
    }

    const publication = this.publications.get(request.publication)
    if (!publication) {
      throw new Error('SQLite live publication not found.')
    }

    if (publication.protected && !node.authenticated) {
      throw new Error('SQLite live publication forbidden.')
    }

    const supportsOrderedWindows =
      request.capabilities?.includes(SQLITE_LIVE_ORDERED_WINDOW_CAPABILITY) ??
      false

    if (publication.ordered && !supportsOrderedWindows) {
      throw new Error(
        'SQLite ordered live publications require client capability negotiation.',
      )
    }

    let nodeSubscriptions = this.subscriptions.get(node)
    if (!nodeSubscriptions) {
      nodeSubscriptions = new Map()
      this.subscriptions.set(node, nodeSubscriptions)
    }

    const existing = nodeSubscriptions.get(request.subscriptionId)
    if (existing) {
      this.stopSubscription(existing)
      nodeSubscriptions.delete(request.subscriptionId)
    }

    if (nodeSubscriptions.size >= this.maxSubscriptionsPerConnection) {
      throw new Error('SQLite live subscription capacity exceeded.')
    }

    const authorization = new AbortController()
    this.trackPending(node, authorization)
    let subscription: SqliteLiveSubscription | null = null

    try {
      const args = publication.parseArgs(request.args)
      const scope = await publication.authorize(
        { client: node, signal: authorization.signal },
        args,
      )
      this.assertActive(node, authorization)

      subscription = this.createSubscription({
        id: request.subscriptionId,
        node,
        publication,
        args,
        scope,
        authorization,
        supportsOrderedWindows,
      })

      const snapshot = subscription.observer.start()
      this.assertActive(node, authorization)
      nodeSubscriptions.set(subscription.id, subscription)

      return snapshot
    } catch (error) {
      authorization.abort()
      subscription?.observer.stop()
      if (nodeSubscriptions.size === 0) {
        this.subscriptions.delete(node)
      }
      throw error
    } finally {
      this.untrackPending(node, authorization)
    }
  }

  private async resync(
    node: ClientNode,
    request: SqliteLiveResyncRequest,
  ): Promise<SqliteLiveSnapshot> {
    this.assertWebSocket(node)
    if (this.closed) {
      throw new Error('SQLite live engine is closed.')
    }

    const nodeSubscriptions = this.subscriptions.get(node)
    const previous = nodeSubscriptions?.get(request.subscriptionId)
    if (!previous) {
      throw new Error('SQLite live subscription not found.')
    }

    if (previous.publication.protected && !node.authenticated) {
      throw new Error('SQLite live publication forbidden.')
    }

    const resyncKey = `${request.subscriptionId}:${request.staleGeneration}`
    const cached = this.resyncSnapshots.get(node)?.get(resyncKey)

    if (!cached && previous.generation !== request.staleGeneration && !previous.stale) {
      throw new Error('SQLite live subscription generation is current.')
    }

    const startAuthEpoch = previous.authEpoch ?? node.authEpoch
    let scope: unknown
    try {
      scope = await previous.publication.authorize(
        { client: node, signal: previous.authorization.signal },
        previous.args,
      )
      this.assertActive(node, previous.authorization, startAuthEpoch)
    } catch (error) {
      this.stopSubscription(previous)
      nodeSubscriptions?.delete(previous.id)
      if (nodeSubscriptions?.size === 0) {
        this.subscriptions.delete(node)
      }
      this.resyncSnapshots.delete(node)
      throw error
    }

    const nextScopeKey = EJSON.stringify(scope)
    if (
      cached &&
      (previous.scopeKey === undefined || previous.scopeKey === nextScopeKey)
    ) {
      return cached
    }

    previous.observer.stop()
    if (previous.pressureTimer) {
      clearTimeout(previous.pressureTimer)
      previous.pressureTimer = null
    }

    const replacement = this.createSubscription({
      id: previous.id,
      node,
      publication: previous.publication,
      args: previous.args,
      scope,
      authorization: previous.authorization,
      supportsOrderedWindows: previous.supportsOrderedWindows,
    })

    try {
      const snapshot = replacement.observer.start()
      this.assertActive(node, replacement.authorization, startAuthEpoch)
      nodeSubscriptions?.set(previous.id, replacement)

      let snapshots = this.resyncSnapshots.get(node)
      if (!snapshots) {
        snapshots = new Map()
        this.resyncSnapshots.set(node, snapshots)
      }
      snapshots.clear()
      snapshots.set(resyncKey, snapshot)

      return snapshot
    } catch (error) {
      replacement.observer.stop()
      nodeSubscriptions?.delete(previous.id)
      if (nodeSubscriptions?.size === 0) {
        this.subscriptions.delete(node)
      }
      throw error
    }
  }

  private unsubscribe(
    node: ClientNode,
    request: SqliteLiveUnsubscribeRequest,
  ): boolean {
    this.assertWebSocket(node)

    const nodeSubscriptions = this.subscriptions.get(node)
    const subscription = nodeSubscriptions?.get(request.subscriptionId)
    if (!subscription) {
      return false
    }

    nodeSubscriptions?.delete(request.subscriptionId)
    this.stopSubscription(subscription)

    if (nodeSubscriptions?.size === 0) {
      this.subscriptions.delete(node)
    }

    return true
  }

  private createSubscription(input: {
    readonly id: string
    readonly node: ClientNode
    readonly publication: SqliteLiveRuntimePublication
    readonly args: unknown
    readonly scope: unknown
    readonly authorization: AbortController
    readonly supportsOrderedWindows: boolean
  }): SqliteLiveSubscription {
    const generation = Presentation.uuid()

    const subscription: SqliteLiveSubscription = {
      id: input.id,
      node: input.node,
      publication: input.publication,
      args: input.args,
      scopeKey: EJSON.stringify(input.scope),
      authEpoch: input.node.authEpoch,
      authorization: input.authorization,
      supportsOrderedWindows: input.supportsOrderedWindows,
      observer: null as unknown as SqliteLiveObserver,
      generation,
      stale: false,
      pressureTimer: null,
    }

    subscription.observer = new SqliteLiveObserver({
      subscriptionId: input.id,
      generation,
      db: this.dependencies.db,
      publication: input.publication,
      scope: input.scope,
      args: input.args,
      source: this.source,
      maxSnapshotRows: this.maxSnapshotRows,
      onDelta: delta => this.deliver(subscription, delta),
      onStale: () => this.markStale(subscription),
    })

    return subscription
  }

  private deliver(
    subscription: SqliteLiveSubscription,
    delta: SqliteLiveDelta,
  ): void {
    if (subscription.stale || this.closed || subscription.node.isClosed) {
      return
    }

    if (
      (subscription.authEpoch !== undefined &&
        subscription.node.authEpoch !== subscription.authEpoch) ||
      (subscription.publication.protected && !subscription.node.authenticated)
    ) {
      this.stopSubscription(subscription)
      const nodeSubscriptions = this.subscriptions.get(subscription.node)
      nodeSubscriptions?.delete(subscription.id)
      if (nodeSubscriptions?.size === 0) {
        this.subscriptions.delete(subscription.node)
      }
      this.resyncSnapshots.delete(subscription.node)
      return
    }

    if (subscription.node.bufferedBytes > this.maxBufferedBytes) {
      this.markStale(subscription)
      return
    }

    const sendState = subscription.node.sendTypeFerryEvent(
      SQLITE_LIVE_EVENT,
      NO_CHANNEL,
      delta,
    )

    if (!sendState.accepted || sendState.bufferedBytes > this.maxBufferedBytes) {
      this.markStale(subscription)
    }
  }

  private markStale(subscription: SqliteLiveSubscription): void {
    if (subscription.stale || this.closed) {
      return
    }

    subscription.stale = true
    subscription.observer.stop()

    const startedAt = Date.now()

    const attemptControl = (): void => {
      if (this.closed || !subscription.stale) {
        return
      }

      if (subscription.node.bufferedBytes <= this.maxBufferedBytes) {
        const sendState = subscription.node.sendTypeFerryEvent(
          SQLITE_LIVE_EVENT,
          NO_CHANNEL,
          {
            type: 'resync-required',
            subscriptionId: subscription.id,
            staleGeneration: subscription.generation,
          },
        )

        if (
          sendState.accepted &&
          sendState.bufferedBytes <= this.maxBufferedBytes
        ) {
          subscription.pressureTimer = null
          return
        }
      }

      const elapsedMs = Date.now() - startedAt
      if (elapsedMs >= this.slowConsumerGraceMs) {
        subscription.node.socket?.close(
          SLOW_CONSUMER_CLOSE_CODE,
          SLOW_CONSUMER_CLOSE_REASON,
        )
        subscription.pressureTimer = null
        return
      }

      const retryDelayMs = Math.min(
        PRESSURE_RETRY_INTERVAL_MS,
        Math.max(1, this.slowConsumerGraceMs - elapsedMs),
      )

      subscription.pressureTimer = setTimeout(attemptControl, retryDelayMs)
    }

    attemptControl()
  }

  private stopSubscription(subscription: SqliteLiveSubscription): void {
    subscription.authorization.abort()
    if (subscription.pressureTimer) {
      clearTimeout(subscription.pressureTimer)
    }
    subscription.pressureTimer = null
    subscription.observer.stop()
  }

  private assertWebSocket(node: ClientNode): void {
    if (!node.socket || node.socket.readyState !== SocketState.OPEN) {
      throw new Error('SQLite live methods require an active WebSocket.')
    }

    if (!node.supportsBufferedBytes) {
      throw new Error(
        'SQLite live methods require WebSocket pressure reporting.',
      )
    }
  }

  private assertActive(
    node: ClientNode,
    authorization: AbortController,
    expectedAuthEpoch?: number,
  ): void {
    this.assertWebSocket(node)
    if (
      this.closed ||
      node.isClosed ||
      authorization.signal.aborted ||
      (expectedAuthEpoch !== undefined && node.authEpoch !== expectedAuthEpoch)
    ) {
      throw new Error('SQLite live subscription was cancelled.')
    }
  }

  private trackPending(
    node: ClientNode,
    authorization: AbortController,
  ): void {
    let pending = this.pendingAuthorizations.get(node)
    if (!pending) {
      pending = new Set()
      this.pendingAuthorizations.set(node, pending)
    }

    pending.add(authorization)
  }

  private untrackPending(
    node: ClientNode,
    authorization: AbortController,
  ): void {
    const pending = this.pendingAuthorizations.get(node)
    pending?.delete(authorization)
    if (pending?.size === 0) {
      this.pendingAuthorizations.delete(node)
    }
  }

  private serialize<TResult>(
    node: ClientNode,
    operation: () => Promise<TResult>,
  ): Promise<TResult> {
    const previous = this.nodeMutations.get(node) ?? Promise.resolve()
    const current = previous.catch(() => undefined).then(operation)

    this.nodeMutations.set(
      node,
      current.then(
        () => undefined,
        () => undefined,
      ),
    )
    this.activeMutations.add(current)

    void current
      .finally(() => {
        this.activeMutations.delete(current)
      })
      .catch(() => undefined)

    return current
  }

  private readonly handleDisconnection = (node: ClientNode): void => {
    this.abortPending(node)
    this.stopNode(node)
  }

  private readonly handleLogout = (node: ClientNode): void => {
    this.abortPending(node)
    this.stopNode(node)
  }

  private abortPending(node: ClientNode): void {
    for (const authorization of this.pendingAuthorizations.get(node) ?? []) {
      authorization.abort()
    }
  }

  private stopNode(node: ClientNode): void {
    const nodeSubscriptions = this.subscriptions.get(node)
    if (!nodeSubscriptions) {
      return
    }

    this.subscriptions.delete(node)
    this.resyncSnapshots.delete(node)

    for (const subscription of nodeSubscriptions.values()) {
      this.stopSubscription(subscription)
    }
  }
}

function assertPositiveSafeInteger(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`SQLite live option "${name}" must be a positive integer.`)
  }
}

function assertNonNegativeSafeInteger(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(
      `SQLite live option "${name}" must be a non-negative integer.`,
    )
  }
}
