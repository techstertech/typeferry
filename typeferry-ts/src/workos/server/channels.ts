import { NO_CHANNEL } from '../../utils'
import { WORKOS_DEFAULT_ORG_CHANNEL_PREFIX } from '../shared/types'
import {
  getWorkOSContext,
  matchesGrantList,
  normalizeRequiredList,
} from './rbac'
import type {
  OrgChannelAuthorizerOptions,
  PermissionMatchOptions,
  RoleMatchOptions,
  WorkOSChannelAuthorizer,
  WorkOSEventLiveAccessCheck,
  WorkOSEventSubscribePredicate,
} from './types'

async function safeCheck(fn: () => boolean | Promise<boolean>): Promise<boolean> {
  try {
    return Boolean(await fn())
  } catch {
    return false
  }
}

/**
 * Creates a `server.setChannelAuthorization(...)` predicate that enforces
 * WorkOS organization channel isolation (`org:<organizationId>` by default)
 * and optional user-channel and live-access checks.
 */
export function createOrgChannelAuthorizer(
  options: OrgChannelAuthorizerOptions = {},
): WorkOSChannelAuthorizer {
  const prefix = options.prefix ?? WORKOS_DEFAULT_ORG_CHANNEL_PREFIX
  const allowUserChannel = options.allowUserChannel ?? true
  const authorizeAdditionalChannel = options.authorizeAdditionalChannel
  const validateLiveAccess = options.validateLiveAccess

  return async function authorizeOrgChannel(client, channel): Promise<boolean> {
    const context = getWorkOSContext(client)
    if (!context) return false

    let channelAllowed = false

    if (channel !== NO_CHANNEL && channel.startsWith(prefix)) {
      channelAllowed =
        context.organizationId !== null &&
        channel === `${prefix}${context.organizationId}`
    } else if (
      allowUserChannel &&
      channel !== NO_CHANNEL &&
      client.userId !== null &&
      channel === String(client.userId)
    ) {
      channelAllowed = true
    } else if (authorizeAdditionalChannel) {
      channelAllowed = await safeCheck(() =>
        authorizeAdditionalChannel(client, channel, context),
      )
    }

    if (!channelAllowed) return false

    if (validateLiveAccess) {
      return safeCheck(() => validateLiveAccess(context, channel))
    }

    return true
  }
}

/**
 * Creates an `EventOptions.shouldSubscribe` predicate requiring an
 * authenticated WorkOS organization (and matching org-prefixed channel when
 * `channelPrefix` is set). Compatible with `revalidateOnDelivery: true`.
 */
export function requireEventOrg(
  options: {
    readonly channelPrefix?: string
    readonly validateLiveAccess?: WorkOSEventLiveAccessCheck
  } = {},
): WorkOSEventSubscribePredicate {
  const channelPrefix = options.channelPrefix
  const validateLiveAccess = options.validateLiveAccess

  return async function shouldSubscribeOrg(
    client,
    eventName,
    channel,
  ): Promise<boolean> {
    const context = getWorkOSContext(client)
    if (!context?.organizationId) return false

    if (channelPrefix !== undefined) {
      if (channel !== `${channelPrefix}${context.organizationId}`) {
        return false
      }
    }

    if (validateLiveAccess) {
      return safeCheck(() => validateLiveAccess(context, eventName, channel))
    }

    return true
  }
}

/**
 * Creates an `EventOptions.shouldSubscribe` predicate requiring one
 * (`match: 'any'`, default) or all (`match: 'all'`) specified WorkOS roles.
 * Compatible with `revalidateOnDelivery: true`.
 */
export function requireEventRole(
  roles: string | readonly string[],
  options: Pick<RoleMatchOptions, 'match'> & {
    readonly validateLiveAccess?: WorkOSEventLiveAccessCheck
  } = {},
): WorkOSEventSubscribePredicate {
  const required = normalizeRequiredList(roles, 'role')
  const match = options.match ?? 'any'
  const validateLiveAccess = options.validateLiveAccess

  return async function shouldSubscribeRole(
    client,
    eventName,
    channel,
  ): Promise<boolean> {
    const context = getWorkOSContext(client)
    if (!context) return false
    if (!matchesGrantList(context.roles, required, match)) return false

    if (validateLiveAccess) {
      return safeCheck(() => validateLiveAccess(context, eventName, channel))
    }

    return true
  }
}

/**
 * Creates an `EventOptions.shouldSubscribe` predicate requiring all
 * (`match: 'all'`, default) or any (`match: 'any'`) specified WorkOS
 * permissions. Compatible with `revalidateOnDelivery: true`.
 */
export function requireEventPermission(
  permissions: string | readonly string[],
  options: Pick<PermissionMatchOptions, 'match'> & {
    readonly validateLiveAccess?: WorkOSEventLiveAccessCheck
  } = {},
): WorkOSEventSubscribePredicate {
  const required = normalizeRequiredList(permissions, 'permission')
  const match = options.match ?? 'all'
  const validateLiveAccess = options.validateLiveAccess

  return async function shouldSubscribePermission(
    client,
    eventName,
    channel,
  ): Promise<boolean> {
    const context = getWorkOSContext(client)
    if (!context) return false
    if (!matchesGrantList(context.permissions, required, match)) return false

    if (validateLiveAccess) {
      return safeCheck(() => validateLiveAccess(context, eventName, channel))
    }

    return true
  }
}
