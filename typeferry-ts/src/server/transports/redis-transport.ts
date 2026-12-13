import { createHmac, timingSafeEqual } from 'node:crypto'

import {
  NO_CHANNEL,
  Presentation,
  RedisListeners,
  ServerEvents,
} from '../../utils'
import {
  buildClusterNodePresence,
  getClusterPresenceNodeKey,
  getClusterPresenceNodePattern,
  parseClusterNodePresence,
  resolveClusterPresenceOptions,
  type ClusterClientPresence,
  type ClusterNodePresence,
  type ClusterPresenceOptions,
  type ResolvedClusterPresenceOptions,
} from '../cluster-presence'
import type { ClientNode } from '../client-node'
import type { Server } from '../server'
import {
  createResp2RedisClient,
  normalizeRedisUrl,
  type Resp2ClientOptions,
  type Resp2PubSubListener,
  type Resp2RedisClient,
  Resp2ServerError,
  type Resp2SocketOptions,
} from './resp2-client'

export {
  createResp2RedisClient,
  normalizeRedisUrl,
  Resp2ServerError,
  type Resp2ClientOptions,
  type Resp2PubSubListener,
  type Resp2RedisClient,
  type Resp2SocketOptions,
}

export type RedisMessage = {
  event: string
  channel: string
  message: string
  excludeUuid?: string
  sig?: string
}

export type RedisTransportOptions = Resp2ClientOptions & {
  /** Optional shared secret used to sign and verify cluster Redis envelopes. */
  signingSecret?: string
  /** Optional Redis-backed cluster presence configuration. */
  clusterPresence?: boolean | ClusterPresenceOptions
}

export const RedisKey = {
  CLIENTS: 'typeferry:clients',
}

const DEFAULT_REDIS_URL = 'redis://localhost:6379'

function normalizeClientOptions(options: Resp2ClientOptions): Resp2ClientOptions {
  if (typeof options.url !== 'string') {
    return { ...options }
  }

  return {
    ...options,
    url: normalizeRedisUrl(options.url),
  }
}

/**
 * Formats the canonical length-prefixed UTF-8 signing input shared across all
 * TypeFerry server runtimes (`PROTOCOL.md` section 2.3).
 */
export function formatRedisSigningInput(
  event: string,
  channel: string,
  message: string,
  excludeUuid?: string,
): string {
  const normalizedChannel = channel || NO_CHANNEL
  const normalizedExclude = excludeUuid ?? ''
  return [
    `${Buffer.byteLength(event, 'utf8')}:${event}`,
    `${Buffer.byteLength(normalizedChannel, 'utf8')}:${normalizedChannel}`,
    `${Buffer.byteLength(message, 'utf8')}:${message}`,
    `${Buffer.byteLength(normalizedExclude, 'utf8')}:${normalizedExclude}`,
  ].join('|')
}

/** Computes lowercase hex HMAC-SHA256 for a normalized Redis envelope. */
export function signRedisEnvelope(
  event: string,
  channel: string,
  message: string,
  excludeUuid: string | undefined,
  signingSecret: string,
): string {
  return createHmac('sha256', signingSecret)
    .update(formatRedisSigningInput(event, channel, message, excludeUuid), 'utf8')
    .digest('hex')
}

/** Encodes a Redis publish envelope, attaching `sig` when `signingSecret` is set. */
export function buildRedisEnvelope(
  event: string,
  channel: string,
  message: string,
  excludeUuid?: string,
  signingSecret?: string,
): string {
  const normalizedChannel = channel || NO_CHANNEL
  const envelope: RedisMessage = {
    event,
    channel: normalizedChannel,
    message,
    ...(excludeUuid === undefined ? {} : { excludeUuid }),
  }
  if (signingSecret) {
    envelope.sig = signRedisEnvelope(
      event,
      normalizedChannel,
      message,
      excludeUuid,
      signingSecret,
    )
  }
  return Presentation.encode<RedisMessage>(envelope)
}

/**
 * Strictly validates an inbound Redis pub/sub payload and, when `signingSecret`
 * is set, verifies its lowercase hex HMAC-SHA256 digest in constant time.
 */
