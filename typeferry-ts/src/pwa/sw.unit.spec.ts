import { describe, expect, it, vi } from 'vitest'

import {
  createOfflineShellResponse,
  getObsoleteShellCacheNames,
  ServiceWorkerMessage,
} from './constants'
import {
  createServiceWorkerHandlers,
  type ExtendableEventLike,
  type FetchEventLike,
  type MessageEventLike,
  type ServiceWorkerGlobalScopeLike,
  warmShellCache,
} from './sw'

function createMemoryCaches() {
  const stores = new Map<string, Map<string, Response>>()

  function getOrCreateStore(name: string) {
    let store = stores.get(name)
    if (!store) {
      store = new Map<string, Response>()
      stores.set(name, store)
    }
    return store
  }

  return {
    stores,
    caches: {
      async open(cacheName: string) {
        const store = getOrCreateStore(cacheName)
        return {
          async put(request: RequestInfo | URL, response: Response) {
            const key =
              typeof request === 'string'
                ? request
                : request instanceof URL
                  ? request.pathname
                  : new URL(request.url).pathname
            store.set(key, response)
          },
          async match(request: RequestInfo | URL) {
            const key =
              typeof request === 'string'
                ? request
                : request instanceof URL
                  ? request.pathname
                  : new URL(request.url).pathname
            return store.get(key)
          },
        } as unknown as Cache
      },
      async keys() {
        return Array.from(stores.keys())
      },
      async delete(cacheName: string) {
        return stores.delete(cacheName)
      },
      async match(request: RequestInfo | URL) {
        const key =
          typeof request === 'string'
            ? request
            : request instanceof URL
              ? request.pathname
              : new URL(request.url).pathname
        for (const store of stores.values()) {
          const hit = store.get(key)
          if (hit) return hit
        }
        return undefined
      },
    },
  }
}

