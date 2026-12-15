import type {
  ClientNode,
  ClientNodeContext,
  WebSocketHandshake,
  WebSocketHandshakeAuthenticator,
} from '../../server'
import { SocketState } from '../../server'
import { ServerEvents, TOKEN_HEADER_KEY } from '../../utils'

/** Default interval between periodic header-authenticated socket authority checks. */
export const DEFAULT_WEBSOCKET_RECHECK_INTERVAL_MS = 15_000

/** Default timeout bounding each header-authenticated socket authority lookup. */
export const DEFAULT_WEBSOCKET_LOOKUP_TIMEOUT_MS = 5_000

/** Default maximum accepted credential length during WebSocket handshakes. */
export const DEFAULT_MAX_CREDENTIAL_LENGTH = 4_096

const MAX_TIMER_DELAY_MS = 2_147_483_647
const DEFAULT_JWT_PATTERN =
  /^(?:Bearer )?[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u

/** Extracted handshake credential distinguishing header vs browser query transports. */
export interface WebSocketCredential {
  readonly token: string
  readonly native: boolean
}

/** Live session authority descriptor enforcing expiry and periodic rechecks. */
export interface WebSocketSessionAuthority {
  readonly expiresAt: number
  readonly checkedAt: number
  readonly authorize: () => Promise<boolean>
}

/** Options configuring {@link createWebSocketAuthenticator}. */
export interface WebSocketAuthenticatorOptions {
  /** Header key checked for non-browser/native bearer tokens (default: `x-api-key`). */
  readonly headerName?: string
  /** Query parameter checked for browser tokens (default: `'token'`). */
  readonly queryParam?: string
  /** Maximum credential length admitted (default: `4_096`). */
  readonly maxCredentialLength?: number
  /** Pattern required for token strings (default: JWT / `Bearer <jwt>`). */
  readonly tokenPattern?: RegExp
  /** Milliseconds between periodic authority checks for header connections (default: `15_000`). */
  readonly recheckIntervalMs?: number
  /** Maximum milliseconds allowed per authority lookup before failing closed (default: `5_000`). */
  readonly lookupTimeoutMs?: number
  /** Custom token verifier overriding `node.server.auth.call(node, { token })`. */
  readonly verify?: (
    node: ClientNode,
    token: string,
  ) => Promise<ClientNodeContext | false | null | undefined>
  /**
   * Resolves live expiry + periodic revocation authority for header-authenticated
   * connections. Return `null` to fail closed.
   */
  readonly authorizeHeaderConnection?: (params: {
    readonly node: ClientNode
    readonly token: string
    readonly context: ClientNodeContext
  }) => Promise<WebSocketSessionAuthority | null>
}

/**
 * Extracts a single non-conflicting WebSocket credential from handshake headers
 * or query parameters. Dual conflicting credentials return `null`.
 */
export function extractWebSocketCredential(
  handshake: WebSocketHandshake,
  options: Pick<
    WebSocketAuthenticatorOptions,
    'headerName' | 'maxCredentialLength' | 'queryParam' | 'tokenPattern'
  > = {},
): WebSocketCredential | null {
  const headerName = options.headerName ?? TOKEN_HEADER_KEY
  const queryParam = options.queryParam ?? 'token'
  const maxLength = options.maxCredentialLength ?? DEFAULT_MAX_CREDENTIAL_LENGTH
  const tokenPattern = options.tokenPattern ?? DEFAULT_JWT_PATTERN

  const targetHeaderLower = headerName.toLowerCase()
  let headerToken: string | undefined
  let headerMatches = 0
  for (const [key, value] of Object.entries(handshake.headers)) {
    if (key.toLowerCase() === targetHeaderLower) {
      headerMatches += 1
      headerToken = value
    }
  }
  if (headerMatches > 1) return null

  const native = headerMatches === 1
  const browser = Object.hasOwn(handshake.query, queryParam)

  if (native && browser) return null

  const token = native ? headerToken : handshake.query[queryParam]

  if (!token || token.length > maxLength || !tokenPattern.test(token)) {
    return null
  }

  return { token, native }
}

async function authorizationWithinDeadline<Result>(
  authorize: () => Promise<Result>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Result | null> {
  if (signal?.aborted) return null

  let timeout: ReturnType<typeof setTimeout> | undefined
  let abort: (() => void) | undefined

  try {
    return await Promise.race([
      Promise.resolve().then(authorize),
      new Promise<null>((resolve) => {
        abort = () => resolve(null)
        signal?.addEventListener('abort', abort, { once: true })
        timeout = setTimeout(() => resolve(null), timeoutMs)
        timeout.unref()
      }),
    ])
  } catch {
    return null
  } finally {
    if (timeout) clearTimeout(timeout)
    if (abort) signal?.removeEventListener('abort', abort)
  }
}

function enforceSocketLifetime(
  node: ClientNode,
  authority: WebSocketSessionAuthority,
  recheckIntervalMs: number,
  lookupTimeoutMs: number,
): void {
  let stopped = false
  let recheck: ReturnType<typeof setTimeout> | undefined
  const lifetime = new AbortController()

  const stop = (): void => {
    stopped = true
    lifetime.abort()
    clearTimeout(expiry)
    if (recheck) clearTimeout(recheck)
  }

  const close = (): void => {
    stop()
    node.close()
  }

  const scheduleCheck = (checkedAt: number): void => {
    const delay = Math.max(0, checkedAt + recheckIntervalMs - Date.now())
    recheck = setTimeout(() => {
      void check()
    }, delay)
    recheck.unref()
  }

  const check = async (): Promise<void> => {
    if (stopped) return
    if (node.readyState !== SocketState.OPEN) {
      stop()
      return
    }

    const checkedAt = Date.now()
    const allowed = await authorizationWithinDeadline(
      authority.authorize,
      lookupTimeoutMs,
      lifetime.signal,
    )
    if (stopped) return
    if (!allowed) {
      close()
      return
    }

    scheduleCheck(checkedAt)
  }

  const expiry = setTimeout(close, Math.max(0, authority.expiresAt - Date.now()))
  expiry.unref()

  scheduleCheck(authority.checkedAt)
  node.once(ServerEvents.DISCONNECT, stop)
}

/**
 * Creates a fail-closed `ServerOptions.ws.handshakeAuthenticator` enforcing:
 * - Single credential source (rejects dual conflicting header + query tokens).
 * - Query tokens verified through `verify` or `node.server.auth`.
 * - Header tokens bounded by lookup timeouts, exact JWT `exp` disconnect timers,
 *   and drift-anchored periodic authority rechecks.
 */
export function createWebSocketAuthenticator(
  options: WebSocketAuthenticatorOptions = {},
): WebSocketHandshakeAuthenticator {
  const recheckIntervalMs =
    options.recheckIntervalMs ?? DEFAULT_WEBSOCKET_RECHECK_INTERVAL_MS
  const lookupTimeoutMs =
    options.lookupTimeoutMs ?? DEFAULT_WEBSOCKET_LOOKUP_TIMEOUT_MS
  const verifyToken =
    options.verify ??
    (async (node: ClientNode, token: string) =>
      node.server.auth ? node.server.auth.call(node, { token }) : false)

  return async function authenticateWebSocket(
    node: ClientNode,
    handshake: WebSocketHandshake,
  ): Promise<ClientNodeContext | false> {
    const credential = extractWebSocketCredential(handshake, options)
    if (!credential) return false
    if (!options.verify && !node.server.auth) return false

    if (credential.native) {
      const authenticated = await authorizationWithinDeadline(async () => {
        const context = await verifyToken(node, credential.token)
        if (!context) return null
        if (!options.authorizeHeaderConnection) {
          return { context, authority: null }
        }

        const authority = await options.authorizeHeaderConnection({
          node,
          token: credential.token,
          context,
        })
        if (!authority) return null

        const remainingMs = authority.expiresAt - Date.now()
        if (remainingMs <= 0 || remainingMs > MAX_TIMER_DELAY_MS) {
          return null
        }

        if (!(await authority.authorize())) return null
        return { context, authority }
      }, lookupTimeoutMs)

      if (!authenticated || node.readyState !== SocketState.OPEN) {
        return false
      }

      if (authenticated.authority) {
        if (authenticated.authority.expiresAt <= Date.now()) {
          return false
        }
        enforceSocketLifetime(
          node,
          authenticated.authority,
          recheckIntervalMs,
          lookupTimeoutMs,
        )
      }

      return authenticated.context
    }

    try {
      return (await verifyToken(node, credential.token)) || false
    } catch {
      return false
    }
  }
}
