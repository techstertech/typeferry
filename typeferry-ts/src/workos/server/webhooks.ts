import type { Context } from 'hono'

import type {
  WorkOSClientLike,
  WorkOSRevocationEvent,
  WorkOSRevocationStore,
  WorkOSWebhookEvent,
  WorkOSWebhookOptions,
} from './types'

const WEBHOOK_SIGNATURE_HEADER = 'workos-signature'
const NO_STORE_CACHE_CONTROL = 'no-store'
const NO_CACHE_PRAGMA = 'no-cache'

export const WorkOSWebhookEventType = {
  SESSION_REVOKED: 'session.revoked',
  ORG_MEMBERSHIP_DELETED: 'organization_membership.deleted',
  ORG_MEMBERSHIP_UPDATED: 'organization_membership.updated',
} as const

/**
 * Internal bridge passed from `plugin.ts` into the webhook route handler.
 */
export interface WorkOSWebhookRouteDeps {
  readonly workos: WorkOSClientLike
  readonly webhooks: WorkOSWebhookOptions
  readonly revocationStore: WorkOSRevocationStore
  readonly revocationTtlMs: number
  readonly now: () => number
  readonly evictSession: (sessionId: string, userId?: string) => number
  readonly evictUser: (userId: string) => number
  readonly evictOrganizationMember: (
    userId: string,
    organizationId: string,
  ) => number
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null
  }
  return value as Record<string, unknown>
}

function readStringField(
  record: Record<string, unknown>,
  ...keys: readonly string[]
): string | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.length > 0) return value
  }
  return undefined
}

function readNestedUserId(record: Record<string, unknown>): string | undefined {
  const direct = readStringField(record, 'userId', 'user_id')
  if (direct) return direct

  const nestedUser = asRecord(record.user)
  return nestedUser ? readStringField(nestedUser, 'id') : undefined
}

function applyNoStoreHeaders(c: Context): void {
  c.header('Cache-Control', NO_STORE_CACHE_CONTROL)
  c.header('Pragma', NO_CACHE_PRAGMA)
}

/**
 * Dispatches revocation store updates and local WebSocket evictions for
 * verified WorkOS lifecycle webhook events. Updates `revocationStore` BEFORE
 * closing sockets so 500 ms auto-reconnect cannot bypass revocation.
 */
export async function handleVerifiedWebhookEvent(
  event: WorkOSWebhookEvent,
  deps: WorkOSWebhookRouteDeps,
): Promise<WorkOSRevocationEvent | null> {
  const data = asRecord(event.data)
  let revocationEvent: WorkOSRevocationEvent | null = null

  if (data) {
    if (event.event === WorkOSWebhookEventType.SESSION_REVOKED) {
      const sessionId = readStringField(data, 'id', 'sessionId', 'session_id')
      const userId = readNestedUserId(data)
      const organizationId = readStringField(
        data,
        'organizationId',
        'organization_id',
      )

      if (sessionId) {
        await deps.revocationStore.markSessionRevoked(
          sessionId,
          deps.revocationTtlMs,
        )
        deps.evictSession(sessionId, userId)
      } else if (userId) {
        deps.evictUser(userId)
      }

      revocationEvent = {
        type: WorkOSWebhookEventType.SESSION_REVOKED,
        eventId: event.id,
        ...(userId === undefined ? {} : { userId }),
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(organizationId === undefined ? {} : { organizationId }),
      }
    } else if (
      event.event === WorkOSWebhookEventType.ORG_MEMBERSHIP_DELETED ||
      event.event === WorkOSWebhookEventType.ORG_MEMBERSHIP_UPDATED
    ) {
      const userId = readNestedUserId(data)
      const organizationId = readStringField(
        data,
        'organizationId',
        'organization_id',
      )

      if (userId && organizationId) {
        await deps.revocationStore.markOrgMemberInvalidated(
          userId,
          organizationId,
          deps.now(),
          deps.revocationTtlMs,
        )
        deps.evictOrganizationMember(userId, organizationId)
      }

      revocationEvent = {
        type: event.event,
        eventId: event.id,
        ...(userId === undefined ? {} : { userId }),
        ...(organizationId === undefined ? {} : { organizationId }),
      }
    }
  }

  if (revocationEvent && deps.webhooks.onRevocation) {
    await deps.webhooks.onRevocation(revocationEvent)
  }

  if (deps.webhooks.onEvent) {
    await deps.webhooks.onEvent(event)
  }

  return revocationEvent
}

/**
 * Creates the Hono route handler for `POST <routePrefix>/webhook`.
 * Does NOT require a browser `Origin` header; authenticity relies strictly
 * on cryptographic `workos-signature` verification over the raw body.
 */
export function createWebhookRouteHandler(deps: WorkOSWebhookRouteDeps) {
  return async function handleWorkOSWebhook(c: Context): Promise<Response> {
    applyNoStoreHeaders(c)

    const webhookClient = deps.workos.webhooks
    if (!webhookClient) {
      return c.json({ error: 'Webhooks client unavailable' }, 500)
    }

    const sigHeader = c.req.header(WEBHOOK_SIGNATURE_HEADER)
    if (!sigHeader) {
      return c.json({ error: 'Missing WorkOS-Signature header' }, 400)
    }

    const rawBody = await c.req.text()

    let event: WorkOSWebhookEvent
    try {
      event = await webhookClient.constructEvent({
        payload: rawBody,
        sigHeader,
        secret: deps.webhooks.secret,
      })
    } catch {
      return c.json({ error: 'Invalid webhook signature or payload' }, 400)
    }

    if (deps.webhooks.hasProcessedEvent) {
      const alreadyProcessed = await deps.webhooks.hasProcessedEvent(event.id)
      if (alreadyProcessed) {
        return c.json({ received: true, duplicate: true }, 200)
      }
    }

    await handleVerifiedWebhookEvent(event, deps)

    if (deps.webhooks.markEventProcessed) {
      await deps.webhooks.markEventProcessed(event.id)
    }

    return c.json({ received: true }, 200)
  }
}
