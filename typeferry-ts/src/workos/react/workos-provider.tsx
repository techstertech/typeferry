import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'

import { useClient } from '../../react/hooks/use-client'
import { ClientEvents } from '../../utils'
import {
  WORKOS_DEFAULT_BROADCAST_CHANNEL,
  WORKOS_DEFAULT_ROUTE_PREFIX,
  type WorkOSLogoutEnvelope,
  type WorkOSPublicSession,
  type WorkOSSessionEnvelope,
  type WorkOSWebSocketTicketEnvelope,
} from '../shared/types'

const EVICTION_RECOVERY_COOLDOWN_MS = 2_000

/**
 * Native application (Capacitor / ASWebAuthenticationSession) bridge options
 * for `<WorkOSProvider>`.
 */
export interface WorkOSProviderNativeConfig {
  /** Registered custom-scheme or app callback URI allowlisted on the server. */
  readonly redirectUri: string
  /** Opens the system authentication browser and returns the callback URL. */
  readonly authenticate: (options: {
    readonly url: string
    readonly callbackScheme: string
  }) => Promise<{ readonly url: string }>
  /** Optional hook to purge persisted native cookie storage after logout. */
  readonly clearNativeSession?: () => Promise<void>
}

/**
 * Props for `<WorkOSProvider>`.
 */
export interface WorkOSProviderProps {
  /** Hono BFF route prefix. Default: `'/oauth/workos'`. */
  readonly routePrefix?: string
  /** Cross-tab BroadcastChannel name. Default: `'typeferry-workos-sync'`. Set `false` to disable. */
  readonly broadcastChannelName?: string | false
  /** Fetch implementation override for tests or custom origins. Default: `client.options.httpFetch ?? globalThis.fetch`. */
  readonly fetchImpl?: typeof fetch
  /** Navigation override for tests. Default: `url => window.location.assign(url)`. */
  readonly navigate?: (url: string) => void
  /** Native PKCE system-browser login and single-use WS ticket configuration. */
  readonly native?: WorkOSProviderNativeConfig
  readonly children: React.ReactNode
}

/**
 * Value returned by `useWorkOSSession()`.
 */
export interface UseWorkOSSessionResult {
  readonly loading: boolean
  readonly authenticated: boolean
  readonly session: WorkOSPublicSession | null
  readonly error: Error | null
  readonly login: (options?: {
    readonly returnTo?: string
    readonly organizationId?: string
    readonly screenHint?: 'sign-in' | 'sign-up'
  }) => void | Promise<void>
  readonly logout: (options?: { readonly returnTo?: string }) => Promise<void>
  readonly switchOrganization: (
    organizationId: string,
  ) => Promise<WorkOSPublicSession>
  readonly refreshSession: () => Promise<WorkOSPublicSession | null>
}

type SyncMessage =
  | { readonly type: 'logout' }
  | { readonly type: 'session_updated'; readonly session: WorkOSPublicSession }

const WorkOSSessionContext = createContext<UseWorkOSSessionResult | null>(null)

function didClaimsChange(
  previous: WorkOSPublicSession | null,
  next: WorkOSPublicSession | null,
): boolean {
  if (!previous && !next) return false
  if (!previous || !next) return true
  if (previous.sessionId !== next.sessionId) return true
  if (previous.organizationId !== next.organizationId) return true
  if (previous.role !== next.role) return true
  if (previous.roles.length !== next.roles.length) return true
  if (previous.permissions.length !== next.permissions.length) return true

  for (let i = 0; i < previous.roles.length; i += 1) {
    if (previous.roles[i] !== next.roles[i]) return true
  }
  for (let i = 0; i < previous.permissions.length; i += 1) {
    if (previous.permissions[i] !== next.permissions[i]) return true
  }
  return false
}

async function runWithBrowserLock<T>(
  lockName: string | null,
  operation: () => Promise<T>,
): Promise<T> {
  const locks =
    typeof navigator === 'undefined' ? undefined : navigator.locks
  if (!lockName || !locks?.request) {
    return operation()
  }
  return locks.request(lockName, () => operation())
}

function defaultNavigate(url: string): void {
  if (typeof window !== 'undefined') {
    window.location.assign(url)
  }
}

