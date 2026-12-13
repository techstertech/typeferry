import type { ClientNode } from './client-node'
import type { Server } from './server'

export const DEFAULT_CLUSTER_PRESENCE_KEY_PREFIX = 'typeferry'
export const DEFAULT_CLUSTER_PRESENCE_TTL_MS = 30_000
export const DEFAULT_CLUSTER_PRESENCE_HEARTBEAT_MS = 10_000

/**
 * Connected client metadata exposed across TypeFerry cluster nodes.
 */
export interface ClusterClientPresence {
  readonly id: string
  readonly serverId: string
  readonly userId?: string
  readonly remoteAddress?: string
  readonly userAgent?: string
  readonly connectedAt: number
  readonly metadata?: Record<string, unknown>
}

/**
 * Per-server presence snapshot stored in Redis when cluster transport is enabled.
 */
export interface ClusterNodePresence {
  readonly serverId: string
  readonly updatedAt: number
  readonly clientCount: number
  readonly userIds: readonly string[]
  readonly clients: readonly ClusterClientPresence[]
}

/**
 * Configuration for Redis-backed cluster presence tracking.
 */
export interface ClusterPresenceOptions {
  readonly enabled?: boolean
  readonly keyPrefix?: string
  readonly nodeTtlMs?: number
  readonly heartbeatIntervalMs?: number
  readonly selectClientMetadata?: (
    node: ClientNode,
  ) => Record<string, unknown> | undefined
}

export interface ResolvedClusterPresenceOptions {
  readonly enabled: boolean
  readonly keyPrefix: string
  readonly nodeTtlMs: number
  readonly heartbeatIntervalMs: number
  readonly selectClientMetadata?: (
    node: ClientNode,
  ) => Record<string, unknown> | undefined
}

/**
 * Normalizes and validates cluster presence configuration with safe defaults.
 */
export function resolveClusterPresenceOptions(
  option: boolean | ClusterPresenceOptions | undefined,
): ResolvedClusterPresenceOptions {
  if (option === false) {
    return {
      enabled: false,
      keyPrefix: DEFAULT_CLUSTER_PRESENCE_KEY_PREFIX,
      nodeTtlMs: DEFAULT_CLUSTER_PRESENCE_TTL_MS,
      heartbeatIntervalMs: DEFAULT_CLUSTER_PRESENCE_HEARTBEAT_MS,
    }
  }

  const config = typeof option === 'object' && option !== null ? option : {}
  const enabled = config.enabled ?? true
  const keyPrefix = (
    config.keyPrefix ?? DEFAULT_CLUSTER_PRESENCE_KEY_PREFIX
  ).trim()
  const nodeTtlMs = config.nodeTtlMs ?? DEFAULT_CLUSTER_PRESENCE_TTL_MS
  const heartbeatIntervalMs =
    config.heartbeatIntervalMs ?? DEFAULT_CLUSTER_PRESENCE_HEARTBEAT_MS

  if (!keyPrefix) {
    throw new Error('Cluster presence keyPrefix must be a non-empty string.')
  }
  if (!Number.isSafeInteger(nodeTtlMs) || nodeTtlMs <= 0) {
    throw new Error('Cluster presence nodeTtlMs must be a positive integer.')
  }
  if (
    !Number.isSafeInteger(heartbeatIntervalMs) ||
    heartbeatIntervalMs <= 0 ||
    heartbeatIntervalMs >= nodeTtlMs
  ) {
    throw new Error(
      'Cluster presence heartbeatIntervalMs must be a positive integer smaller than nodeTtlMs.',
    )
  }

  return {
    enabled,
    keyPrefix,
    nodeTtlMs,
    heartbeatIntervalMs,
    ...(config.selectClientMetadata
      ? { selectClientMetadata: config.selectClientMetadata }
      : {}),
  }
}

export function getClusterPresenceNodeKey(
  keyPrefix: string,
  serverId: string,
): string {
  return `${keyPrefix}:presence:node:${serverId}`
}

export function getClusterPresenceNodePattern(keyPrefix: string): string {
  return `${keyPrefix}:presence:node:*`
}

