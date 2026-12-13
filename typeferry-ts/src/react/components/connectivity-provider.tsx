import {
  createContext,
  useContext,
  useMemo,
  type JSX,
  type PropsWithChildren,
} from 'react'

import { useBrowserOnline } from '../hooks/use-browser-online'
import { useConnectionState } from '../hooks/use-connection-state'

export type ConnectivityState = 'online' | 'reconnecting' | 'offline'

export interface ConnectivitySnapshotInput {
  isBrowserOnline: boolean
  isOnline: boolean
  isOffline: boolean
  isConnecting: boolean
  isReconnecting: boolean
}

export interface ConnectivityContextValue {
  state: ConnectivityState
  isServerReachable: boolean
  isBrowserOnline: boolean
}

export const ConnectivityContext =
  createContext<ConnectivityContextValue | null>(null)

ConnectivityContext.displayName = 'TypeFerryConnectivityContext'

/**
 * Derive normalized connectivity state from browser online status and live transport flags.
 */
export function resolveConnectivityState({
  isBrowserOnline,
  isOnline,
  isOffline,
  isConnecting,
  isReconnecting,
}: ConnectivitySnapshotInput): ConnectivityState {
  if (!isBrowserOnline) {
    return 'offline'
  }

  if (isOnline) {
    return 'online'
  }

  if (isReconnecting || isConnecting) {
    return 'reconnecting'
  }

  if (isOffline) {
    return 'offline'
  }

  return 'offline'
}

/**
 * Provide normalized live server reachability and browser online state to descendants.
 */
export function ConnectivityProvider({
  children,
}: PropsWithChildren): JSX.Element {
  const isBrowserOnline = useBrowserOnline()
  const { isOnline, isOffline, isConnecting, isReconnecting } =
    useConnectionState()

  const value = useMemo<ConnectivityContextValue>(() => {
    const state = resolveConnectivityState({
      isBrowserOnline,
      isOnline,
      isOffline,
      isConnecting,
      isReconnecting,
    })

    return {
      state,
      isServerReachable: state === 'online',
      isBrowserOnline,
    }
  }, [isBrowserOnline, isOnline, isOffline, isConnecting, isReconnecting])

  return (
    <ConnectivityContext.Provider value={value}>
      {children}
    </ConnectivityContext.Provider>
  )
}

/**
 * Read the enclosing connectivity context when present, or `null` outside `ConnectivityProvider`.
 */
export function useOptionalConnectivity(): ConnectivityContextValue | null {
  return useContext(ConnectivityContext)
}

/**
 * Read normalized connectivity state from the nearest `ConnectivityProvider`.
 */
export function useConnectivity(): ConnectivityContextValue {
  const value = useOptionalConnectivity()

  if (!value) {
    throw new Error('useConnectivity requires ConnectivityProvider')
  }

  return value
}

/**
 * Report whether the server transport is currently reachable, falling back to browser online status outside a provider.
 */
export function useServerReachable(): boolean {
  const connectivity = useOptionalConnectivity()
  const isBrowserOnline = useBrowserOnline()

  return connectivity ? connectivity.isServerReachable : isBrowserOnline
}