describe('pwa service worker runtime & utilities', () => {
  it('selects only obsolete caches matching the configured prefix', () => {
    expect(
      getObsoleteShellCacheNames(
        [
          'app-shell-v1',
          'app-shell-v2',
          'app-shell-runtime-v1',
          'unrelated-cache',
        ],
        {
          shellCachePrefix: 'app-shell-',
          activeCacheName: 'app-shell-v2',
          runtimeCacheName: 'app-shell-runtime-v1',
        },
      ),
    ).toEqual(['app-shell-v1'])
  })

  it('supports plain-text 504 fallback and HTML fallback responses', async () => {
    const plain = createOfflineShellResponse({
      status: 504,
      contentType: 'text/plain; charset=utf-8',
      body: 'Application is currently unavailable offline.',
    })
    expect(plain.status).toBe(504)
    expect(plain.headers.get('Content-Type')).toBe('text/plain; charset=utf-8')
    expect(await plain.text()).toBe(
      'Application is currently unavailable offline.',
    )

    const htmlResponse = createOfflineShellResponse({
      title: 'App <Offline>',
      body: 'Reconnect & reload.',
      retryLabel: 'Reload',
    })
    expect(htmlResponse.status).toBe(503)
    const html = await htmlResponse.text()
    expect(html).toContain('App &lt;Offline&gt;')
    expect(html).toContain('Reconnect &amp; reload.')
  })

  it('warms shell URLs with bounded concurrency, skipping cached assets and unexpected HTML responses', async () => {
    const { caches } = createMemoryCaches()
    const shellCache = await caches.open('app-shell-runtime-v1')
    await shellCache.put('/assets/pre-cached.js', new Response('cached'))

    let activeFetches = 0
    let maxConcurrent = 0

    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      activeFetches += 1
      maxConcurrent = Math.max(maxConcurrent, activeFetches)
      await new Promise(resolve => setTimeout(resolve, 10))
      activeFetches -= 1

      if (url === '/assets/broken.js') {
        return new Response('missing', { status: 404 })
      }
      if (url === '/assets/html-fallback.js') {
        return new Response('<html>not js</html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        })
      }
      return new Response(`body:${url}`, { status: 200 })
    }) as unknown as typeof fetch

    await warmShellCache(
      shellCache,
      [
        '/index.html',
        '/assets/pre-cached.js',
        '/assets/a.js',
        '/assets/broken.js',
        '/assets/html-fallback.js',
        '/assets/b.js',
      ],
      fetchFn,
      2,
    )

    expect(maxConcurrent).toBeLessThanOrEqual(2)
    expect(fetchFn).not.toHaveBeenCalledWith(
      '/assets/pre-cached.js',
      expect.anything(),
    )
    expect(await (await shellCache.match('/assets/a.js'))?.text()).toBe(
      'body:/assets/a.js',
    )
    expect(await shellCache.match('/assets/broken.js')).toBeUndefined()
    expect(await shellCache.match('/assets/html-fallback.js')).toBeUndefined()
  })

  it('warms on activate with single runtime cache, bypasses configured paths, and caches icon patterns', async () => {
    const memory = createMemoryCaches()
    await (await memory.caches.open('app-shell-old')).put(
      '/index.html',
      new Response('old'),
    )

    const claim = vi.fn(async () => {})
    const skipWaiting = vi.fn(async () => {})
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url
      if (url.endsWith('/index.html')) {
        return new Response('<html>fresh</html>', { status: 200 })
      }
      if (url.endsWith('/pwa-icon-192.png')) {
        return new Response('png-bytes', { status: 200 })
      }
      throw new Error('offline')
    })

    const scope: ServiceWorkerGlobalScopeLike = {
      caches: memory.caches,
      clients: {
        claim,
        matchAll: async () => [],
        openWindow: async () => null,
      },
      location: { origin: 'https://example.test' },
      registration: {
        active: null,
        unregister: vi.fn(async () => true),
      } as unknown as ServiceWorkerRegistration,
      skipWaiting,
      fetch: fetchMock as unknown as typeof fetch,
      addEventListener: vi.fn(),
    }

    const handlers = createServiceWorkerHandlers(scope, {
      revision: 'rev2',
      cacheName: 'app-shell-runtime-v1',
      shellCachePrefix: 'app-shell-',
      warmUrls: ['/index.html'],
      warmPhase: 'activate',
      networkBypassPrefixes: ['/.well-known/', '/api/', '/__h'],
      networkBypassSubstrings: ['/stream'],
      cacheFirstPatterns: [/^\/pwa-icon-[^/]+\.png$/u],
      offlineFallback: {
        status: 504,
        contentType: 'text/plain; charset=utf-8',
        body: 'Offline fallback',
      },
    })

    const waitPromises: Array<Promise<unknown>> = []
    handlers.handleInstall({
      waitUntil: p => waitPromises.push(p),
    } as ExtendableEventLike)
    await Promise.all(waitPromises.splice(0))
    expect(fetchMock).not.toHaveBeenCalled()

    handlers.handleActivate({
      waitUntil: p => waitPromises.push(p),
    } as ExtendableEventLike)
    await Promise.all(waitPromises.splice(0))

    expect(await memory.caches.keys()).not.toContain('app-shell-old')
    expect(claim).toHaveBeenCalledTimes(1)

    let streamHandled = false
    handlers.handleFetch({
      request: new Request('https://example.test/media/1/stream'),
      respondWith: () => {
        streamHandled = true
      },
      waitUntil: () => {},
    } as unknown as FetchEventLike)
    expect(streamHandled).toBe(false)

    let iconPromise: Promise<Response> | Response | undefined
    handlers.handleFetch({
      request: new Request('https://example.test/pwa-icon-192.png'),
      respondWith: (res: Promise<Response> | Response) => {
        iconPromise = res
      },
      waitUntil: () => {},
    })
    const iconResponse = await iconPromise
    expect(await iconResponse?.text()).toBe('png-bytes')

    handlers.handleMessage({
      data: { type: ServiceWorkerMessage.SKIP_WAITING },
      waitUntil: (p: Promise<unknown>) => waitPromises.push(p),
    } as MessageEventLike)
    await Promise.all(waitPromises.splice(0))
    expect(skipWaiting).toHaveBeenCalledTimes(1)
  })

  it('supports cache-first navigation, stale-while-revalidate fallback, serviceWorkerPath bypass, segment prefixes, and strict warm failures', async () => {
    const memory = createMemoryCaches()
    const cache = await memory.caches.open('app-shell-rev3')
    await cache.put(
      '/index.html',
      new Response('<html>cached shell</html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      }),
    )

    const runtimeCache = await memory.caches.open('app-runtime-v1')
    await runtimeCache.put(
      '/logo.svg',
      new Response('<svg>cached</svg>', {
        status: 200,
        headers: { 'content-type': 'image/svg+xml' },
      }),
    )

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url

      if (
        url.endsWith('/index.html') ||
        url.endsWith('/workspace') ||
        url === 'https://example.test/'
      ) {
        return new Response('<html>revalidated shell</html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        })
      }
      if (url.endsWith('/logo.svg')) {
        return new Response('<svg>fresh</svg>', {
          status: 200,
          headers: { 'content-type': 'image/svg+xml' },
        })
      }
      if (url.endsWith('/fail.js')) {
        return new Response('missing', { status: 404 })
      }
      return new Response(`ok:${init?.cache ?? 'default'}`, { status: 200 })
    })

    const scope: ServiceWorkerGlobalScopeLike = {
      caches: memory.caches,
      clients: {
        claim: vi.fn(async () => {}),
        matchAll: async () => [],
        openWindow: async () => null,
      },
      location: { origin: 'https://example.test' },
      registration: {
        active: null,
        unregister: vi.fn(async () => true),
      } as unknown as ServiceWorkerRegistration,
      skipWaiting: vi.fn(async () => {}),
      fetch: fetchMock as unknown as typeof fetch,
      addEventListener: vi.fn(),
    }

    const handlers = createServiceWorkerHandlers(scope, {
      revision: 'rev3',
      shellCachePrefix: 'app-shell-',
      runtimeCacheName: 'app-runtime-v1',
      navigationStrategy: 'cache-first',
      staleWhileRevalidateFallback: true,
      serviceWorkerPath: '/custom-sw.js',
      networkBypassPrefixes: ['/api', '/ws/'],
      warmFailOnError: true,
      warmFetchCacheMode: 'no-cache',
      warmUrls: ['/', '/assets/main.js'],
    })

    // Exact serviceWorkerPath is bypassed cleanly
    let swHandled = false
    handlers.handleFetch({
      request: new Request('https://example.test/custom-sw.js'),
      respondWith: () => {
        swHandled = true
      },
      waitUntil: () => {},
    } as unknown as FetchEventLike)
    expect(swHandled).toBe(false)

    // Segment-safe bypass does NOT skip /api-docs, DOES skip /api/users and /ws/stream
    let apiUsersHandled = false
    handlers.handleFetch({
      request: new Request('https://example.test/api/users'),
      respondWith: () => {
        apiUsersHandled = true
      },
      waitUntil: () => {},
    } as unknown as FetchEventLike)
    expect(apiUsersHandled).toBe(false)

    let apiDocsPromise: Promise<Response> | Response | undefined
    handlers.handleFetch({
      request: new Request('https://example.test/api-docs'),
      respondWith: (res: Promise<Response> | Response) => {
        apiDocsPromise = res
      },
      waitUntil: () => {},
    } as unknown as FetchEventLike)
    expect(await (await apiDocsPromise)?.text()).toBe('ok:default')

    // Cache-first navigation returns cached HTML immediately and schedules SWR refresh
    const swrPromises: Array<Promise<unknown>> = []
    let navPromise: Promise<Response> | Response | undefined
    handlers.handleFetch({
      request: {
        method: 'GET',
        mode: 'navigate',
        url: 'https://example.test/workspace',
      } as unknown as Request,
      respondWith: (res: Promise<Response> | Response) => {
        navPromise = res
      },
      waitUntil: (p: Promise<unknown>) => {
        swrPromises.push(p)
      },
    } as unknown as FetchEventLike)
    expect(await (await navPromise)?.text()).toBe('<html>cached shell</html>')
    await Promise.all(swrPromises.splice(0))
    expect(await (await cache.match('/index.html'))?.text()).toBe(
      '<html>revalidated shell</html>',
    )

    // Non-asset same-origin GET uses stale-while-revalidate when enabled
    let logoPromise: Promise<Response> | Response | undefined
    handlers.handleFetch({
      request: new Request('https://example.test/logo.svg'),
      respondWith: (res: Promise<Response> | Response) => {
        logoPromise = res
      },
      waitUntil: (p: Promise<unknown>) => {
        swrPromises.push(p)
      },
    } as unknown as FetchEventLike)
    expect(await (await logoPromise)?.text()).toBe('<svg>cached</svg>')
    await Promise.all(swrPromises.splice(0))
    expect(await (await runtimeCache.match('/logo.svg'))?.text()).toBe(
      '<svg>fresh</svg>',
    )

    // warmShellCache respects '/' as valid HTML, fetchCacheMode, and failOnError
    await expect(
      warmShellCache(cache, ['/'], fetchMock as unknown as typeof fetch, {
        failOnError: true,
        fetchCacheMode: 'no-cache',
      }),
    ).resolves.toBeUndefined()
    expect(fetchMock).toHaveBeenCalledWith('/', { cache: 'no-cache' })

    await expect(
      warmShellCache(
        cache,
        ['/assets/fail.js'],
        fetchMock as unknown as typeof fetch,
        { failOnError: true },
      ),
    ).rejects.toThrow('Failed to pre-cache /assets/fail.js: HTTP 404')
  })

  it('never caches private, no-store, Set-Cookie, Authorization, or non-HTML navigation responses', async () => {
    const memory = createMemoryCaches()
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (rawUrl.endsWith('/private.js')) {
        return new Response('secret', {
          status: 200,
          headers: { 'Cache-Control': 'private, max-age=60', 'Content-Type': 'application/javascript' },
        })
      }
      if (rawUrl.endsWith('/cookie.js')) {
        return new Response('cookie', {
          status: 200,
          headers: { 'Set-Cookie': 'sid=abc', 'Content-Type': 'application/javascript' },
        })
      }
      if (rawUrl.endsWith('/nostore.json')) {
        return new Response('{}', {
          status: 200,
          headers: { 'Cache-Control': 'no-store', 'Content-Type': 'application/json' },
        })
      }
      return new Response('{"error":"not html"}', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    })
    const handlers = createServiceWorkerHandlers(
      {
        caches: memory.caches,
        clients: { claim: vi.fn(async () => {}), matchAll: vi.fn(async () => []), openWindow: vi.fn(async () => null) },
        location: { origin: 'https://example.test' },
        registration: { unregister: vi.fn(async () => true) } as unknown as ServiceWorkerRegistration,
        skipWaiting: vi.fn(async () => {}),
        fetch: fetchMock as unknown as typeof fetch,
        addEventListener: vi.fn(),
      },
      {
        revision: 'v-sec',
        staleWhileRevalidateFallback: true,
        cacheFirstPaths: ['/private.js', '/cookie.js'],
      },
    )

    for (const path of ['/private.js', '/cookie.js', '/nostore.json']) {
      let respPromise: Promise<Response> | Response | undefined
      handlers.handleFetch({
        request: new Request(`https://example.test${path}`),
        respondWith: (r: Promise<Response> | Response) => { respPromise = r },
        waitUntil: () => {},
      } as unknown as FetchEventLike)
      await respPromise
      expect(await memory.caches.match(`https://example.test${path}`)).toBeUndefined()
    }

    // Authenticated requests must bypass SW cache completely.
    let authResponded = false
    handlers.handleFetch({
      request: new Request('https://example.test/assets/app.js', {
        headers: { Authorization: 'Bearer secret' },
      }),
      respondWith: () => { authResponded = true },
      waitUntil: () => {},
    } as unknown as FetchEventLike)
    expect(authResponded).toBe(false)

    // Navigation returning JSON instead of text/html must not overwrite offline shell.
    let navResp: Promise<Response> | Response | undefined
    handlers.handleFetch({
      request: {
        method: 'GET',
        mode: 'navigate',
        url: 'https://example.test/dashboard',
        headers: new Headers(),
      } as unknown as Request,
      respondWith: (r: Promise<Response> | Response) => { navResp = r },
      waitUntil: () => {},
    } as unknown as FetchEventLike)
    await navResp
    expect(await memory.caches.match('https://example.test/index.html')).toBeUndefined()
  })
})