export function parseRedisEnvelope(
  raw: string,
  signingSecret?: string,
): RedisMessage | null {
  let decoded: unknown
  try {
    decoded = Presentation.decode<unknown>(raw)
  } catch {
    return null
  }
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
    return null
  }
  const record = decoded as Record<string, unknown>
  const rawEvent = record.event
  const rawMessage = record.message
  const rawChannel = record.channel
  const rawExclude = record.excludeUuid

  if (
    typeof rawEvent !== 'string' ||
    rawEvent.length === 0 ||
    typeof rawMessage !== 'string' ||
    rawMessage.length === 0
  ) {
    return null
  }
  if (
    rawChannel !== undefined &&
    rawChannel !== null &&
    typeof rawChannel !== 'string'
  ) {
    return null
  }
  if (
    rawExclude !== undefined &&
    rawExclude !== null &&
    typeof rawExclude !== 'string'
  ) {
    return null
  }

  const channel =
    typeof rawChannel === 'string' && rawChannel.length > 0
      ? rawChannel
      : NO_CHANNEL
  const excludeUuid = typeof rawExclude === 'string' ? rawExclude : undefined

  if (signingSecret) {
    const rawSig = record.sig
    if (typeof rawSig !== 'string') {
      return null
    }
    const expectedSig = signRedisEnvelope(
      rawEvent,
      channel,
      rawMessage,
      excludeUuid,
      signingSecret,
    )
    const providedBuf = Buffer.from(rawSig, 'utf8')
    const expectedBuf = Buffer.from(expectedSig, 'utf8')
    if (
      providedBuf.length !== expectedBuf.length ||
      !timingSafeEqual(providedBuf, expectedBuf)
    ) {
      return null
    }
  }

  return {
    event: rawEvent,
    channel,
    message: rawMessage,
    ...(excludeUuid === undefined ? {} : { excludeUuid }),
  }
}

/**
 * This is mainly used to propagate events to other instances when running node in a cluster.
 */
export class RedisTransport {
  opts: Resp2ClientOptions
  pub: Resp2RedisClient | undefined
  sub: Resp2RedisClient | undefined
  private readonly signingSecret: string | undefined
  private readonly presenceConfig: ResolvedClusterPresenceOptions
  private closed = false
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined
  private presenceDirty = false
  private presenceMicrotaskPending = false
  private presenceFlushPromise: Promise<void> | undefined
  private readonly clientConnectedAt = new WeakMap<ClientNode, number>()
  private readonly disconnectedClients = new WeakSet<ClientNode>()
  private readonly onClientConnection: (node: ClientNode) => void
  private readonly onClientDisconnection: (node: ClientNode) => void
  private readonly onClientAuthChange: () => void
  private readonly onRedisReady: () => void

  server: Server

  static defaultRedisOpts: Resp2ClientOptions = {
    url: normalizeRedisUrl(process.env.REDIS_URL ?? DEFAULT_REDIS_URL),
  }

  constructor(server: Server, opts: RedisTransportOptions | boolean) {
    this.server = server
    if (typeof opts === 'object' && opts !== null) {
      const { signingSecret, clusterPresence, ...clientOpts } = opts
      this.signingSecret = signingSecret || undefined
      this.presenceConfig = resolveClusterPresenceOptions(clusterPresence)
      this.opts = normalizeClientOptions({
        ...RedisTransport.defaultRedisOpts,
        ...clientOpts,
      })
    } else {
      this.signingSecret = undefined
      this.presenceConfig = resolveClusterPresenceOptions(undefined)
      this.opts = normalizeClientOptions(RedisTransport.defaultRedisOpts)
    }

    this.onClientConnection = (node: ClientNode) => {
      if (!this.clientConnectedAt.has(node)) {
        this.clientConnectedAt.set(node, Date.now())
      }
      this.disconnectedClients.delete(node)
      this.schedulePresenceSync()
    }
    this.onClientDisconnection = (node: ClientNode) => {
      this.disconnectedClients.add(node)
      this.schedulePresenceSync()
    }
    this.onClientAuthChange = () => {
      this.schedulePresenceSync()
    }
    this.onRedisReady = () => {
      this.startPresenceHeartbeat()
      void this.flushPresence().catch(() => undefined)
    }

    if (this.presenceConfig.enabled) {
      for (const node of this.server.allClients.values()) {
        if (!this.clientConnectedAt.has(node)) {
          this.clientConnectedAt.set(node, Date.now())
        }
      }
      this.server.on(ServerEvents.CONNECTION, this.onClientConnection)
      this.server.on(ServerEvents.DISCONNECTION, this.onClientDisconnection)
      this.server.on(ServerEvents.AUTHENTICATION, this.onClientAuthChange)
      this.server.on(ServerEvents.LOGOUT, this.onClientAuthChange)
      this.server.on(ServerEvents.REDIS_CONNECT, this.onRedisReady)
    }

    this.connect().catch(console.error)
  }

