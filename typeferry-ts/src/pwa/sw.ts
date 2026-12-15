import {
  createOfflineShellResponse,
  DEFAULT_RUNTIME_CACHE_NAME,
  DEFAULT_SHELL_CACHE_PREFIX,
  getObsoleteShellCacheNames,
  ServiceWorkerMessage,
  type OfflineShellResponseOptions,
} from './constants'

export interface ServiceWorkerCacheStorageLike {
  readonly open: (cacheName: string) => Promise<Cache>
  readonly keys: () => Promise<string[]>
  readonly delete: (cacheName: string) => Promise<boolean>
  readonly match: (
    request: RequestInfo | URL,
    options?: MultiCacheQueryOptions,
  ) => Promise<Response | undefined>
}

export interface ExtendableEventLike {
  readonly waitUntil: (promise: Promise<unknown>) => void
}

export interface FetchEventLike extends ExtendableEventLike {
  readonly request: Request
  readonly respondWith: (response: Response | Promise<Response>) => void
}

export interface MessageEventLike extends ExtendableEventLike {
  readonly data: unknown
  readonly ports?: readonly MessagePort[]
}

export interface PushEventLike extends ExtendableEventLike {
  readonly data?: {
    readonly json: () => unknown
    readonly text: () => string
  } | null
}

export interface NotificationClickEventLike extends ExtendableEventLike {
  readonly notification: {
    readonly data?: unknown
    readonly close: () => void
  }
}

export interface ServiceWorkerClientLike {
  readonly url: string
  readonly focused?: boolean
  readonly focus?: () => Promise<ServiceWorkerClientLike>
}

export interface ServiceWorkerClientsLike {
  readonly claim: () => Promise<void>
  readonly matchAll: (options?: {
    readonly type?: 'window' | 'worker' | 'sharedworker' | 'all'
    readonly includeUncontrolled?: boolean
  }) => Promise<readonly ServiceWorkerClientLike[]>
  readonly openWindow: (
    url: string | URL,
  ) => Promise<ServiceWorkerClientLike | null>
}

export interface ServiceWorkerGlobalScopeLike {
  readonly caches: ServiceWorkerCacheStorageLike
  readonly clients: ServiceWorkerClientsLike
  readonly location: { readonly origin: string }
  readonly registration: ServiceWorkerRegistration
  readonly skipWaiting: () => Promise<void>
  readonly fetch: typeof fetch
  readonly addEventListener: (
    type: string,
    listener: (event: never) => void,
  ) => void
}

export type NavigationStrategy = 'network-first' | 'cache-first'

export interface ServiceWorkerRuntimeOptions {
  readonly revision: string
  readonly cacheName?: string | undefined
  readonly shellCachePrefix?: string | undefined
  readonly runtimeCacheName?: string | undefined
  readonly warmUrls?: readonly string[] | undefined
  readonly warmCacheConcurrency?: number | undefined
  readonly warmPhase?: 'activate' | 'install' | undefined
  readonly warmFailOnError?: boolean | undefined
  readonly warmFetchCacheMode?: RequestCache | undefined
  readonly offlineShellPath?: string | undefined
  readonly navigationStrategy?: NavigationStrategy | undefined
  readonly staleWhileRevalidateFallback?: boolean | undefined
  readonly serviceWorkerPath?: string | undefined
  readonly skipCachedPrefixes?: readonly string[] | undefined
  readonly recoveryPath?: string | undefined
  readonly recoveryHtml?: string | undefined
  readonly handleRecoveryInWorker?: boolean | undefined
  readonly networkBypassPrefixes?: readonly string[] | undefined
  readonly networkBypassSubstrings?: readonly string[] | undefined
  readonly cacheFirstPrefixes?: readonly string[] | undefined
  readonly cacheFirstPaths?: readonly string[] | undefined
  readonly cacheFirstPatterns?: readonly RegExp[] | undefined
  readonly offlineFallback?: OfflineShellResponseOptions | undefined
  readonly skipWaitingOnFirstInstall?: boolean | undefined
  readonly onPush?:
    | ((
        event: PushEventLike,
        scope: ServiceWorkerGlobalScopeLike,
      ) => Promise<void> | void)
    | undefined
  readonly onNotificationClick?:
    | ((
        event: NotificationClickEventLike,
        scope: ServiceWorkerGlobalScopeLike,
      ) => Promise<void> | void)
    | undefined
}

