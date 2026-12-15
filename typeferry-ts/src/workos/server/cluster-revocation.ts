import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'

import { WORKOS_DEFAULT_CLUSTER_REVOCATION_CHANNEL } from '../shared/types'
import type {
  WorkOSClusterRevocationOptions,
  WorkOSRevocationEvent,
} from './types'

const VALID_EVENT_TYPES = new Set<WorkOSRevocationEvent['type']>([
  'session.revoked',
  'organization_membership.deleted',
  'organization_membership.updated',
  'logout',
  'user.evicted',
])

interface ClusterRevocationEnvelope {
  readonly instanceId: string
  readonly event: WorkOSRevocationEvent
  readonly sig?: string
}

/**
 * Runtime handle returned by `createWorkOSClusterRevocation`.
 */
export interface WorkOSClusterRevocationHandle {
  start(): Promise<void>
  publish(event: WorkOSRevocationEvent): Promise<void>
  stop(): Promise<void>
}

export interface WorkOSClusterEvictionHandlers {
  readonly evictSession: (sessionId: string, userId?: string) => number
  readonly evictUser: (userId: string) => number
  readonly evictOrganizationMember: (
    userId: string,
    organizationId: string,
  ) => number
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readOptionalString(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const val = record[key]
  return typeof val === 'string' && val.length > 0 ? val : undefined
}

function signEnvelope(
  instanceId: string,
  event: WorkOSRevocationEvent,
  secret: string,
): string {
  const canonical = JSON.stringify({
    instanceId,
    type: event.type,
    eventId: event.eventId ?? '',
    userId: event.userId ?? '',
    sessionId: event.sessionId ?? '',
    organizationId: event.organizationId ?? '',
  })
  return createHmac('sha256', secret).update(canonical, 'utf8').digest('hex')
}

function constantTimeHexEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8')
  const b = Buffer.from(right, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

function parseClusterEnvelope(
  raw: string,
  signingSecret?: string,
): ClusterRevocationEnvelope | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }

  if (!isObjectRecord(parsed)) return null
  const instanceId = readOptionalString(parsed, 'instanceId')
  if (!instanceId || !isObjectRecord(parsed.event)) return null

  const rawType = parsed.event.type
  if (
    typeof rawType !== 'string' ||
    !VALID_EVENT_TYPES.has(rawType as WorkOSRevocationEvent['type'])
  ) {
    return null
  }

  const eventId = readOptionalString(parsed.event, 'eventId')
  const userId = readOptionalString(parsed.event, 'userId')
  const sessionId = readOptionalString(parsed.event, 'sessionId')
  const organizationId = readOptionalString(parsed.event, 'organizationId')

  const event: WorkOSRevocationEvent = {
    type: rawType as WorkOSRevocationEvent['type'],
    ...(eventId === undefined ? {} : { eventId }),
    ...(userId === undefined ? {} : { userId }),
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(organizationId === undefined ? {} : { organizationId }),
  }

  if (signingSecret) {
    const providedSig = readOptionalString(parsed, 'sig')
    if (!providedSig) return null
    const expectedSig = signEnvelope(instanceId, event, signingSecret)
    if (!constantTimeHexEqual(providedSig, expectedSig)) return null
  }

  return { instanceId, event }
}

/**
 * Synchronizes WorkOS socket evictions across clustered Node instances over
 * Redis pub/sub with optional HMAC-SHA256 verification and self-echo filtering.
 */
export function createWorkOSClusterRevocation(
  options: WorkOSClusterRevocationOptions,
  handlers: WorkOSClusterEvictionHandlers,
): WorkOSClusterRevocationHandle {
  const channel = options.channel ?? WORKOS_DEFAULT_CLUSTER_REVOCATION_CHANNEL
  const signingSecret = options.signingSecret
  const instanceId = randomUUID()
  let started = false
  let stopped = false

  if (
    signingSecret !== undefined &&
    (typeof signingSecret !== 'string' || signingSecret.trim().length === 0)
  ) {
    throw new Error(
      'WorkOS clusterRevocation signingSecret must be a non-empty string when provided',
    )
  }
  if (typeof channel !== 'string' || channel.trim().length === 0) {
    throw new Error('WorkOS clusterRevocation channel must be a non-empty string')
  }
  if (!options.pub.publish || !options.sub.subscribe) {
    throw new Error(
      'WorkOS clusterRevocation requires Redis clients with publish() and subscribe()',
    )
  }

  const dispatchLocalEviction = (event: WorkOSRevocationEvent): void => {
    switch (event.type) {
      case 'logout':
      case 'session.revoked':
        if (event.sessionId) {
          handlers.evictSession(event.sessionId, event.userId)
        } else if (event.userId) {
          handlers.evictUser(event.userId)
        }
        break
      case 'organization_membership.deleted':
      case 'organization_membership.updated':
        if (event.userId && event.organizationId) {
          handlers.evictOrganizationMember(event.userId, event.organizationId)
        }
        break
      case 'user.evicted':
        if (event.userId) {
          handlers.evictUser(event.userId)
        }
        break
    }
  }

  const onMessage = (message: string): void => {
    const envelope = parseClusterEnvelope(message, signingSecret)
    if (!envelope || envelope.instanceId === instanceId) return
    try {
      dispatchLocalEviction(envelope.event)
    } catch (error) {
      console.error('[TypeFerry/WorkOS] Cluster eviction handler failed:', error)
    }
  }

  return {
    async start(): Promise<void> {
      if (started || stopped) return
      started = true
      try {
        await options.sub.subscribe?.(channel, onMessage)
      } catch (error) {
        started = false
        throw error
      }
    },

    async publish(event: WorkOSRevocationEvent): Promise<void> {
      if (stopped) return
      const payload: ClusterRevocationEnvelope = {
        instanceId,
        event,
        ...(signingSecret
          ? { sig: signEnvelope(instanceId, event, signingSecret) }
          : {}),
      }
      await options.pub.publish?.(channel, JSON.stringify(payload))
    },

    async stop(): Promise<void> {
      if (stopped) return
      stopped = true
      if (started) {
        await options.sub.unsubscribe?.(channel)
      }
    },
  }
}