  get isClusterPresenceEnabled(): boolean {
    return this.presenceConfig.enabled
  }

  private getLocalConnectedAt(node: ClientNode): number {
    let connectedAt = this.clientConnectedAt.get(node)
    if (connectedAt === undefined) {
      connectedAt = Date.now()
      this.clientConnectedAt.set(node, connectedAt)
    }
    return connectedAt
  }

  buildLocalPresenceSnapshot(): ClusterNodePresence {
    return buildClusterNodePresence(this.server, {
      ...(this.presenceConfig.selectClientMetadata
        ? { selectClientMetadata: this.presenceConfig.selectClientMetadata }
        : {}),
      getConnectedAt: node => this.getLocalConnectedAt(node),
      isExcluded: node => this.disconnectedClients.has(node),
    })
  }

  private startPresenceHeartbeat(): void {
    if (!this.presenceConfig.enabled || this.closed) return
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
    }

    this.heartbeatTimer = setInterval(() => {
      this.schedulePresenceSync()
    }, this.presenceConfig.heartbeatIntervalMs)
    this.heartbeatTimer.unref()
  }

  private schedulePresenceSync(): void {
    if (!this.presenceConfig.enabled || this.closed || !this.pub?.isOpen) {
      return
    }

    this.presenceDirty = true
    if (this.presenceFlushPromise || this.presenceMicrotaskPending) {
      return
    }

    this.presenceMicrotaskPending = true
    queueMicrotask(() => {
      this.presenceMicrotaskPending = false
      if (!this.closed) {
        void this.flushPresence().catch(() => undefined)
      }
    })
  }

  /**
   * Serializes local presence writes to Redis so rapid connect/auth/close
   * transitions converge cleanly without overlapping `SET` calls.
   */
  async flushPresence(): Promise<void> {
    if (!this.presenceConfig.enabled || this.closed || !this.pub?.isOpen) {
      return
    }

    this.presenceDirty = true
    if (this.presenceFlushPromise) {
      await this.presenceFlushPromise
      return
    }

    const flushLoop = async (): Promise<void> => {
      while (this.presenceDirty && !this.closed && this.pub?.isOpen) {
        this.presenceDirty = false
        const snapshot = this.buildLocalPresenceSnapshot()
        const key = getClusterPresenceNodeKey(
          this.presenceConfig.keyPrefix,
          this.server.uuid,
        )
        await this.pub.set(key, JSON.stringify(snapshot), {
          PX: this.presenceConfig.nodeTtlMs,
        })
      }
    }

    this.presenceFlushPromise = flushLoop().finally(() => {
      this.presenceFlushPromise = undefined
    })

    await this.presenceFlushPromise
  }

  private async connect() {
    this.pub = createResp2RedisClient(
      normalizeClientOptions({
        ...RedisTransport.defaultRedisOpts,
        ...this.opts,
      }),
    )
    this.sub = this.pub.duplicate()

    const publisher = this.pub
    const subscriber = this.sub

    const cleanupIfClosed = async (): Promise<boolean> => {
      if (!this.closed && this.pub === publisher && this.sub === subscriber) {
        return false
      }
      await Promise.allSettled([publisher.quit(), subscriber.quit()])
      return true
    }

    await publisher.connect()
    if (await cleanupIfClosed()) return

    await subscriber.connect()
    if (await cleanupIfClosed()) return

    await subscriber.pSubscribe(RedisListeners.EVENTS, (redisMessage: string) => {
      this.handleIncomingMessage(redisMessage)
    })
    if (await cleanupIfClosed()) return

    this.server.emit(ServerEvents.REDIS_CONNECT)
  }

  /**
   * Validates and propagates an inbound Redis pub/sub payload without growing
   * `server.channels` on unknown channels.
   */
  handleIncomingMessage(redisMessage: string): void {
    try {
      const decoded = parseRedisEnvelope(redisMessage, this.signingSecret)
      if (!decoded) return

      // Route through existing ServerChannel or an unstored transient channel
      // so untrusted inbound frames cannot allocate unbounded map entries.
      const target = this.server.resolveTransientChannel(decoded.channel)

      // Do not add a debugger here, it will cause an infinite loop since it
      // triggers an event that also goes through the transport.
      target.propagate(decoded.event, decoded.message, decoded.excludeUuid)
    } catch {
      console.warn('[TypeFerry] Invalid Redis event frame')
    }
  }

  /**
   * Publishes an event to the Redis channel for cluster-wide propagation.
   * @param excludeUuid - Optional client uuid to exclude from receiving the event
   */
  async publish(
    event: string,
    channel: string = NO_CHANNEL,
    message: string,
    excludeUuid?: string,
  ) {
    if (!this.pub) return

    // Do not add a debugger here, it will cause an infinite loop since it
    // triggers an event this also goes through the transport.

    return this.pub.publish(
      RedisListeners.EVENTS,
      buildRedisEnvelope(
        event,
        channel,
        message,
        excludeUuid,
        this.signingSecret,
      ),
    )
  }

  async close() {
    this.closed = true
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = undefined
    }
    this.presenceDirty = false
    this.server.off(ServerEvents.CONNECTION, this.onClientConnection)
    this.server.off(ServerEvents.DISCONNECTION, this.onClientDisconnection)
    this.server.off(ServerEvents.AUTHENTICATION, this.onClientAuthChange)
    this.server.off(ServerEvents.LOGOUT, this.onClientAuthChange)
    this.server.off(ServerEvents.REDIS_CONNECT, this.onRedisReady)

    if (this.presenceFlushPromise) {
      await Promise.allSettled([this.presenceFlushPromise])
    }

    if (this.pub?.isOpen) {
      const keysToDelete = [`typeferry:clients:${this.server.uuid}`]
      if (this.presenceConfig.enabled) {
        keysToDelete.push(
          getClusterPresenceNodeKey(
            this.presenceConfig.keyPrefix,
            this.server.uuid,
          ),
        )
      }
      await Promise.allSettled([
        this.pub.del(keysToDelete),
        this.pub.sRem(`typeferry:servers`, this.server.uuid),
      ])
    }

    await this.pub?.quit()
    await this.sub?.quit()

    this.pub = undefined
    this.sub = undefined
  }

  /**
   * Flushes local presence and aggregates active node snapshots across Redis.
   */
  async listClusterNodes(): Promise<ClusterNodePresence[]> {
    if (!this.presenceConfig.enabled) {
      return [this.buildLocalPresenceSnapshot()]
    }

    if (!this.pub?.isOpen) {
      return [this.buildLocalPresenceSnapshot()]
    }

    await this.flushPresence()

    const keys = await this.pub.keys(
      getClusterPresenceNodePattern(this.presenceConfig.keyPrefix),
    )
    if (keys.length === 0) {
      return []
    }

    const rawPayloads = await Promise.all(
      keys.map(async key => (this.pub?.isOpen ? this.pub.get(key) : null)),
    )

    const nodes: ClusterNodePresence[] = []
    for (const raw of rawPayloads) {
      if (typeof raw !== 'string') continue
      const parsed = parseClusterNodePresence(raw)
      if (parsed) {
        nodes.push(parsed)
      }
    }

    nodes.sort((left, right) => left.serverId.localeCompare(right.serverId))
    return nodes
  }

  /**
   * Lists connected client snapshots aggregated across all active cluster nodes.
   */
  async listClusterClients(): Promise<ClusterClientPresence[]> {
    const nodes = await this.listClusterNodes()
    return nodes.flatMap(node => node.clients)
  }

  public async getStats() {
    const nodes = await this.listClusterNodes()
    const users = new Set<string>()
    let clientCount = 0

    for (const node of nodes) {
      clientCount += node.clientCount
      for (const userId of node.userIds) {
        users.add(userId)
      }
    }

    return {
      clientCount,
      userCount: users.size,
      users: Array.from(users),
    }
  }
}
