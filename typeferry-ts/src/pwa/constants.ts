export enum ServiceWorkerMessage {
  SKIP_WAITING = 'SKIP_WAITING',
  GET_VERSION = 'GET_VERSION',
}

export enum ServiceWorkerEvent {
  WAITING = 'WAITING',
  ACTIVE = 'ACTIVE',
  UPDATE_FOUND = 'updatefound',
  STATE_CHANGE = 'statechange',
}

export enum ServiceWorkerStateValue {
  INSTALLING = 'installing',
  INSTALLED = 'installed',
  ACTIVATING = 'activating',
  ACTIVATED = 'activated',
  REDUNDANT = 'redundant',
}

export type ServiceWorkerState =
  | 'idle'
  | 'installing'
  | 'installed'
  | 'waiting'
  | 'activating'
  | 'activated'
  | 'active'
  | 'redundant'

export const DEFAULT_SHELL_CACHE_PREFIX = 'typeferry-shell-'
export const DEFAULT_RUNTIME_CACHE_NAME = 'typeferry-shell-runtime-v1'
export const DEFAULT_SERVICE_WORKER_IDLE_ACTIVATION_MS = 60_000
export const DEFAULT_SERVICE_WORKER_UPDATE_READY_EVENT =
  'typeferry:service-worker-update-ready'

export interface OfflineShellResponseOptions {
  readonly status?: number | undefined
  readonly contentType?:
    | 'text/html; charset=utf-8'
    | 'text/plain; charset=utf-8'
    | undefined
  readonly title?: string | undefined
  readonly body?: string | undefined
  readonly retryLabel?: string | undefined
}

export interface ObsoleteShellCacheOptions {
  readonly shellCachePrefix: string
  readonly activeCacheName: string
  readonly runtimeCacheName?: string | undefined
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

/**
 * Create a non-cached fallback response when a navigation misses both network and cached shell.
 */
export function createOfflineShellResponse(
  options: OfflineShellResponseOptions = {},
): Response {
  const status = options.status ?? 503
  const contentType = options.contentType ?? 'text/html; charset=utf-8'
  const rawBody =
    options.body ??
    'You are offline and this page has not been cached for offline use yet.'

  if (contentType === 'text/plain; charset=utf-8') {
    return new Response(rawBody, {
      status,
      headers: new Headers({
        'Content-Type': contentType,
        'Cache-Control': 'no-store',
      }),
    })
  }

  const title = escapeHtml(options.title ?? 'Offline')
  const body = escapeHtml(rawBody)
  const retryLabel = escapeHtml(options.retryLabel ?? 'Try again')

  const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${title}</title>
    <style>
      :root { color-scheme: light dark; }
      body {
        margin: 0;
        min-height: 100vh;
        display: grid;
        place-items: center;
        padding: 1.5rem;
        font-family: system-ui, -apple-system, sans-serif;
      }
      main {
        max-width: 26rem;
        text-align: center;
      }
      button {
        margin-top: 1rem;
        padding: 0.625rem 1.25rem;
        border-radius: 0.5rem;
        border: 1px solid currentColor;
        background: transparent;
        color: inherit;
        font: inherit;
        cursor: pointer;
      }
    </style>
  </head>
  <body>
    <main>
      <h1>${title}</h1>
      <p>${body}</p>
      <button type="button" onclick="window.location.reload()">${retryLabel}</button>
    </main>
  </body>
</html>`

  return new Response(html, {
    status,
    statusText: 'Service Unavailable',
    headers: new Headers({
      'Content-Type': contentType,
      'Cache-Control': 'no-store',
    }),
  })
}

/**
 * Return obsolete cache names owned by the shell prefix that are safe to delete during worker activation.
 */
export function getObsoleteShellCacheNames(
  cacheNames: readonly string[],
  options: ObsoleteShellCacheOptions,
): string[] {
  return cacheNames.filter(cacheName => {
    if (!cacheName.startsWith(options.shellCachePrefix)) {
      return false
    }

    if (cacheName === options.activeCacheName) {
      return false
    }

    if (
      options.runtimeCacheName &&
      cacheName === options.runtimeCacheName
    ) {
      return false
    }

    return true
  })
}