function normalizeRemoteAddress(
  remoteAddress: string | string[],
): string | undefined {
  if (Array.isArray(remoteAddress)) {
    const joined = remoteAddress.filter(Boolean).join(', ').trim()
    return joined || undefined
  }
  const trimmed = remoteAddress.trim()
  return trimmed || undefined
}

/**
 * Builds an authoritative presence snapshot for all active clients on `server`.
 */
export function buildClusterNodePresence(
  server: Server,
  options?: {
    readonly selectClientMetadata?: (
      node: ClientNode,
    ) => Record<string, unknown> | undefined
    readonly getConnectedAt?: (node: ClientNode) => number
    readonly isExcluded?: (node: ClientNode) => boolean
    readonly now?: number
  },
): ClusterNodePresence {
  const updatedAt = options?.now ?? Date.now()
  const userIds = new Set<string>()
  const clients: ClusterClientPresence[] = []

  for (const node of server.allClients.values()) {
    if (options?.isExcluded?.(node)) continue

    const userId = node.userId ? String(node.userId) : undefined
    if (userId) userIds.add(userId)

    const remoteAddress = normalizeRemoteAddress(node.remoteAddress)
    const userAgent = node.userAgent.trim() || undefined
    const metadata = options?.selectClientMetadata?.(node)
    const connectedAt = options?.getConnectedAt?.(node) ?? updatedAt

    clients.push({
      id: node.uuid,
      serverId: server.uuid,
      connectedAt,
      ...(userId !== undefined ? { userId } : {}),
      ...(remoteAddress !== undefined ? { remoteAddress } : {}),
      ...(userAgent !== undefined ? { userAgent } : {}),
      ...(metadata !== undefined ? { metadata } : {}),
    })
  }

  return {
    serverId: server.uuid,
    updatedAt,
    clientCount: clients.length,
    userIds: Array.from(userIds),
    clients,
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Parses a JSON presence payload written by a cluster peer, returning `null`
 * if malformed so partial or foreign keys cannot break cluster inspection.
 */
export function parseClusterNodePresence(
  raw: string,
): ClusterNodePresence | null {
  let decoded: unknown
  try {
    decoded = JSON.parse(raw)
  } catch {
    return null
  }

  if (
    !isPlainRecord(decoded) ||
    typeof decoded.serverId !== 'string' ||
    typeof decoded.updatedAt !== 'number' ||
    !Array.isArray(decoded.clients)
  ) {
    return null
  }

  const clients: ClusterClientPresence[] = []
  const derivedUserIds = new Set<string>(
    Array.isArray(decoded.userIds)
      ? decoded.userIds.filter(
          (value): value is string =>
            typeof value === 'string' && value.length > 0,
        )
      : [],
  )

  for (const entry of decoded.clients) {
    if (
      !isPlainRecord(entry) ||
      typeof entry.id !== 'string' ||
      typeof entry.connectedAt !== 'number'
    ) {
      continue
    }

    const userId = typeof entry.userId === 'string' ? entry.userId : undefined
    if (userId) derivedUserIds.add(userId)

    const remoteAddress =
      typeof entry.remoteAddress === 'string' ? entry.remoteAddress : undefined
    const userAgent =
      typeof entry.userAgent === 'string' ? entry.userAgent : undefined
    const metadata = isPlainRecord(entry.metadata) ? entry.metadata : undefined

    clients.push({
      id: entry.id,
      serverId:
        typeof entry.serverId === 'string' ? entry.serverId : decoded.serverId,
      connectedAt: entry.connectedAt,
      ...(userId !== undefined ? { userId } : {}),
      ...(remoteAddress !== undefined ? { remoteAddress } : {}),
      ...(userAgent !== undefined ? { userAgent } : {}),
      ...(metadata !== undefined ? { metadata } : {}),
    })
  }

  return {
    serverId: decoded.serverId,
    updatedAt: decoded.updatedAt,
    clientCount: clients.length,
    userIds: Array.from(derivedUserIds),
    clients,
  }
}
