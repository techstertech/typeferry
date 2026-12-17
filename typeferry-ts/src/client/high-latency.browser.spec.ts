import { afterEach, describe, expect, it, vi } from 'vitest'
import { commands } from 'vitest/browser'

import { Client } from './client'
import { ClientEvents } from '../utils'
import type {
  CdpNetworkConditions,
  StartedLatencyServer,
} from '../test/network-latency-browser-commands'
import type { LatencyProxyFaults } from '../test/network-latency-proxy'

declare module 'vitest/browser' {
  interface BrowserCommands {
    startLatencyServer(
      faults?: LatencyProxyFaults,
    ): Promise<StartedLatencyServer>
    configureLatencyProxy(
      patch: LatencyProxyFaults & { readonly dropConnections?: boolean },
    ): Promise<void>
    emitLatencyServerEvent(
      channel: string,
      event: string,
      payload?: unknown,
    ): Promise<void>
    setCdpNetworkConditions(conditions: CdpNetworkConditions): Promise<void>
    stopLatencyServer(): Promise<void>
  }
}

async function waitForInitialized(client: Client): Promise<void> {
  if (client.initialized) return
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('Timed out waiting for browser client initialization'))
    }, 20_000)
    client.once(ClientEvents.INITIALIZED, () => {
      clearTimeout(timer)
      resolve()
    })
    client.once(ClientEvents.ERROR, error => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

describe('Browser high-latency resilience with Chromium CDP throttling', () => {
  const activeClients: Client[] = []

  afterEach(async () => {
    try {
      while (activeClients.length > 0) {
        const client = activeClients.pop()
        if (client) {
          await client.close().catch(() => undefined)
        }
      }
    } finally {
      await commands.stopLatencyServer()
    }
  })

  it(
    'subscribes across channels, survives disconnect, and delivers live events under slow CDP network',
    async () => {
      const { httpOrigin, wsOrigin } = await commands.startLatencyServer({
        delayMs: 120,
      })
      await commands.setCdpNetworkConditions({
        offline: false,
        latency: 200,
        downloadThroughput: 50 * 1024,
        uploadThroughput: 20 * 1024,
      })

      const client = new Client({
        backend: { httpOrigin, webSocketOrigin: wsOrigin },
      })
      activeClients.push(client)

      const subscriptionLogger = vi.spyOn(client.logger, 'subscription')
      await waitForInitialized(client)

      const channelNames = ['ch-1', 'ch-2', 'ch-3']
      const preDropPromises = channelNames.map(name => {
        const ch = client.channel(name)!
        return new Promise<unknown>(resolve => ch.once('feed:a', resolve))
      })

      await Promise.all(
        channelNames.map(async name => {
          const res = await client.channel(name)!.subscribe('feed:a')
          expect(res).toEqual({ 'feed:a': true })
        }),
      )

      for (const name of channelNames) {
        await commands.emitLatencyServerEvent(name, 'feed:a', {
          phase: 'initial',
          channel: name,
        })
      }
      await expect(Promise.all(preDropPromises)).resolves.toEqual(
        channelNames.map(channel => ({ phase: 'initial', channel })),
      )

      const reinitialized = new Promise<void>(resolve => {
        client.once(ClientEvents.INITIALIZED, () => resolve())
      })
      const postDropPromises = channelNames.map(name => {
        const ch = client.channel(name)!
        return new Promise<unknown>(resolve => ch.once('feed:a', resolve))
      })

      await commands.configureLatencyProxy({ dropConnections: true })
      await reinitialized

      for (const name of channelNames) {
        await commands.emitLatencyServerEvent(name, 'feed:a', {
          phase: 'recovered',
          channel: name,
        })
      }
      await expect(Promise.all(postDropPromises)).resolves.toEqual(
        channelNames.map(channel => ({ phase: 'recovered', channel })),
      )

      expect(subscriptionLogger).not.toHaveBeenCalled()
    },
    30_000,
  )

  it(
    'aborts stalled HTTP RPC requests cleanly in real Chromium fetch',
    async () => {
      const { httpOrigin, wsOrigin } = await commands.startLatencyServer({
        delayMs: 0,
      })
      const client = new Client({
        backend: { httpOrigin, webSocketOrigin: wsOrigin },
      })
      activeClients.push(client)
      await waitForInitialized(client)

      await commands.configureLatencyProxy({ stallUpstream: true })
      try {
        const startedAt = Date.now()
        await expect(
          client.call('ping', undefined, {
            http: true,
            ignoreInit: true,
            timeout: 400,
          }),
        ).rejects.toThrow(/timed out|abort/i)
        expect(Date.now() - startedAt).toBeLessThan(2000)
      } finally {
        await commands.configureLatencyProxy({ stallUpstream: false })
      }
    },
    15_000,
  )
})
