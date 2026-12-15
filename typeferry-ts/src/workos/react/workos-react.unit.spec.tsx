// @vitest-environment jsdom
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { act, renderHook, waitFor } from '@testing-library/react'
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ClientProvider } from '../../react/components/client-provider'
import { ClientEvents } from '../../utils'
import EventEmitter2 from '../../utils/event-emitter'
import type { WorkOSPublicSession } from '../shared/types'
import {
  WorkOSProvider,
  useWorkOSPermissions,
  useWorkOSSession,
} from './index'

function buildPublicSession(
  overrides: Partial<WorkOSPublicSession> = {},
): WorkOSPublicSession {
  return {
    user: {
      _id: 'user_1',
      id: 'user_1',
      email: 'pm@acme.example',
      emailVerified: true,
      firstName: 'Pat',
      lastName: 'Manager',
      profilePictureUrl: null,
    },
    sessionId: 'sess_1',
    organizationId: 'org_a',
    role: 'property_manager',
    roles: ['property_manager'],
    permissions: ['leases:read', 'leases:write'],
    ...overrides,
  }
}

class MockClient extends EventEmitter2 {
  authenticated = false
  initialized = false
  context: Record<string, unknown> = {}
  options?: { backend?: unknown; httpFetch?: unknown }
  clientHttp?: { host: string }
  clientSocket?: {
    setHandshakeQueryResolver: (
      resolver?: () => Promise<Record<string, string> | undefined>,
    ) => void
  }
  visibilityManager: { onBeforeReconnect: (() => Promise<void>) | null } = {
    onBeforeReconnect: null,
  }
  setContextAndReInit = vi.fn(async () => {
    this.initialized = true
  })
  close = vi.fn(async () => undefined)
}

class FakeBroadcastChannel {
  static channels = new Map<string, Set<FakeBroadcastChannel>>()
  onmessage: ((event: MessageEvent) => void) | null = null

  constructor(readonly name: string) {
    let set = FakeBroadcastChannel.channels.get(name)
    if (!set) {
      set = new Set()
      FakeBroadcastChannel.channels.set(name, set)
    }
    set.add(this)
  }

  postMessage(data: unknown): void {
    const peers = FakeBroadcastChannel.channels.get(this.name)
    if (!peers) return
    for (const peer of peers) {
      if (peer !== this) {
        peer.onmessage?.({ data } as MessageEvent)
      }
    }
  }

