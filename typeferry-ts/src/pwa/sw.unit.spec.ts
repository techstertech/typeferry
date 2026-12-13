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
})
