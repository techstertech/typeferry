import { useEffect, useRef } from 'react'

import { reauthenticateSession } from '../../auth/client/session-recovery'
import {
  refreshAccessToken,
  setupTokenRefreshOnExpiry,
  type TokenRefreshConfig,
} from '../../auth/client/token-refresh'
import type { Client } from '../../client'
import { isTokenExpired } from '../../client/context-manager'
import { LogLevel } from '../../client/logger'
import { ClientEvents } from '../../utils'
import { useClient } from './use-client'

/** Options accepted by {@link useTokenRefresh}. */
export type UseTokenRefreshOptions = Partial<TokenRefreshConfig> & {
  /** Override client instance (defaults to the nearest `ClientProvider`). */
  readonly client?: Client | undefined
  /** Set to `false` to temporarily suspend automatic refresh scheduling. */
  readonly enabled?: boolean | undefined
}

function extractRefreshConfig(
  options?: UseTokenRefreshOptions,
): Partial<TokenRefreshConfig> | undefined {
  if (!options) return undefined
  const { client: _client, enabled: _enabled, ...refreshConfig } = options
  return Object.keys(refreshConfig).length > 0 ? refreshConfig : undefined
}

/**
 * Sets up automatic token expiry refresh, visibility wake refresh, and
 * fresh-token socket reauthentication for the lifetime of a `Client`.
 *
 * Unlike authentication-gated listeners, this stays attached when an expired
 * token temporarily leaves `authenticated === false` so reconnect recovery can
 * still exchange the HttpOnly refresh cookie before re-subscribing.
 */
export function useTokenRefresh(options?: UseTokenRefreshOptions): void {
  const contextClient = useClient()
  const targetClient = options?.client ?? contextClient
  const enabled = options?.enabled ?? true

  const configRef = useRef<Partial<TokenRefreshConfig> | undefined>(
    extractRefreshConfig(options),
  )

  useEffect(() => {
    configRef.current = extractRefreshConfig(options)
  }, [options])

  useEffect(() => {
    if (!enabled || !targetClient) {
      return
    }

    const cleanupExpiry = setupTokenRefreshOnExpiry(
      targetClient,
      configRef.current,
    )
    const previousBeforeReconnect =
      targetClient.visibilityManager.onBeforeReconnect

    let active = true
    let failedSocketToken =
      targetClient.initialized && !targetClient.authenticated
        ? targetClient.context.token
        : undefined
    let socketRecovery: Promise<void> | null = null
    let visibilityOwnsReconnect = false

    const trackSocketAuthentication = (): void => {
      failedSocketToken = targetClient.authenticated
        ? undefined
        : targetClient.context.token
    }

    const reconnectWithFreshToken = (): void => {
      const freshToken = targetClient.context.token

      if (!freshToken) {
        failedSocketToken = undefined
        return
      }

      if (visibilityOwnsReconnect) {
        failedSocketToken = undefined
        return
      }

      if (
        targetClient.authenticated ||
        !failedSocketToken ||
        freshToken === failedSocketToken ||
        isTokenExpired(targetClient.context) ||
        socketRecovery
      ) {
        return
      }

      failedSocketToken = undefined
      socketRecovery = reauthenticateSession(targetClient)
        .catch((error) => {
          if (!active) return
          targetClient.logger.auth(
            LogLevel.WARN,
            'Fresh token socket recovery failed, reconnecting',
            {},
            error,
          )
          targetClient.reconnect()
        })
        .finally(() => {
          socketRecovery = null
        })
    }

    const refreshBeforeReconnect = async (): Promise<void> => {
      visibilityOwnsReconnect = true
      try {
        if (isTokenExpired(targetClient.context)) {
          await refreshAccessToken(targetClient, configRef.current)
        }
      } finally {
        visibilityOwnsReconnect = false
      }
    }

    targetClient.visibilityManager.onBeforeReconnect = refreshBeforeReconnect
    targetClient.on(ClientEvents.INITIALIZED, trackSocketAuthentication)
    targetClient.on(ClientEvents.CONTEXT_CHANGED, reconnectWithFreshToken)

    return () => {
      active = false
      cleanupExpiry()
      targetClient.off(ClientEvents.INITIALIZED, trackSocketAuthentication)
      targetClient.off(ClientEvents.CONTEXT_CHANGED, reconnectWithFreshToken)
      if (
        targetClient.visibilityManager.onBeforeReconnect ===
        refreshBeforeReconnect
      ) {
        targetClient.visibilityManager.onBeforeReconnect =
          previousBeforeReconnect
      }
    }
  }, [enabled, targetClient])
}