function isSafeLogoutRedirectUrl(url: string): boolean {
  if (url.startsWith('/') && !url.startsWith('//') && !url.startsWith('/\\')) {
    return true
  }
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

function isValidSyncSession(value: unknown): value is WorkOSPublicSession {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const candidate = value as Partial<WorkOSPublicSession>
  return (
    typeof candidate.sessionId === 'string' &&
    candidate.sessionId.length > 0 &&
    typeof candidate.user === 'object' &&
    candidate.user !== null &&
    Array.isArray(candidate.roles) &&
    Array.isArray(candidate.permissions)
  )
}

function encodeBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '')
}

function parseNativeCallbackCode(
  callbackUrl: string,
  expectedRedirect: URL,
  expectedState: string,
): string {
  const parsed = new URL(callbackUrl)
  const codes = parsed.searchParams.getAll('code')
  const states = parsed.searchParams.getAll('state')
  const code = codes[0]
  const callbackState = states[0]

  if (
    parsed.protocol !== expectedRedirect.protocol ||
    parsed.host !== expectedRedirect.host ||
    parsed.pathname !== expectedRedirect.pathname ||
    parsed.username ||
    parsed.password ||
    parsed.hash ||
    codes.length !== 1 ||
    states.length !== 1 ||
    callbackState !== expectedState ||
    !code ||
    parsed.searchParams.has('error')
  ) {
    throw new Error('Invalid native authentication callback')
  }

  return code
}

/**
 * Manages WorkOS BFF session hydration, visibility pre-reconnect refresh,
 * mid-session eviction recovery, organization switching, logout, and cross-tab sync.
 * Must be mounted inside `<ClientProvider>`.
 */