export interface WarmShellCacheOptions {
  readonly concurrency?: number | undefined
  readonly offlineShellPath?: string | undefined
  readonly skipCachedPrefixes?: readonly string[] | undefined
  readonly failOnError?: boolean | undefined
  readonly fetchCacheMode?: RequestCache | undefined
}

const DEFAULT_NETWORK_BYPASS_PREFIXES = [
  '/api/',
  '/__h',
  '/.well-known/',
] as const
const DEFAULT_CACHE_FIRST_PREFIXES = ['/assets/'] as const
const DEFAULT_CACHE_FIRST_PATHS = [
  '/manifest.webmanifest',
  '/favicon.ico',
] as const

const DEFAULT_RECOVERY_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Recovering Application</title>
  </head>
  <body>
    <p>Clearing cached application files and reloading...</p>
    <script>window.location.replace('/')</script>
  </body>
</html>`

const NON_CACHEABLE_DIRECTIVES = /\b(?:no-store|private)\b/i

function isCacheableResponse(response: Response, request?: Request): boolean {
  if (!response.ok || response.status !== 200) {
    return false
  }
  if (request?.headers?.has?.('authorization')) {
    return false
  }
  if (response.headers?.has?.('set-cookie')) {
    return false
  }
  const cacheControl = response.headers?.get?.('cache-control')
  if (cacheControl && NON_CACHEABLE_DIRECTIVES.test(cacheControl)) {
    return false
  }
  return true
}

/**
 * Warm shell URLs into a cache with bounded concurrency, skipping already-cached hashed assets and unexpected HTML responses.
 */
export async function warmShellCache(
  cache: Pick<Cache, 'match' | 'put'>,
  urls: readonly string[],
  fetchFn: typeof fetch,
  optionsOrConcurrency: number | WarmShellCacheOptions = 4,
): Promise<void> {
  if (urls.length === 0) {
    return
  }

  const normalizedOptions: WarmShellCacheOptions =
    typeof optionsOrConcurrency === 'number'
      ? { concurrency: optionsOrConcurrency }
      : optionsOrConcurrency

  const concurrency = normalizedOptions.concurrency ?? 4
  const offlineShellPath = normalizedOptions.offlineShellPath ?? '/index.html'
  const skipCachedPrefixes = normalizedOptions.skipCachedPrefixes ?? [
    '/assets/',
  ]
  const failOnError = normalizedOptions.failOnError ?? false
  const fetchCacheMode = normalizedOptions.fetchCacheMode ?? 'no-store'

  const uniqueUrls = Array.from(new Set(urls))
  const workerCount = Math.max(1, Math.min(concurrency, uniqueUrls.length))
  let nextIndex = 0

  async function warmSingle(url: string): Promise<void> {
    if (skipCachedPrefixes.some(prefix => url.startsWith(prefix))) {
      const existing = await cache.match(url)
      if (existing) {
        return
      }
    }

    const response = await fetchFn(url, { cache: fetchCacheMode })
    if (!isCacheableResponse(response)) {
      if (failOnError) {
        throw new Error(`Failed to pre-cache ${url}: HTTP ${response.status}`)
      }
      return
    }

    const contentType = response.headers.get('content-type') ?? ''
    const isAllowedHtmlUrl = url === offlineShellPath || url === '/'
    if (!isAllowedHtmlUrl && contentType.includes('text/html')) {
      if (failOnError) {
        throw new Error(`Unexpected HTML response while pre-caching ${url}`)
      }
      return
    }

    await cache.put(url, response.clone())
  }

  async function runWorker(): Promise<void> {
    while (nextIndex < uniqueUrls.length) {
      const url = uniqueUrls[nextIndex]
      nextIndex += 1
      if (!url) {
        continue
      }

      try {
        await warmSingle(url)
      } catch (error) {
        if (failOnError) {
          throw error
        }
        // Individual pre-cache failures must not block service worker lifecycle.
      }
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()))
}

/**
 * Delete every cache belonging to the shell prefix or runtime cache name.
 */
export async function clearAllShellCaches(
  cachesStorage: Pick<ServiceWorkerCacheStorageLike, 'keys' | 'delete'>,
  options: {
    readonly shellCachePrefix: string
    readonly runtimeCacheName: string
  },
): Promise<void> {
  const keys = await cachesStorage.keys()
  const owned = keys.filter(
    key =>
      key.startsWith(options.shellCachePrefix) ||
      key === options.runtimeCacheName,
  )

  await Promise.all(owned.map(key => cachesStorage.delete(key)))
}

/**
 * Create pure event handlers implementing an opt-in offline-capable PWA service worker lifecycle.
 */
export function createServiceWorkerHandlers(
  scope: ServiceWorkerGlobalScopeLike,
  options: ServiceWorkerRuntimeOptions,
) {
  const shellCachePrefix =
    options.shellCachePrefix ?? DEFAULT_SHELL_CACHE_PREFIX
  const runtimeCacheName =
    options.cacheName ?? options.runtimeCacheName ?? DEFAULT_RUNTIME_CACHE_NAME
  const activeCacheName =
    options.cacheName ?? `${shellCachePrefix}${options.revision}`
  const warmPhase = options.warmPhase ?? 'activate'
  const offlineShellPath = options.offlineShellPath ?? '/index.html'
  const navigationStrategy = options.navigationStrategy ?? 'network-first'
  const staleWhileRevalidateFallback =
    options.staleWhileRevalidateFallback ?? false
  const serviceWorkerPath = options.serviceWorkerPath ?? '/sw.js'
  const warmUrls = options.warmUrls ?? [offlineShellPath]
  const warmConcurrency = options.warmCacheConcurrency ?? 4
  const warmFailOnError = options.warmFailOnError ?? false
  const warmFetchCacheMode = options.warmFetchCacheMode ?? 'no-store'
  const skipCachedPrefixes = options.skipCachedPrefixes ?? ['/assets/']
  const networkBypassPrefixes =
    options.networkBypassPrefixes ?? DEFAULT_NETWORK_BYPASS_PREFIXES
  const networkBypassSubstrings = options.networkBypassSubstrings ?? []
  const cacheFirstPrefixes =
    options.cacheFirstPrefixes ?? DEFAULT_CACHE_FIRST_PREFIXES
  const cacheFirstPaths = new Set(
    options.cacheFirstPaths ?? DEFAULT_CACHE_FIRST_PATHS,
  )
  const cacheFirstPatterns = options.cacheFirstPatterns ?? []
  const recoveryPath = options.recoveryPath
  const recoveryHtml = options.recoveryHtml ?? DEFAULT_RECOVERY_HTML
  const handleRecoveryInWorker = options.handleRecoveryInWorker ?? false
  const skipWaitingOnFirstInstall = options.skipWaitingOnFirstInstall ?? false

  async function runWarmCache(): Promise<void> {
    if (warmUrls.length === 0) {
      return
    }

    const cache = await scope.caches.open(activeCacheName)
    await warmShellCache(cache, warmUrls, scope.fetch, {
      concurrency: warmConcurrency,
      offlineShellPath,
      skipCachedPrefixes,
      failOnError: warmFailOnError,
      fetchCacheMode: warmFetchCacheMode,
    })
  }

  function handleInstall(event: ExtendableEventLike): void {
    event.waitUntil(
      (async () => {
        if (warmPhase === 'install') {
          await runWarmCache()
        }

        if (skipWaitingOnFirstInstall && !scope.registration.active) {
          await scope.skipWaiting()
        }
      })(),
    )
  }

  function handleActivate(event: ExtendableEventLike): void {
    event.waitUntil(
      (async () => {
        const deleteObsolete = async (): Promise<void> => {
          const keys = await scope.caches.keys()
          const obsolete = getObsoleteShellCacheNames(keys, {
            shellCachePrefix,
            activeCacheName,
            runtimeCacheName,
          })
          await Promise.all(obsolete.map(key => scope.caches.delete(key)))
        }

        await Promise.all([
          deleteObsolete(),
          warmPhase === 'activate' ? runWarmCache() : Promise.resolve(),
          scope.clients.claim(),
        ])
      })(),
    )
  }

  function isCacheFirstAsset(pathname: string): boolean {
    if (cacheFirstPaths.has(pathname)) {
      return true
    }

    if (cacheFirstPrefixes.some(prefix => pathname.startsWith(prefix))) {
      return true
    }

    return cacheFirstPatterns.some(pattern => {
      pattern.lastIndex = 0
      return pattern.test(pathname)
    })
  }

  async function matchCachedShell(): Promise<Response> {
    const activeCache = await scope.caches.open(activeCacheName)
    const fromShell =
      (await activeCache.match(
        new URL(offlineShellPath, scope.location.origin),
      )) ??
      (await activeCache.match(offlineShellPath)) ??
      (await activeCache.match('/'))
    if (fromShell) {
      return fromShell
    }

    const fromAnyCache =
      (await scope.caches.match(offlineShellPath)) ??
      (await scope.caches.match('/'))
    if (fromAnyCache) {
      return fromAnyCache
    }

    return createOfflineShellResponse(options.offlineFallback)
  }

  function matchesPathPrefix(pathname: string, prefix: string): boolean {
    if (prefix.endsWith('/')) {
      return pathname.startsWith(prefix)
    }

    return pathname === prefix || pathname.startsWith(`${prefix}/`)
  }

  async function putShellResponse(response: Response): Promise<void> {
    const cache = await scope.caches.open(activeCacheName)
    await cache
      .put(new URL(offlineShellPath, scope.location.origin), response.clone())
      .catch(() => {})
  }

  async function refreshNavigationFromNetwork(
    request: Request,
  ): Promise<Response> {
    const response = await scope.fetch(request)
    const contentType = (response.headers?.get?.('content-type') ?? '').toLowerCase()
    if (
      isCacheableResponse(response, request) &&
      contentType.includes('text/html')
    ) {
      await putShellResponse(response)
    }
    return response
  }

  async function handleNavigationRequest(
    request: Request,
    event: FetchEventLike,
  ): Promise<Response> {
    if (navigationStrategy === 'cache-first') {
      const activeCache = await scope.caches.open(activeCacheName)
      const cached =
        (await activeCache.match(
          new URL(offlineShellPath, scope.location.origin),
        )) ??
        (await activeCache.match(offlineShellPath)) ??
        (await activeCache.match('/')) ??
        (await activeCache.match(request))

      if (cached) {
        if (staleWhileRevalidateFallback) {
          event.waitUntil?.(
            refreshNavigationFromNetwork(request).catch(() => undefined),
          )
        }
        return cached
      }
    }

    try {
      return await refreshNavigationFromNetwork(request)
    } catch {
      return matchCachedShell()
    }
  }

  async function handleStaleWhileRevalidateRequest(
    request: Request,
    event: FetchEventLike,
  ): Promise<Response> {
    const runtimeCache = await scope.caches.open(runtimeCacheName)
    const cached =
      (await runtimeCache.match(request)) ?? (await scope.caches.match(request))

    const refresh = (async () => {
      const response = await scope.fetch(request)
      const contentType = (response.headers?.get?.('content-type') ?? '').toLowerCase()
      if (
        isCacheableResponse(response, request) &&
        !contentType.includes('text/html')
      ) {
        await runtimeCache
          .put(new URL(request.url), response.clone())
          .catch(() => {})
      }
      return response
    })()

    if (cached) {
      event.waitUntil?.(refresh.catch(() => undefined))
      return cached
    }

    return refresh
  }

  async function handleCacheFirstRequest(request: Request): Promise<Response> {
    const runtimeCache = await scope.caches.open(runtimeCacheName)
    const cached =
      (await runtimeCache.match(request)) ?? (await scope.caches.match(request))
    if (cached) {
      return cached
    }

    const response = await scope.fetch(request)
    const contentType = (response.headers?.get?.('content-type') ?? '').toLowerCase()
    if (
      isCacheableResponse(response, request) &&
      !contentType.includes('text/html')
    ) {
      await runtimeCache
        .put(new URL(request.url), response.clone())
        .catch(() => {})
    }

    return response
  }

  function handleFetch(event: FetchEventLike): void {
    const { request } = event
    if (request.method !== 'GET') {
      return
    }

    const url = new URL(request.url)
    if (url.origin !== scope.location.origin) {
      return
    }

    if (url.pathname === serviceWorkerPath) {
      return
    }

    if (request.headers?.has?.('authorization')) {
      return
    }

    if (recoveryPath && url.pathname === recoveryPath) {
      if (!handleRecoveryInWorker) {
        return
      }

      event.respondWith(
        (async () => {
          await clearAllShellCaches(scope.caches, {
            shellCachePrefix,
            runtimeCacheName,
          })
          await scope.registration.unregister().catch(() => false)

          return new Response(recoveryHtml, {
            status: 200,
            headers: new Headers({
              'Content-Type': 'text/html; charset=utf-8',
              'Cache-Control': 'no-store',
              'Clear-Site-Data': '"cache"',
            }),
          })
        })(),
      )
      return
    }

    if (
      networkBypassPrefixes.some(prefix =>
        matchesPathPrefix(url.pathname, prefix),
      ) ||
      networkBypassSubstrings.some(fragment => url.pathname.includes(fragment))
    ) {
      return
    }

    if (request.mode === 'navigate') {
      event.respondWith(handleNavigationRequest(request, event))
      return
    }

    if (isCacheFirstAsset(url.pathname)) {
      event.respondWith(handleCacheFirstRequest(request))
      return
    }

    if (staleWhileRevalidateFallback) {
      event.respondWith(handleStaleWhileRevalidateRequest(request, event))
    }
  }

  function handleMessage(event: MessageEventLike): void {
    const data = event.data as
      | { readonly type?: string }
      | null
      | undefined

    if (data?.type === ServiceWorkerMessage.SKIP_WAITING) {
      event.waitUntil(scope.skipWaiting())
      return
    }

    if (data?.type === ServiceWorkerMessage.GET_VERSION) {
      event.ports?.[0]?.postMessage({ revision: options.revision })
    }
  }

  function handlePush(event: PushEventLike): void {
    if (options.onPush) {
      event.waitUntil(Promise.resolve(options.onPush(event, scope)))
    }
  }

  function handleNotificationClick(event: NotificationClickEventLike): void {
    if (options.onNotificationClick) {
      event.waitUntil(
        Promise.resolve(options.onNotificationClick(event, scope)),
      )
    }
  }

  return {
    activeCacheName,
    shellCachePrefix,
    runtimeCacheName,
    handleInstall,
    handleActivate,
    handleFetch,
    handleMessage,
    handlePush,
    handleNotificationClick,
  }
}

/**
 * Attach TypeFerry's opt-in PWA service worker runtime handlers to the active worker global scope.
 */
export function installServiceWorkerRuntime(
  options: ServiceWorkerRuntimeOptions,
  scope: ServiceWorkerGlobalScopeLike = (typeof self !== 'undefined'
    ? self
    : globalThis) as unknown as ServiceWorkerGlobalScopeLike,
) {
  const handlers = createServiceWorkerHandlers(scope, options)

  scope.addEventListener('install', handlers.handleInstall)
  scope.addEventListener('activate', handlers.handleActivate)
  scope.addEventListener('fetch', handlers.handleFetch)
  scope.addEventListener('message', handlers.handleMessage)

  if (options.onPush) {
    scope.addEventListener('push', handlers.handlePush)
  }

  if (options.onNotificationClick) {
    scope.addEventListener(
      'notificationclick',
      handlers.handleNotificationClick,
    )
  }

  return handlers
}