  close(): void {
    FakeBroadcastChannel.channels.get(this.name)?.delete(this)
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

describe('typeferry/workos/react', () => {
  const originalBroadcastChannel = globalThis.BroadcastChannel

  beforeEach(() => {
    FakeBroadcastChannel.channels.clear()
    globalThis.BroadcastChannel =
      FakeBroadcastChannel as unknown as typeof BroadcastChannel
  })

  afterEach(() => {
    globalThis.BroadcastChannel = originalBroadcastChannel
    vi.restoreAllMocks()
  })

  it('contains zero Node built-ins or @workos-inc/node imports in react sources', async () => {
    const reactDir = path.resolve(import.meta.dirname)
    const files = ['index.ts', 'workos-provider.tsx', 'use-workos-permissions.ts']

    for (const file of files) {
      const source = await readFile(path.join(reactDir, file), 'utf8')
      expect(source).not.toMatch(/from\s+['"]node:/)
      expect(source).not.toMatch(/from\s+['"]@workos-inc\/node['"]/)
      expect(source).not.toMatch(/from\s+['"]\.\.\/server/)
    }
  })

  it('hydrates session on mount, re-inits WS when HTTP is authed and WS is unauthed, and evaluates permissions', async () => {
    const client = new MockClient()
    client.initialized = true
    client.authenticated = false

    const session = buildPublicSession()
    const fetchMock = vi.fn<typeof fetch>(async input => {
      if (String(input) === '/oauth/workos/session') {
        return jsonResponse({ authenticated: true, session })
      }
      return jsonResponse({}, 404)
    })

    const wrapper = ({ children }: { readonly children: React.ReactNode }) => (
      <ClientProvider clientInstance={client as never}>
        <WorkOSProvider fetchImpl={fetchMock}>{children}</WorkOSProvider>
      </ClientProvider>
    )

    const { result } = renderHook(
      () => ({
        auth: useWorkOSSession(),
        perms: useWorkOSPermissions(),
      }),
      { wrapper },
    )

    await waitFor(() => {
      expect(result.current.auth.loading).toBe(false)
    })

    expect(result.current.auth.authenticated).toBe(true)
    expect(result.current.auth.session).toEqual(session)
    expect(client.setContextAndReInit).toHaveBeenCalledTimes(1)
    expect(client.setContextAndReInit).toHaveBeenCalledWith({})

    expect(result.current.perms.organizationId).toBe('org_a')
    expect(result.current.perms.hasRole('property_manager')).toBe(true)
    expect(result.current.perms.hasAnyRole(['admin', 'property_manager'])).toBe(
      true,
    )
    expect(result.current.perms.hasPermission('leases:write')).toBe(true)
    expect(
      result.current.perms.hasAllPermissions(['leases:read', 'leases:write']),
    ).toBe(true)
    expect(
      result.current.perms.hasAllPermissions(['leases:read', 'billing:write']),
    ).toBe(false)
    expect(
      result.current.perms.hasAnyPermission(['billing:write', 'leases:read']),
    ).toBe(true)
  })

  it('handles terminal 401 cleanly in onBeforeReconnect without throwing and re-inits when wake refresh changes claims', async () => {
    const client = new MockClient()
    client.initialized = true
    client.authenticated = true

    const initialSession = buildPublicSession({ role: 'admin', roles: ['admin'] })
    const downgradedSession = buildPublicSession({
      role: 'viewer',
      roles: ['viewer'],
      permissions: ['leases:read'],
    })

    let refreshMode: 'changed' | '401' | 'network' = 'changed'

    const fetchMock = vi.fn<typeof fetch>(async input => {
      const url = String(input)
      if (url === '/oauth/workos/session') {
        return jsonResponse({ authenticated: true, session: initialSession })
      }
      if (url === '/oauth/workos/refresh') {
        if (refreshMode === 'changed') {
          return jsonResponse({ authenticated: true, session: downgradedSession })
        }
        if (refreshMode === '401') {
          return jsonResponse({ authenticated: false, session: null }, 401)
        }
        throw new Error('offline')
      }
      return jsonResponse({}, 404)
    })

    const wrapper = ({ children }: { readonly children: React.ReactNode }) => (
      <ClientProvider clientInstance={client as never}>
        <WorkOSProvider fetchImpl={fetchMock}>{children}</WorkOSProvider>
      </ClientProvider>
    )

    const { result } = renderHook(() => useWorkOSSession(), { wrapper })
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(client.visibilityManager.onBeforeReconnect).not.toBeNull()

    // 1. Wake refresh returns changed claims -> triggers setContextAndReInit({}).
    await act(async () => {
      await client.visibilityManager.onBeforeReconnect!()
    })
    expect(result.current.session?.role).toBe('viewer')
    expect(client.setContextAndReInit).toHaveBeenCalledWith({})

    // 2. Wake refresh returns terminal 401 -> clears state and resolves (does NOT throw).
    refreshMode = '401'
    await act(async () => {
      await expect(
        client.visibilityManager.onBeforeReconnect!(),
      ).resolves.toBeUndefined()
    })
    expect(result.current.authenticated).toBe(false)
    expect(result.current.session).toBeNull()

    // 3. Transient network error rejects so VisibilityManager can retry on wake.
    refreshMode = 'network'
    await expect(
      client.visibilityManager.onBeforeReconnect!(),
    ).rejects.toThrow('offline')
  })

  it('recovers from mid-session eviction on ClientEvents.INITIALIZED', async () => {
    const client = new MockClient()
    client.initialized = true
    client.authenticated = true

    const initialSession = buildPublicSession({ role: 'admin', roles: ['admin'] })
    const updatedSession = buildPublicSession({
      role: 'viewer',
      roles: ['viewer'],
      permissions: ['leases:read'],
    })

    const nextRefreshStatus: 200 | 401 = 200
    const fetchMock = vi.fn<typeof fetch>(async input => {
      const url = String(input)
      if (url === '/oauth/workos/session') {
        return jsonResponse({ authenticated: true, session: initialSession })
      }
      if (url === '/oauth/workos/refresh') {
        if (nextRefreshStatus === 200) {
          return jsonResponse({ authenticated: true, session: updatedSession })
        }
        return jsonResponse({ authenticated: false, session: null }, 401)
      }
      return jsonResponse({}, 404)
    })

    const wrapper = ({ children }: { readonly children: React.ReactNode }) => (
      <ClientProvider clientInstance={client as never}>
        <WorkOSProvider fetchImpl={fetchMock}>{children}</WorkOSProvider>
      </ClientProvider>
    )

    const { result } = renderHook(() => useWorkOSSession(), { wrapper })
    await waitFor(() => expect(result.current.authenticated).toBe(true))

    // Simulate webhook eviction + auto-reconnect returning AUTH_RESULT(false).
    act(() => {
      client.authenticated = false
      client.emit(ClientEvents.INITIALIZED, false)
    })

    await waitFor(() => {
      expect(result.current.session?.role).toBe('viewer')
    })
    expect(client.setContextAndReInit).toHaveBeenCalledWith({})
  })

  it('switches organization, syncs across tabs, and closes socket before external logout navigation', async () => {
    const client = new MockClient()
    client.initialized = true
    client.authenticated = true

    const orgASession = buildPublicSession({ organizationId: 'org_a' })
    const orgBSession = buildPublicSession({
      organizationId: 'org_b',
      role: 'viewer',
      roles: ['viewer'],
      permissions: ['leases:read'],
    })

    let logoutUrlToReturn: string | null =
      'https://api.workos.com/user_management/sessions/logout?session_id=sess_1'
    const navigate = vi.fn()

    const fetchMock = vi.fn<typeof fetch>(async input => {
      const url = String(input)
      if (url === '/oauth/workos/session') {
        return jsonResponse({ authenticated: true, session: orgASession })
      }
      if (url === '/oauth/workos/switch-organization') {
        return jsonResponse({ authenticated: true, session: orgBSession })
      }
      if (url === '/oauth/workos/logout') {
        return jsonResponse({ logoutUrl: logoutUrlToReturn })
      }
      return jsonResponse({}, 404)
    })

    const peerChannel = new FakeBroadcastChannel('typeferry-workos-sync')
    const peerMessages: unknown[] = []
    peerChannel.onmessage = ev => peerMessages.push(ev.data)

    const wrapper = ({ children }: { readonly children: React.ReactNode }) => (
      <ClientProvider clientInstance={client as never}>
        <WorkOSProvider fetchImpl={fetchMock} navigate={navigate}>
          {children}
        </WorkOSProvider>
      </ClientProvider>
    )

    const { result } = renderHook(() => useWorkOSSession(), { wrapper })
    await waitFor(() => expect(result.current.authenticated).toBe(true))

    // Switch org updates session, re-inits socket, and broadcasts to peer tabs.
    await act(async () => {
      await result.current.switchOrganization('org_b')
    })
    expect(result.current.session?.organizationId).toBe('org_b')
    expect(client.setContextAndReInit).toHaveBeenCalledWith({})
    expect(peerMessages).toContainEqual({
      type: 'session_updated',
      session: orgBSession,
    })

    // External logout closes socket and navigates without calling setContextAndReInit.
    client.setContextAndReInit.mockClear()
    await act(async () => {
      await result.current.logout({ returnTo: '/goodbye' })
    })
    expect(client.close).toHaveBeenCalledTimes(1)
    expect(client.setContextAndReInit).not.toHaveBeenCalled()
    expect(navigate).toHaveBeenCalledWith(logoutUrlToReturn)
    expect(result.current.authenticated).toBe(false)
    expect(peerMessages).toContainEqual({ type: 'logout' })

    // Local-only logout (logoutUrl === null) re-inits socket instead of closing.
    logoutUrlToReturn = null
    client.close.mockClear()
    navigate.mockClear()
    await act(async () => {
      await result.current.logout()
    })
    expect(client.close).not.toHaveBeenCalled()
    expect(client.setContextAndReInit).toHaveBeenCalledWith({})
    expect(navigate).not.toHaveBeenCalled()

    peerChannel.close()
  })

  it('reuses backend.httpOrigin and httpFetch, runs native PKCE login, wires ws-ticket resolver, and clears native session on logout', async () => {
    const client = new MockClient()
    client.initialized = true
    client.authenticated = false

    let installedResolver:
      | (() => Promise<Record<string, string> | undefined>)
      | undefined
    const setHandshakeQueryResolver = vi.fn(
      (
        resolver?: () => Promise<Record<string, string> | undefined>,
      ) => {
        installedResolver = resolver
      },
    )

    const nativeSession = buildPublicSession({ localUserId: 'local_99' })
    const httpFetchMock = vi.fn<typeof fetch>(async input => {
      const url = String(input)
      if (url === 'https://api.example.com/oauth/workos/session') {
        return jsonResponse({ authenticated: false, session: null })
      }
      if (url === 'https://api.example.com/oauth/workos/native/exchange') {
        return jsonResponse({ authenticated: true, session: nativeSession })
      }
      if (url === 'https://api.example.com/oauth/workos/ws-ticket') {
        return jsonResponse({ ticket: 'ws_ticket_1', expiresAt: Date.now() + 30_000 })
      }
      if (url === 'https://api.example.com/oauth/workos/logout') {
        return jsonResponse({ logoutUrl: 'https://api.workos.com/logout' })
      }
      return jsonResponse({}, 404)
    })

    client.options = {
      backend: 'https://api.example.com',
      httpFetch: httpFetchMock,
    }
    client.clientHttp = { host: 'https://api.example.com' }
    client.clientSocket = { setHandshakeQueryResolver }

    const authenticateMock = vi.fn(async ({ url, callbackScheme }: {
      readonly url: string
      readonly callbackScheme: string
    }) => {
      expect(callbackScheme).toBe('com.example.app')
      const parsed = new URL(url)
      expect(parsed.origin).toBe('https://api.example.com')
      expect(parsed.pathname).toBe('/oauth/workos/native/login')
      expect(parsed.searchParams.get('codeChallengeMethod')).toBe('S256')
      expect(parsed.searchParams.get('codeChallenge')).toMatch(
        /^[A-Za-z0-9_-]{43}$/,
      )
      const state = parsed.searchParams.get('state')
      return {
        url: `com.example.app://auth/callback?code=workos_code_1&state=${encodeURIComponent(state!)}`,
      }
    })
    const clearNativeSessionMock = vi.fn(async () => undefined)
    const navigate = vi.fn()

    const wrapper = ({ children }: { readonly children: React.ReactNode }) => (
      <ClientProvider clientInstance={client as never}>
        <WorkOSProvider
          navigate={navigate}
          native={{
            redirectUri: 'com.example.app://auth/callback',
            authenticate: authenticateMock,
            clearNativeSession: clearNativeSessionMock,
          }}
        >
          {children}
        </WorkOSProvider>
      </ClientProvider>
    )

    const { result, unmount } = renderHook(() => useWorkOSSession(), { wrapper })
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(setHandshakeQueryResolver).toHaveBeenCalledTimes(1)
    expect(await installedResolver?.()).toBeUndefined()

    await act(async () => {
      await result.current.login({ screenHint: 'sign-up' })
    })

    expect(result.current.authenticated).toBe(true)
    expect(result.current.session?.localUserId).toBe('local_99')
    expect(client.setContextAndReInit).toHaveBeenCalledWith({})
    expect(await installedResolver?.()).toEqual({ ticket: 'ws_ticket_1' })

    await act(async () => {
      await result.current.logout()
    })
    expect(clearNativeSessionMock).toHaveBeenCalledTimes(1)
    expect(navigate).not.toHaveBeenCalled()
    expect(result.current.authenticated).toBe(false)

    unmount()
    expect(installedResolver).toBeUndefined()
  })

  it('blocks unsafe logoutUrl schemes and malformed BroadcastChannel session_updated payloads', async () => {
    const client = new MockClient()
    const navigate = vi.fn()
    const validSession = buildPublicSession()
    client.options = {
      httpFetch: vi.fn<typeof fetch>(async input => {
        const url = String(input)
        if (url.endsWith('/session')) {
          return jsonResponse({ authenticated: true, session: validSession })
        }
        if (url.endsWith('/logout')) {
          return jsonResponse({ logoutUrl: 'javascript:alert(1)' })
        }
        return jsonResponse({}, 404)
      }),
    }

    const wrapper = ({ children }: { readonly children: React.ReactNode }) => (
      <ClientProvider clientInstance={client as never}>
        <WorkOSProvider navigate={navigate}>{children}</WorkOSProvider>
      </ClientProvider>
    )

    const { result } = renderHook(() => useWorkOSSession(), { wrapper })
    await waitFor(() => expect(result.current.authenticated).toBe(true))

    // Malformed BroadcastChannel payload must not corrupt session state.
    const peer = new FakeBroadcastChannel('typeferry-workos-sync')
    act(() => {
      peer.postMessage({ type: 'session_updated', session: { bad: true } })
    })
    expect(result.current.session).toEqual(validSession)
    peer.close()

    await act(async () => {
      await result.current.logout()
    })
    expect(navigate).not.toHaveBeenCalled()
    expect(result.current.authenticated).toBe(false)
  })
})
