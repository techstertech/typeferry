import { describe, expect, it } from 'vitest'

import { resolveConnectivityState } from './connectivity-provider'

describe('resolveConnectivityState', () => {
  it('returns offline whenever navigator reports offline even if transport state is stale', () => {
    expect(
      resolveConnectivityState({
        isBrowserOnline: false,
        isOnline: true,
        isOffline: false,
        isConnecting: false,
        isReconnecting: false,
      }),
    ).toBe('offline')

    expect(
      resolveConnectivityState({
        isBrowserOnline: false,
        isOnline: false,
        isOffline: false,
        isConnecting: true,
        isReconnecting: true,
      }),
    ).toBe('offline')
  })

  it('returns online when browser is online and socket is online', () => {
    expect(
      resolveConnectivityState({
        isBrowserOnline: true,
        isOnline: true,
        isOffline: false,
        isConnecting: false,
        isReconnecting: false,
      }),
    ).toBe('online')
  })

  it('returns reconnecting when connecting or reconnecting while browser is online', () => {
    expect(
      resolveConnectivityState({
        isBrowserOnline: true,
        isOnline: false,
        isOffline: false,
        isConnecting: true,
        isReconnecting: false,
      }),
    ).toBe('reconnecting')

    expect(
      resolveConnectivityState({
        isBrowserOnline: true,
        isOnline: false,
        isOffline: true,
        isConnecting: false,
        isReconnecting: true,
      }),
    ).toBe('reconnecting')
  })

  it('returns offline when browser is online but client is disconnected', () => {
    expect(
      resolveConnectivityState({
        isBrowserOnline: true,
        isOnline: false,
        isOffline: true,
        isConnecting: false,
        isReconnecting: false,
      }),
    ).toBe('offline')
  })
})
