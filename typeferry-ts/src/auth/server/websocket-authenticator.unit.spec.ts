import EventEmitter2 from '../../utils/event-emitter'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  SocketState,
  type ClientNode,
  type ClientNodeContext,
  type WebSocketHandshake,
} from '../../server'
import { TOKEN_HEADER_KEY } from '../../utils'
import {
  createWebSocketAuthenticator,
  extractWebSocketCredential,
} from './websocket-authenticator'

function createFakeNode(
  readyState: number = SocketState.OPEN,
): ClientNode & {
  closeCalls: number
  emitDisconnect: () => void
} {
  const emitter = new EventEmitter2()
  const node = {
    readyState,
    closeCalls: 0,
    server: {
      auth: undefined,
    },
    close: () => {
      node.closeCalls += 1
      node.readyState = SocketState.CLOSED
    },
    once: emitter.once.bind(emitter),
    emitDisconnect: () => {
      emitter.emit('disconnect')
    },
  }
  return node as unknown as ClientNode & {
    closeCalls: number
    emitDisconnect: () => void
  }
}

function handshakeWith(
  overrides: Partial<WebSocketHandshake> = {},
): WebSocketHandshake {
  return {
    path: '/typeferry-ws',
    headers: {},
    query: {},
    ...overrides,
  }
}

describe('extractWebSocketCredential', () => {
  const sampleJwt = 'aaa.bbb.ccc'

  it('extracts header tokens and query tokens separately while rejecting dual credentials', () => {
    expect(
      extractWebSocketCredential(
        handshakeWith({ headers: { [TOKEN_HEADER_KEY]: sampleJwt } }),
      ),
    ).toEqual({ token: sampleJwt, native: true })

    expect(
      extractWebSocketCredential(
        handshakeWith({ query: { token: `Bearer ${sampleJwt}` } }),
      ),
    ).toEqual({ token: `Bearer ${sampleJwt}`, native: false })

    expect(
      extractWebSocketCredential(
        handshakeWith({
          headers: { [TOKEN_HEADER_KEY]: sampleJwt },
          query: { token: sampleJwt },
        }),
      ),
    ).toBeNull()
  })

  it('rejects malformed or oversized tokens', () => {
    expect(
      extractWebSocketCredential(
        handshakeWith({ query: { token: 'not-a-jwt' } }),
      ),
    ).toBeNull()
    expect(
      extractWebSocketCredential(
        handshakeWith({
          headers: { [TOKEN_HEADER_KEY]: `${sampleJwt}${'a'.repeat(4_100)}` },
        }),
      ),
    ).toBeNull()
  })
})

describe('createWebSocketAuthenticator', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  const sampleJwt = 'header1.payload2.signature3'

  it('authenticates query-token clients without scheduling header lifetime checks', async () => {
    const context: ClientNodeContext = { user: { _id: 'user-1' } }
    const authenticator = createWebSocketAuthenticator({
      verify: vi.fn(async () => context),
    })

    const node = createFakeNode()
    await expect(
      authenticator(node, handshakeWith({ query: { token: sampleJwt } })),
    ).resolves.toEqual(context)
  })

  it('closes header-authenticated sockets when periodic revocation fails or lookup times out', async () => {
    vi.useFakeTimers()
    let allowed = true
    const authenticator = createWebSocketAuthenticator({
      recheckIntervalMs: 1_000,
      lookupTimeoutMs: 250,
      verify: vi.fn(async () => ({ user: { _id: 'user-2' } })),
      authorizeHeaderConnection: async () => ({
        expiresAt: Date.now() + 10_000,
        checkedAt: Date.now(),
        authorize: async () => allowed,
      }),
    })

    const node = createFakeNode()
    const result = await authenticator(
      node,
      handshakeWith({ headers: { [TOKEN_HEADER_KEY]: sampleJwt } }),
    )
    expect(result).toEqual({ user: { _id: 'user-2' } })
    expect(node.closeCalls).toBe(0)

    allowed = false
    await vi.advanceTimersByTimeAsync(1_050)
    expect(node.closeCalls).toBe(1)
  })

  it('fails closed when initial header lookup exceeds lookupTimeoutMs', async () => {
    vi.useFakeTimers()
    const authenticator = createWebSocketAuthenticator({
      lookupTimeoutMs: 100,
      verify: () => new Promise<false>(() => {}),
    })

    const node = createFakeNode()
    const pending = authenticator(
      node,
      handshakeWith({ headers: { [TOKEN_HEADER_KEY]: sampleJwt } }),
    )
    await vi.advanceTimersByTimeAsync(150)
    await expect(pending).resolves.toBe(false)
  })

  it('closes header-authenticated sockets cleanly at expiresAt', async () => {
    vi.useFakeTimers()
    const authenticator = createWebSocketAuthenticator({
      recheckIntervalMs: 30_000,
      verify: vi.fn(async () => ({ user: { _id: 'user-3' } })),
      authorizeHeaderConnection: async () => ({
        expiresAt: Date.now() + 500,
        checkedAt: Date.now(),
        authorize: async () => true,
      }),
    })

    const node = createFakeNode()
    await expect(
      authenticator(
        node,
        handshakeWith({ headers: { [TOKEN_HEADER_KEY]: sampleJwt } }),
      ),
    ).resolves.toEqual({ user: { _id: 'user-3' } })

    await vi.advanceTimersByTimeAsync(550)
    expect(node.closeCalls).toBe(1)
  })

  it('extracts headers case-insensitively and rejects duplicate case-variant headers', () => {
    expect(
      extractWebSocketCredential(
        handshakeWith({ headers: { Authorization: sampleJwt } }),
        { headerName: 'authorization' },
      ),
    ).toEqual({ token: sampleJwt, native: true })

    expect(
      extractWebSocketCredential(
        handshakeWith({
          headers: { Authorization: sampleJwt, authorization: sampleJwt },
        }),
        { headerName: 'authorization' },
      ),
    ).toBeNull()
  })
})
