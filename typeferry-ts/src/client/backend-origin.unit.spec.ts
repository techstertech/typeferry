import { afterEach, describe, expect, it, vi } from 'vitest'

import { Client } from './client'
import { ClientHttp } from './client-http'
import { ClientSocket } from './client-socket'
import {
  resolveBackendOrigins,
  resolveDefaultBrowserBackend,
} from './backend-origin'

const backend = { httpOrigin: 'https://api.example.test:8443/' }

function mockClient(): Client {
  return {
    options: { host: 'localhost', port: 8002, httpPort: undefined, backend },
    context: {},
    uuid: 'origin-test',
    emit: vi.fn(),
    logger: { method: vi.fn() },
  } as unknown as Client
}

const createdClients: Client[] = []

class StubWebSocket {
  static readonly OPEN = 1
  static readonly CLOSED = 3

  readyState = StubWebSocket.OPEN
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onclose: (() => void) | null = null
  onerror: ((event: unknown) => void) | null = null

  readonly url: string

  constructor(url: string) {
    this.url = url
  }

  send(): void {}

  close(): void {
    this.readyState = StubWebSocket.CLOSED
  }
}

function stubBrowserLocation(location: { protocol: string; origin: string }): void {
  vi.stubGlobal('window', {
    location,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })
  vi.stubGlobal('document', {
    visibilityState: 'visible',
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })
}

function trackClient(client: Client): Client {
  createdClients.push(client)
  return client
}

function createIsolatedClient(
  options?: ConstructorParameters<typeof Client>[0],
): Client {
  vi.stubGlobal('WebSocket', StubWebSocket)
  return trackClient(new Client(options))
}

