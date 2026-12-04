/**
 * Explicit backend locations for clients running outside their server origin.
 * Paths remain owned by the protocol and application, not by these origins.
 */
export interface BackendOrigins {
  httpOrigin: string
  webSocketOrigin?: string
}

/**
 * Explicit backend configuration accepted by `ClientOptions.backend`.
 *
 * Passing an HTTP(S) origin string is equivalent to `{ httpOrigin }` and
 * infers the corresponding WS(S) origin automatically.
 */
export type BackendOption = string | BackendOrigins

interface BuildTimeApplicationRuntime {
  readonly backendOrigin?: unknown
}

declare const __TYPEFERRY_RUNTIME__: BuildTimeApplicationRuntime | undefined

const HTTP_PROTOCOLS = ['http:', 'https:'] as const
const WEBSOCKET_PROTOCOLS = ['ws:', 'wss:'] as const

const HTTP_ORIGIN_ERROR =
  'HTTP backend must be an HTTP(S) origin without path, query, fragment, or credentials'
const WEBSOCKET_ORIGIN_ERROR =
  'WebSocket backend must be a WS(S) origin without path, query, fragment, or credentials (omit webSocketOrigin to infer it from httpOrigin)'

function validateOrigin(
  value: string,
  protocols: readonly string[],
  message: string,
): URL {
  let url: URL

  try {
    url = new URL(value)
  } catch {
    throw new Error(message)
  }

  if (
    !protocols.includes(url.protocol) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    throw new Error(message)
  }

  return url
}

/**
 * Validates explicit origins without including potentially secret input in errors.
 * The WebSocket origin defaults to the HTTP host with the corresponding scheme.
 */
export function resolveBackendOrigins(
  backend: BackendOption,
): Required<BackendOrigins> {
  const normalized: BackendOrigins =
    typeof backend === 'string' ? { httpOrigin: backend } : backend

  const http = validateOrigin(
    normalized.httpOrigin,
    HTTP_PROTOCOLS,
    HTTP_ORIGIN_ERROR,
  )
  const inferredSocket = new URL(http)

  inferredSocket.protocol = http.protocol === 'https:' ? 'wss:' : 'ws:'

  const socket = validateOrigin(
    normalized.webSocketOrigin ?? inferredSocket.origin,
    WEBSOCKET_PROTOCOLS,
    WEBSOCKET_ORIGIN_ERROR,
  )

  return { httpOrigin: http.origin, webSocketOrigin: socket.origin }
}

/**
 * Resolves the default backend origin for browser and packaged native builds
 * when the caller omits explicit connection options (`backend`, `host`,
 * `port`, `httpPort`, and `secure`).
 *
 * Prefers build-time native runtime metadata (`__TYPEFERRY_RUNTIME__.backendOrigin`),
 * then falls back to `window.location.origin` for `http:` and `https:` pages.
 * Returns `undefined` in Node.js, SSR, or non-HTTP(S) contexts so legacy
 * `localhost` defaults remain intact.
 */
export function resolveDefaultBrowserBackend():
  | Required<BackendOrigins>
  | undefined {
  if (
    typeof __TYPEFERRY_RUNTIME__ !== 'undefined' &&
    typeof __TYPEFERRY_RUNTIME__.backendOrigin === 'string' &&
    __TYPEFERRY_RUNTIME__.backendOrigin.length > 0
  ) {
    return resolveBackendOrigins(__TYPEFERRY_RUNTIME__.backendOrigin)
  }

  if (typeof window === 'undefined' || !window.location) {
    return undefined
  }

  const { protocol, origin } = window.location

  if (
    (protocol === 'http:' || protocol === 'https:') &&
    typeof origin === 'string' &&
    origin.length > 0 &&
    origin !== 'null'
  ) {
    return resolveBackendOrigins(origin)
  }

  return undefined
}

/**
 * Fetch-compatible request boundary that native hosts can implement privately.
 */
export type HttpFetch = (
  url: string,
  options?: RequestInit,
) => Promise<Response>
