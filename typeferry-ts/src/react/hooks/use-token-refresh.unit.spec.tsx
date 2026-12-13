// @vitest-environment jsdom
import { renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ClientEvents } from '../../utils'
import { useTokenRefresh } from './use-token-refresh'

const mockClientRef: { current: any } = { current: null }

vi.mock('./use-client', () => ({
  useClient: () => mockClientRef.current,
}))

const mockSetupTokenRefreshOnExpiry = vi.fn()
const mockRefreshAccessToken = vi.fn()

vi.mock('../../auth/client/token-refresh', () => ({
  setupTokenRefreshOnExpiry: (...args: any[]) =>
    mockSetupTokenRefreshOnExpiry(...args),
  refreshAccessToken: (...args: any[]) => mockRefreshAccessToken(...args),
}))

const mockIsTokenExpired = vi.fn()

vi.mock('../../client/context-manager', () => ({
  isTokenExpired: (...args: any[]) => mockIsTokenExpired(...args),
}))

function createMockClient(overrides: Record<string, unknown> = {}) {
  const listeners = new Map<string, Set<() => void>>()

  return {
    _emit: (event: string) => {
      for (const listener of listeners.get(event) ?? []) {
        listener()
      }
    },
    authenticated: false,
    initialized: false,
    context: {} as Record<string, unknown>,
    call: vi.fn(),
    on: vi.fn((event: string, listener: () => void) => {
      const set = listeners.get(event) ?? new Set<() => void>()
      set.add(listener)
      listeners.set(event, set)
    }),
    off: vi.fn((event: string, listener: () => void) => {
      listeners.get(event)?.delete(listener)
    }),
    emit: vi.fn(),
    reconnect: vi.fn(),
    setContextAndReInit: vi.fn().mockResolvedValue(undefined),
    visibilityManager: { onBeforeReconnect: null as (() => Promise<void>) | null },
    updateContext: vi.fn(),
    clearContext: vi.fn(),
    logger: { auth: vi.fn(), debug: vi.fn() },
    ...overrides,
  }
}

describe('useTokenRefresh', () => {
  let mockCleanupExpiry: ReturnType<typeof vi.fn>

  beforeEach(() => {
    vi.clearAllMocks()
    mockCleanupExpiry = vi.fn()
    mockSetupTokenRefreshOnExpiry.mockReturnValue(mockCleanupExpiry)
    mockRefreshAccessToken.mockResolvedValue(undefined)
    mockIsTokenExpired.mockReturnValue(false)
  })

  it('stays inactive when disabled or no client is available', () => {
    const client = createMockClient()
    mockClientRef.current = client

    renderHook(() => useTokenRefresh({ enabled: false }))

    expect(mockSetupTokenRefreshOnExpiry).not.toHaveBeenCalled()
    expect(client.visibilityManager.onBeforeReconnect).toBeNull()
  })

  it('attaches refresh and wake handlers even when unauthenticated so expired tokens recover', () => {
    const client = createMockClient({ authenticated: false })
    mockClientRef.current = client

    renderHook(() => useTokenRefresh())

    expect(mockSetupTokenRefreshOnExpiry).toHaveBeenCalledWith(client, undefined)
    expect(client.visibilityManager.onBeforeReconnect).toBeInstanceOf(Function)
  })

  it('accepts explicit client override and forwards only TokenRefreshConfig fields', () => {
    mockClientRef.current = createMockClient()
    const explicitClient = createMockClient()

    renderHook(() =>
      useTokenRefresh({
        client: explicitClient as any,
        refreshMethod: 'custom.refresh',
        refreshBeforeExpirySec: 30,
      }),
    )

    expect(mockSetupTokenRefreshOnExpiry).toHaveBeenCalledWith(explicitClient, {
      refreshMethod: 'custom.refresh',
      refreshBeforeExpirySec: 30,
    })
  })

  it('keeps wake refresh active across authenticated transitions and restores previous handler on unmount', () => {
    const previousHandler = vi.fn(async () => {})
    const client = createMockClient({
      authenticated: true,
      visibilityManager: { onBeforeReconnect: previousHandler },
    })
    mockClientRef.current = client

    const { rerender, unmount } = renderHook(() => useTokenRefresh())
    const installedHandler = client.visibilityManager.onBeforeReconnect
    expect(installedHandler).toBeInstanceOf(Function)
    expect(installedHandler).not.toBe(previousHandler)

    client.authenticated = false
    rerender()

    expect(client.visibilityManager.onBeforeReconnect).toBe(installedHandler)
    expect(mockCleanupExpiry).not.toHaveBeenCalled()

    unmount()

    expect(mockCleanupExpiry).toHaveBeenCalledTimes(1)
    expect(client.visibilityManager.onBeforeReconnect).toBe(previousHandler)
  })

  it('onBeforeReconnect refreshes only when expired', async () => {
    const client = createMockClient({ context: { token: 'abc', exp: 100 } })
    mockClientRef.current = client
    mockIsTokenExpired.mockReturnValueOnce(true).mockReturnValueOnce(false)

    renderHook(() => useTokenRefresh())

    await client.visibilityManager.onBeforeReconnect?.()
    expect(mockRefreshAccessToken).toHaveBeenCalledTimes(1)

    await client.visibilityManager.onBeforeReconnect?.()
    expect(mockRefreshAccessToken).toHaveBeenCalledTimes(1)
  })

  it('reauthenticates socket on fresh token arrival after a failed socket initialization', async () => {
    const client = createMockClient({
      initialized: true,
      authenticated: false,
      context: { token: 'stale-token' },
    })
    client.setContextAndReInit.mockImplementation(async () => {
      client.authenticated = true
    })
    mockClientRef.current = client

    renderHook(() => useTokenRefresh())

    client.context = { token: 'fresh-token' }
    client._emit(ClientEvents.CONTEXT_CHANGED)
    await Promise.resolve()

    expect(client.setContextAndReInit).toHaveBeenCalledWith({
      token: 'fresh-token',
    })
    expect(client.reconnect).not.toHaveBeenCalled()
  })

  it('logs warning and falls back to reconnect when fresh-token reauthentication throws', async () => {
    const client = createMockClient({
      initialized: false,
      authenticated: false,
      context: { token: 'stale-token' },
    })
    client.setContextAndReInit.mockRejectedValue(new Error('socket reset failed'))
    mockClientRef.current = client

    renderHook(() => useTokenRefresh())

    client.initialized = true
    client._emit(ClientEvents.INITIALIZED)
    client.context = { token: 'fresh-token' }
    client._emit(ClientEvents.CONTEXT_CHANGED)

    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(client.logger.auth).toHaveBeenCalled()
    expect(client.reconnect).toHaveBeenCalledTimes(1)
  })
})
