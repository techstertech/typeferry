import { act, cleanup, render } from '@testing-library/react'
import { StrictMode, type JSX } from 'react'
import { afterEach, describe, expect, it } from 'vitest'

import { ClientEvents } from '../../utils/constants'
import { useBrowserOnline } from '../hooks/use-browser-online'
import { ClientProvider } from './client-provider'
import {
  ConnectivityProvider,
  useConnectivity,
  useServerReachable,
} from './connectivity-provider'

function createFakeClient(initial: {
  isOnline: boolean
  isOffline: boolean
  isConnecting: boolean
}) {
  const listeners = new Map<string, Set<() => void>>()

  return {
    uuid: 'connectivity-browser-client',
    initialized: true,
    authenticated: true,
    context: {},
    isOnline: initial.isOnline,
    isOffline: initial.isOffline,
    isConnecting: initial.isConnecting,
    on(event: string, listener: () => void) {
      let set = listeners.get(event)
      if (!set) {
        set = new Set()
        listeners.set(event, set)
      }
      set.add(listener)
    },
    off(event: string, listener: () => void) {
      listeners.get(event)?.delete(listener)
    },
    emit(event: string) {
      for (const listener of listeners.get(event) ?? []) {
        listener()
      }
    },
    close: async () => {},
  }
}

function Probe(): JSX.Element {
  const connectivity = useConnectivity()
  const serverReachable = useServerReachable()
  const browserOnline = useBrowserOnline()

  return (
    <div
      data-browser={String(browserOnline)}
      data-reachable={String(serverReachable)}
      data-state={connectivity.state}
      data-testid='probe'
    />
  )
}

describe('ConnectivityProvider in Chromium StrictMode', () => {
  afterEach(() => {
    Object.defineProperty(window.navigator, 'onLine', {
      configurable: true,
      get: () => true,
    })
    cleanup()
  })

  it('tracks live socket state and navigator online transitions cleanly under StrictMode', async () => {
    const client = createFakeClient({
      isOnline: false,
      isOffline: false,
      isConnecting: true,
    })

    const { getByTestId } = render(
      <StrictMode>
        <ClientProvider clientInstance={client as never}>
          <ConnectivityProvider>
            <Probe />
          </ConnectivityProvider>
        </ClientProvider>
      </StrictMode>,
    )

    expect(getByTestId('probe').getAttribute('data-state')).toBe(
      'reconnecting',
    )
    expect(getByTestId('probe').getAttribute('data-reachable')).toBe('false')

    await act(async () => {
      client.isOnline = true
      client.isOffline = false
      client.isConnecting = false
      client.emit(ClientEvents.INITIALIZED)
    })

    expect(getByTestId('probe').getAttribute('data-state')).toBe('online')
    expect(getByTestId('probe').getAttribute('data-reachable')).toBe('true')

    await act(async () => {
      Object.defineProperty(window.navigator, 'onLine', {
        configurable: true,
        get: () => false,
      })
      window.dispatchEvent(new Event('offline'))
    })

    expect(getByTestId('probe').getAttribute('data-state')).toBe('offline')
    expect(getByTestId('probe').getAttribute('data-browser')).toBe('false')
    expect(getByTestId('probe').getAttribute('data-reachable')).toBe('false')

    await act(async () => {
      Object.defineProperty(window.navigator, 'onLine', {
        configurable: true,
        get: () => true,
      })
      window.dispatchEvent(new Event('online'))
    })

    expect(getByTestId('probe').getAttribute('data-state')).toBe('online')
    expect(getByTestId('probe').getAttribute('data-reachable')).toBe('true')
  })

  it('falls back to browser online state when useServerReachable is outside ConnectivityProvider', () => {
    function OutsideProbe(): JSX.Element {
      return (
        <span data-testid='outside'>{String(useServerReachable())}</span>
      )
    }

    const { getByTestId } = render(<OutsideProbe />)
    expect(getByTestId('outside').textContent).toBe(
      String(window.navigator.onLine),
    )
  })
})