export function WorkOSProvider({
  routePrefix = WORKOS_DEFAULT_ROUTE_PREFIX,
  broadcastChannelName = WORKOS_DEFAULT_BROADCAST_CHANNEL,
  fetchImpl,
  navigate = defaultNavigate,
  native,
  children,
}: WorkOSProviderProps): React.ReactElement {
  const client = useClient()
  const [loading, setLoading] = useState(true)
  const [session, setSession] = useState<WorkOSPublicSession | null>(null)
  const [error, setError] = useState<Error | null>(null)

  const sessionRef = useRef<WorkOSPublicSession | null>(null)
  const channelRef = useRef<BroadcastChannel | null>(null)
  const inFlightRefreshRef = useRef<Promise<WorkOSPublicSession | null> | null>(
    null,
  )
  const lastEvictionRecoveryAtRef = useRef<number>(0)

  const basePrefix = useMemo(() => {
    const normalizedRoute = routePrefix.startsWith('/')
      ? routePrefix
      : `/${routePrefix}`
    const httpHost = (
      client as { readonly clientHttp?: { readonly host?: string } } | null
    )?.clientHttp?.host
    const hasExplicitBackend = Boolean(
      (client as { readonly options?: { readonly backend?: unknown } } | null)
        ?.options?.backend,
    )

    if (
      hasExplicitBackend &&
      typeof httpHost === 'string' &&
      httpHost.length > 0
    ) {
      return `${httpHost.replace(/\/+$/, '')}${normalizedRoute}`
    }
    return routePrefix
  }, [client, routePrefix])

  const resolveFetch = useCallback((): typeof fetch => {
    if (fetchImpl) return fetchImpl
    const clientHttpFetch = (
      client as { readonly options?: { readonly httpFetch?: unknown } } | null
    )?.options?.httpFetch
    if (typeof clientHttpFetch === 'function') {
      return clientHttpFetch as typeof fetch
    }
    return globalThis.fetch.bind(globalThis)
  }, [client, fetchImpl])

  const commitSession = useCallback((next: WorkOSPublicSession | null): void => {
    sessionRef.current = next
    setSession(next)
  }, [])

  const postSyncMessage = useCallback((message: SyncMessage): void => {
    try {
      channelRef.current?.postMessage(message)
    } catch {
      // Ignore closed BroadcastChannel errors during unmount.
    }
  }, [])

  const performRefresh = useCallback(
    async (): Promise<{
      readonly status: 'ok' | 'unauthenticated'
      readonly session: WorkOSPublicSession | null
      readonly previous: WorkOSPublicSession | null
    }> => {
      const previous = sessionRef.current
      const lockName =
        broadcastChannelName === false
          ? null
          : `typeferry:workos:refresh:${broadcastChannelName}:${basePrefix}`

      return runWithBrowserLock(lockName, async () => {
        const response = await resolveFetch()(`${basePrefix}/refresh`, {
          method: 'POST',
          credentials: 'include',
          headers: { Accept: 'application/json' },
        })

        if (response.status === 401 || response.status === 403) {
          commitSession(null)
          setError(null)
          return { status: 'unauthenticated', session: null, previous }
        }

        if (!response.ok) {
          throw new Error(`WorkOS session refresh failed (${response.status})`)
        }

        const data = (await response.json()) as WorkOSSessionEnvelope
        if (!data.authenticated || !data.session) {
          commitSession(null)
          setError(null)
          return { status: 'unauthenticated', session: null, previous }
        }

        commitSession(data.session)
        setError(null)
        return { status: 'ok', session: data.session, previous }
      })
    },
    [basePrefix, broadcastChannelName, commitSession, resolveFetch],
  )

  const refreshSession = useCallback(async (): Promise<WorkOSPublicSession | null> => {
    if (inFlightRefreshRef.current) {
      return inFlightRefreshRef.current
    }

    const operation = performRefresh()
      .then(result => result.session)
      .catch((err: unknown) => {
        const normalized = err instanceof Error ? err : new Error(String(err))
        setError(normalized)
        throw normalized
      })
      .finally(() => {
        if (inFlightRefreshRef.current === operation) {
          inFlightRefreshRef.current = null
        }
      })

    inFlightRefreshRef.current = operation
    return operation
  }, [performRefresh])

  // 1. Hydrate browser-safe session from GET <routePrefix>/session on mount.
  useEffect(() => {
    let cancelled = false

    const hydrate = async (): Promise<void> => {
      setLoading(true)
      try {
        const response = await resolveFetch()(`${basePrefix}/session`, {
          method: 'GET',
          credentials: 'include',
          headers: { Accept: 'application/json' },
        })

        if (!response.ok) {
          throw new Error(`WorkOS session lookup failed (${response.status})`)
        }

        const data = (await response.json()) as WorkOSSessionEnvelope
        if (cancelled) return

        const nextSession =
          data.authenticated && data.session ? data.session : null
        commitSession(nextSession)
        setError(null)

        if (nextSession && client && client.initialized && !client.authenticated) {
          await client.setContextAndReInit({})
        }
      } catch (err: unknown) {
        if (cancelled) return
        commitSession(null)
        setError(err instanceof Error ? err : new Error(String(err)))
      } finally {
        if (!cancelled) setLoading(false)
      }
    }

    void hydrate()
    return () => {
      cancelled = true
    }
  }, [basePrefix, client, commitSession, resolveFetch])

  // 1b. Wire single-use WS ticket resolution when native mode is active.
  useEffect(() => {
    const clientSocket = (
      client as {
        readonly clientSocket?: {
          setHandshakeQueryResolver?: (
            resolver?: () => Promise<Record<string, string> | undefined>,
          ) => void
        }
      } | null
    )?.clientSocket

    if (!native || !clientSocket?.setHandshakeQueryResolver) return

    const resolver = async (): Promise<Record<string, string> | undefined> => {
      if (!sessionRef.current) return undefined

      const response = await resolveFetch()(`${basePrefix}/ws-ticket`, {
        method: 'POST',
        credentials: 'include',
        headers: { Accept: 'application/json' },
      })

      if (response.status === 401 || response.status === 403) {
        return undefined
      }

      if (!response.ok) {
        throw new Error(`WorkOS WebSocket ticket failed (${response.status})`)
      }

      const envelope = (await response.json()) as WorkOSWebSocketTicketEnvelope
      if (typeof envelope.ticket !== 'string' || envelope.ticket.length === 0) {
        throw new Error('WorkOS WebSocket ticket response missing ticket')
      }

      return { ticket: envelope.ticket }
    }

    clientSocket.setHandshakeQueryResolver(resolver)
    return () => {
      clientSocket.setHandshakeQueryResolver?.(undefined)
    }
  }, [basePrefix, client, native, resolveFetch])

  // 2. Wire VisibilityManager.onBeforeReconnect to refresh expired cookies before WS reconnect.
  useEffect(() => {
    if (!client) return

    const beforeReconnect = async (): Promise<void> => {
      const result = await performRefresh()
      if (result.status === 'unauthenticated') {
        // Terminal 401 resolves cleanly so VisibilityManager does not retry 3x.
        return
      }
      if (didClaimsChange(result.previous, result.session)) {
        await client.setContextAndReInit({})
      }
    }

    client.visibilityManager.onBeforeReconnect = beforeReconnect

    return () => {
      if (client.visibilityManager.onBeforeReconnect === beforeReconnect) {
        client.visibilityManager.onBeforeReconnect = null
      }
    }
  }, [client, performRefresh])

  // 3. Recover from mid-session webhook eviction when auto-reconnect finishes unauthenticated.
  useEffect(() => {
    if (!client) return

    const onInitialized = (wsAuthenticated?: unknown): void => {
      const isWsAuthed =
        typeof wsAuthenticated === 'boolean'
          ? wsAuthenticated
          : client.authenticated

      if (isWsAuthed || !sessionRef.current) return

      const nowMs = Date.now()
      if (nowMs - lastEvictionRecoveryAtRef.current < EVICTION_RECOVERY_COOLDOWN_MS) {
        return
      }
      lastEvictionRecoveryAtRef.current = nowMs

      void performRefresh()
        .then(async result => {
          if (result.status === 'ok' && result.session) {
            await client.setContextAndReInit({})
          }
        })
        .catch(() => {
          // Transient error; next reconnect cycle will retry.
        })
    }

    client.on(ClientEvents.INITIALIZED, onInitialized)
    return () => {
      client.off(ClientEvents.INITIALIZED, onInitialized)
    }
  }, [client, performRefresh])

  // 4. Synchronize logout and organization switches across browser tabs.
  useEffect(() => {
    if (
      broadcastChannelName === false ||
      typeof BroadcastChannel === 'undefined'
    ) {
      return
    }

    const channel = new BroadcastChannel(broadcastChannelName)
    channelRef.current = channel

    channel.onmessage = (event: MessageEvent<unknown>): void => {
      const payload = event.data
      if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
        return
      }

      const msg = payload as Partial<SyncMessage>
      if (msg.type === 'logout') {
        commitSession(null)
        if (client) void client.setContextAndReInit({})
      } else if (msg.type === 'session_updated' && isValidSyncSession(msg.session)) {
        commitSession(msg.session)
        if (client) void client.setContextAndReInit({})
      }
    }

    return () => {
      channel.close()
      if (channelRef.current === channel) {
        channelRef.current = null
      }
    }
  }, [broadcastChannelName, client, commitSession])

  const login = useCallback(
    (loginOptions?: {
      readonly returnTo?: string
      readonly organizationId?: string
      readonly screenHint?: 'sign-in' | 'sign-up'
    }): void | Promise<void> => {
      if (!native) {
        const params = new URLSearchParams()
        if (loginOptions?.returnTo) params.set('returnTo', loginOptions.returnTo)
        if (loginOptions?.organizationId) {
          params.set('organizationId', loginOptions.organizationId)
        }
        if (loginOptions?.screenHint) {
          params.set('screenHint', loginOptions.screenHint)
        }
        const query = params.toString()
        navigate(
          query ? `${basePrefix}/login?${query}` : `${basePrefix}/login`,
        )
        return
      }

      return (async () => {
        try {
          const expectedRedirect = new URL(native.redirectUri)
          if (
            !expectedRedirect.protocol ||
            expectedRedirect.username ||
            expectedRedirect.password ||
            expectedRedirect.search ||
            expectedRedirect.hash
          ) {
            throw new Error(
              'Native redirectUri must use an explicit scheme without credentials, query, or fragment',
            )
          }

          const verifier = encodeBase64Url(
            crypto.getRandomValues(new Uint8Array(32)),
          )
          const state = encodeBase64Url(
            crypto.getRandomValues(new Uint8Array(32)),
          )
          const digest = await crypto.subtle.digest(
            'SHA-256',
            new TextEncoder().encode(verifier),
          )
          const challenge = encodeBase64Url(new Uint8Array(digest))

          const params = new URLSearchParams({
            redirectUri: native.redirectUri,
            codeChallenge: challenge,
            codeChallengeMethod: 'S256',
            state,
          })
          if (loginOptions?.organizationId) {
            params.set('organizationId', loginOptions.organizationId)
          }
          if (loginOptions?.screenHint) {
            params.set('screenHint', loginOptions.screenHint)
          }

          const loginUrl = `${basePrefix}/native/login?${params.toString()}`
          const callback = await native.authenticate({
            url: loginUrl,
            callbackScheme: expectedRedirect.protocol.slice(0, -1),
          })
          const code = parseNativeCallbackCode(
            callback.url,
            expectedRedirect,
            state,
          )

          const response = await resolveFetch()(
            `${basePrefix}/native/exchange`,
            {
              method: 'POST',
              credentials: 'include',
              headers: {
                'Content-Type': 'application/json',
                Accept: 'application/json',
              },
              body: JSON.stringify({
                code,
                codeVerifier: verifier,
                redirectUri: native.redirectUri,
              }),
            },
          )

          if (!response.ok) {
            throw new Error(
              `Native WorkOS authentication exchange failed (${response.status})`,
            )
          }

          const data = (await response.json()) as WorkOSSessionEnvelope
          if (!data.authenticated || !data.session) {
            throw new Error('Native WorkOS exchange returned no session')
          }

          commitSession(data.session)
          setError(null)
          postSyncMessage({ type: 'session_updated', session: data.session })

          if (client) {
            await client.setContextAndReInit({})
          }
        } catch (err: unknown) {
          const normalized =
            err instanceof Error ? err : new Error(String(err))
          setError(normalized)
          throw normalized
        }
      })()
    },
    [
      basePrefix,
      client,
      commitSession,
      native,
      navigate,
      postSyncMessage,
      resolveFetch,
    ],
  )

  const switchOrganization = useCallback(
    async (organizationId: string): Promise<WorkOSPublicSession> => {
      const response = await resolveFetch()(
        `${basePrefix}/switch-organization`,
        {
          method: 'POST',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({ organizationId }),
        },
      )

      if (!response.ok) {
        throw new Error(`Organization switch failed (${response.status})`)
      }

      const data = (await response.json()) as WorkOSSessionEnvelope
      if (!data.authenticated || !data.session) {
        throw new Error('Organization switch returned no session')
      }

      commitSession(data.session)
      setError(null)

      if (client) {
        await client.setContextAndReInit({})
      }
      postSyncMessage({ type: 'session_updated', session: data.session })

      return data.session
    },
    [basePrefix, client, commitSession, postSyncMessage, resolveFetch],
  )

  const logout = useCallback(
    async (logoutOptions?: { readonly returnTo?: string }): Promise<void> => {
      const response = await resolveFetch()(`${basePrefix}/logout`, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(
          logoutOptions?.returnTo === undefined
            ? {}
            : { returnTo: logoutOptions.returnTo },
        ),
      })

      if (!response.ok) {
        throw new Error(`WorkOS logout failed (${response.status})`)
      }

      const data = (await response.json()) as WorkOSLogoutEnvelope

      commitSession(null)
      setError(null)
      postSyncMessage({ type: 'logout' })

      if (native) {
        await native.clearNativeSession?.()
        if (client) {
          await client.setContextAndReInit({})
        }
        return
      }

      if (data.logoutUrl && isSafeLogoutRedirectUrl(data.logoutUrl)) {
        if (client) await client.close()
        navigate(data.logoutUrl)
        return
      }

      if (client) {
        await client.setContextAndReInit({})
      }
    },
    [
      basePrefix,
      client,
      commitSession,
      native,
      navigate,
      postSyncMessage,
      resolveFetch,
    ],
  )

  const value = useMemo<UseWorkOSSessionResult>(
    () => ({
      loading,
      authenticated: session !== null,
      session,
      error,
      login,
      logout,
      switchOrganization,
      refreshSession,
    }),
    [
      error,
      loading,
      login,
      logout,
      refreshSession,
      session,
      switchOrganization,
    ],
  )

  return (
    <WorkOSSessionContext.Provider value={value}>
      {children}
    </WorkOSSessionContext.Provider>
  )
}

/**
 * Returns the active WorkOS BFF session state and auth actions.
 * Must be called within `<WorkOSProvider>`.
 */
export function useWorkOSSession(): UseWorkOSSessionResult {
  const ctx = useContext(WorkOSSessionContext)
  if (!ctx) {
    throw new Error('useWorkOSSession must be used within a WorkOSProvider')
  }
  return ctx
}
