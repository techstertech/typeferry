import { cleanup, render } from '@testing-library/react'
import React, { StrictMode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { useClient } from '../hooks/use-client'
import { useTokenRefresh } from '../hooks/use-token-refresh'
import { ClientProvider } from './client-provider'

describe('ClientProvider in Chromium StrictMode', () => {
  afterEach(() => {
    cleanup()
  })

  it('preserves a single active client across StrictMode double-effects and closes on unmount', async () => {
    const closeSpy = vi.fn(async () => {})
    const seenIds: string[] = []
    const fakeClient = {
      uuid: 'strict-browser-client',
      initialized: false,
      authenticated: false,
      context: {},
      visibilityManager: { onBeforeReconnect: null },
      on: vi.fn(),
      off: vi.fn(),
      call: vi.fn(),
      clearContext: vi.fn(),
      updateContext: vi.fn(),
      reconnect: vi.fn(),
      setContextAndReInit: vi.fn(async () => {}),
      close: closeSpy,
      logger: { auth: vi.fn(), debug: vi.fn() },
    } as any

    function Child(): React.JSX.Element {
      const client = useClient()
      useTokenRefresh()
      if (client) {
        seenIds.push(client.uuid)
      }
      return <span data-testid='client-id'>{client?.uuid ?? 'none'}</span>
    }

    const { getByTestId, unmount } = render(
      <StrictMode>
        <ClientProvider clientInstance={fakeClient}>
          <Child />
        </ClientProvider>
      </StrictMode>,
    )

    await Promise.resolve()
    expect(getByTestId('client-id').textContent).toBe('strict-browser-client')
    expect(seenIds.length).toBeGreaterThanOrEqual(1)
    expect(closeSpy).not.toHaveBeenCalled()

    unmount()
    await Promise.resolve()
    expect(closeSpy).toHaveBeenCalledTimes(1)
  })
})
