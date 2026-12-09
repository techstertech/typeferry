// @vitest-environment jsdom
import { renderHook } from '@testing-library/react'
import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

const mockEnvironment = vi.hoisted(() => ({
  isServer: false,
  canUseDOM: true,
}))

vi.mock('../../utils', () => ({
  Environment: mockEnvironment,
}))

vi.mock('../components', () => ({
  ClientContext: React.createContext(undefined),
}))

import type { Client } from '../../client'
import { ClientContext } from '../components'
import { useRpc } from './use-rpc'

describe('useRpc', () => {
  afterEach(() => {
    mockEnvironment.isServer = false
  })

  it('returns client.rpc from context', () => {
    const rpcProxy = { greeting: { hello: vi.fn() } }
    const fakeClient = { rpc: rpcProxy }

    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) => (
      <ClientContext.Provider value={fakeClient as unknown as Client}>
        {children}
      </ClientContext.Provider>
    )

    const { result } = renderHook(() => useRpc(), { wrapper })

    expect(result.current).toBe(rpcProxy)
  })

  it('throws when no client in context', () => {
    expect(() => {
      renderHook(() => useRpc())
    }).toThrow('Client Not Found')
  })

  it('returns null on server (Environment.isServer = true)', () => {
    mockEnvironment.isServer = true

    const { result } = renderHook(() => useRpc())

    expect(result.current).toBeNull()
  })
})