afterEach(async () => {
  await Promise.all(
    createdClients.splice(0).map(client => client.close().catch(() => undefined)),
  )
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('explicit backend origins', () => {
  it('infers WebSocket origin and normalizes a trailing slash', () => {
    expect(resolveBackendOrigins(backend)).toEqual({
      httpOrigin: 'https://api.example.test:8443',
      webSocketOrigin: 'wss://api.example.test:8443',
    })
  })

  it('accepts an HTTP(S) origin string shorthand', () => {
    expect(resolveBackendOrigins('https://app.example.test/')).toEqual({
      httpOrigin: 'https://app.example.test',
      webSocketOrigin: 'wss://app.example.test',
    })

    expect(resolveBackendOrigins('http://localhost:8000')).toEqual({
      httpOrigin: 'http://localhost:8000',
      webSocketOrigin: 'ws://localhost:8000',
    })
  })

  it('accepts a separately deployed WebSocket origin', () => {
    expect(
      resolveBackendOrigins({
        httpOrigin: 'http://localhost:8000',
        webSocketOrigin: 'ws://localhost:8002',
      }),
    ).toEqual({
      httpOrigin: 'http://localhost:8000',
      webSocketOrigin: 'ws://localhost:8002',
    })
  })

  it.each([
    'capacitor://localhost',
    'https://user:secret@example.test',
    'https://example.test/path',
    'https://example.test/?key=secret',
    'https://example.test/#fragment',
    '/relative',
  ])('rejects an unsafe or non-origin HTTP URL: %s', httpOrigin => {
    expect(() => resolveBackendOrigins({ httpOrigin })).toThrow(
      'HTTP backend must be an HTTP(S) origin',
    )
    expect(() => resolveBackendOrigins(httpOrigin)).toThrow(
      'HTTP backend must be an HTTP(S) origin',
    )
  })

  it.each([
    'https://example.test',
    'wsss://app.example.test',
    'wss://example.test/socket',
    'wss://user:secret@example.test',
  ])('rejects a non-origin WebSocket URL with inference hint: %s', webSocketOrigin => {
    expect(() =>
      resolveBackendOrigins({ ...backend, webSocketOrigin }),
    ).toThrow(
      'WebSocket backend must be a WS(S) origin without path, query, fragment, or credentials (omit webSocketOrigin to infer it from httpOrigin)',
    )
  })

  it('uses explicit HTTP and WS origins ahead of legacy host/port options', () => {
    const client = mockClient()

    expect(new ClientHttp(client).uri).toBe('https://api.example.test:8443/__h')
    expect(new ClientSocket(client).uri).toBe('wss://api.example.test:8443')
  })

  it('uses string shorthand backend in ClientHttp and ClientSocket', () => {
    const client = createIsolatedClient({
      backend: 'https://app.example.test',
    })

    expect(client.clientHttp.uri).toBe('https://app.example.test/__h')
    expect(client.clientSocket.uri).toBe('wss://app.example.test')
  })

  it('uses an injected HTTP transport for cookie-bearing RPC', async () => {
    const client = mockClient()
    const httpFetch = vi
      .fn()
      .mockResolvedValue(new Response('{"type":"result","result":true}'))
    client.options.httpFetch = httpFetch
    const resolve = vi.fn()
    const reject = vi.fn()

    await new ClientHttp(client).request(
      { method: 'auth.refresh' },
      resolve,
      reject,
    )

    expect(httpFetch).toHaveBeenCalledWith(
      'https://api.example.test:8443/__h',
      expect.objectContaining({ method: 'POST', credentials: 'include' }),
    )
    expect(resolve).toHaveBeenCalledWith(true)
    expect(reject).not.toHaveBeenCalled()
  })
})

describe('browser default origin detection', () => {
  it('defaults Client to window.location.origin on HTTPS browser pages', () => {
    stubBrowserLocation({
      protocol: 'https:',
      origin: 'https://app.example.test',
    })

    const client = createIsolatedClient()

    expect(client.clientHttp.uri).toBe('https://app.example.test/__h')
    expect(client.clientSocket.uri).toBe('wss://app.example.test')
  })

  it('defaults Client to window.location.origin on HTTP development pages', () => {
    stubBrowserLocation({
      protocol: 'http:',
      origin: 'http://localhost:8000',
    })

    const client = createIsolatedClient({
      backend: undefined,
      allowedContextKeys: ['token'],
    })

    expect(client.clientHttp.uri).toBe('http://localhost:8000/__h')
    expect(client.clientSocket.uri).toBe('ws://localhost:8000')
  })

  it('prefers __TYPEFERRY_RUNTIME__.backendOrigin in packaged native builds', () => {
    vi.stubGlobal('__TYPEFERRY_RUNTIME__', {
      target: 'ios',
      backendOrigin: 'https://api.example.test',
    })
    stubBrowserLocation({
      protocol: 'capacitor:',
      origin: 'capacitor://localhost',
    })

    expect(resolveDefaultBrowserBackend()).toEqual({
      httpOrigin: 'https://api.example.test',
      webSocketOrigin: 'wss://api.example.test',
    })

    const client = createIsolatedClient()

    expect(client.clientHttp.uri).toBe('https://api.example.test/__h')
    expect(client.clientSocket.uri).toBe('wss://api.example.test')
  })

  it('falls back to localhost in Node/SSR and non-HTTP browser schemes', () => {
    expect(resolveDefaultBrowserBackend()).toBeUndefined()

    const nodeClient = createIsolatedClient()

    expect(nodeClient.clientHttp.uri).toBe('http://localhost/__h')
    expect(nodeClient.clientSocket.uri).toBe('ws://localhost')

    stubBrowserLocation({
      protocol: 'file:',
      origin: 'null',
    })

    expect(resolveDefaultBrowserBackend()).toBeUndefined()

    stubBrowserLocation({
      protocol: 'https:',
      origin: 'null',
    })

    expect(resolveDefaultBrowserBackend()).toBeUndefined()
  })

  it('rejects dangerous schemes and never echoes embedded credentials in errors', () => {
    for (const bad of [
      'javascript:alert(1)',
      'data:text/html,hi',
      'file:///etc/passwd',
      'https://user:super-secret-pass@example.test',
    ]) {
      let caught: Error | undefined
      try {
        resolveBackendOrigins(bad)
      } catch (error) {
        caught = error as Error
      }
      expect(caught, bad).toBeInstanceOf(Error)
      expect(caught?.message).not.toContain('super-secret-pass')
    }
  })

  it('preserves explicit host, port, secure, or httpPort options over browser origin', () => {
    stubBrowserLocation({
      protocol: 'https:',
      origin: 'https://app.example.test',
    })

    const explicitHost = createIsolatedClient({
      host: 'api.internal',
      port: 8002,
    })

    expect(explicitHost.clientHttp.uri).toBe('http://api.internal:8002/__h')
    expect(explicitHost.clientSocket.uri).toBe('ws://api.internal:8002')

    const explicitPort = createIsolatedClient({ port: 8002 })

    expect(explicitPort.clientHttp.uri).toBe('http://localhost:8002/__h')
    expect(explicitPort.clientSocket.uri).toBe('ws://localhost:8002')
  })
})
