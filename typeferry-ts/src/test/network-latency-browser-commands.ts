import '@vitest/browser-playwright'
import type { CDPSession } from 'playwright-core'
import type { BrowserCommand } from 'vitest/node'

import { Server } from '../server'
import { ServerEvents } from '../utils'
import {
  startLatencyProxy,
  type LatencyProxy,
  type LatencyProxyFaults,
} from './network-latency-proxy'

/** Connection endpoints returned by `startLatencyServer`. */
export interface StartedLatencyServer {
  readonly proxyPort: number
  readonly httpOrigin: string
  readonly wsOrigin: string
}

/** CDP network throttling parameters forwarded to Chromium. */
export interface CdpNetworkConditions {
  readonly offline: boolean
  readonly latency: number
  readonly downloadThroughput: number
  readonly uploadThroughput: number
}

interface ActiveLatencyHarness {
  readonly server: Server
  readonly proxy: LatencyProxy
  cdp?: CDPSession | undefined
}

const activeHarnesses = new Map<string, ActiveLatencyHarness>()

async function cleanupHarness(sessionId: string): Promise<void> {
  const harness = activeHarnesses.get(sessionId)
  if (!harness) return
  activeHarnesses.delete(sessionId)

  if (harness.cdp) {
    await harness.cdp
      .send('Network.emulateNetworkConditions', {
        offline: false,
        latency: 0,
        downloadThroughput: -1,
        uploadThroughput: -1,
      })
      .catch(() => undefined)
    await harness.cdp.detach().catch(() => undefined)
  }

  await harness.proxy.close().catch(() => undefined)
  await harness.server.close().catch(() => undefined)
}

/**
 * Starts an ephemeral TypeFerry server wrapped with `LatencyProxy` for the
 * calling Vitest browser test session.
 */
export const startLatencyServer: BrowserCommand<
  [faults?: LatencyProxyFaults],
  Promise<StartedLatencyServer>
> = async (ctx, faults) => {
  await cleanupHarness(ctx.sessionId)

  const pageOrigin = new URL(ctx.page.url()).origin
  const server = new Server({
    host: '127.0.0.1',
    port: 0,
    rateLimit: false,
    globalInstance: false,
    origins: [pageOrigin],
    allowOriginless: true,
    ws: { allowOriginless: true },
  })

  server.addMethod('ping', async () => 'pong')
  server.addMethod('echo', async (params: unknown) => params)
  server.addMethod('emitEvent', async (params: unknown) => {
    const { channel, event, payload } = (params ?? {}) as {
      channel: string
      event: string
      payload?: unknown
    }
    server.channel(channel).emit(event, payload)
    return true
  })
  server.addEvent('feed:a')
  server.addEvent('feed:b')
  server.addEvent('feed:c')

  await new Promise<void>((resolve, reject) => {
    server.once(ServerEvents.READY, () => resolve())
    server.once(Server.ERROR_EVENT, reject)
  })

  let proxy: LatencyProxy
  try {
    proxy = await startLatencyProxy({
      targetPort: server.port,
      ...faults,
    })
  } catch (error) {
    await server.close().catch(() => undefined)
    throw error
  }

  activeHarnesses.set(ctx.sessionId, { server, proxy })
  return {
    proxyPort: proxy.port,
    httpOrigin: `http://127.0.0.1:${proxy.port}`,
    wsOrigin: `ws://127.0.0.1:${proxy.port}`,
  }
}

/**
 * Updates latency/stall/pause settings and optionally drops all live TCP
 * connections in the active browser test proxy.
 */
export const configureLatencyProxy: BrowserCommand<
  [patch: LatencyProxyFaults & { readonly dropConnections?: boolean | undefined }],
  Promise<void>
> = async (ctx, patch) => {
  const harness = activeHarnesses.get(ctx.sessionId)
  if (!harness) {
    throw new Error('No active latency harness for browser session')
  }
  const { dropConnections, ...faults } = patch
  harness.proxy.setFaults(faults)
  if (dropConnections) {
    harness.proxy.dropConnections()
  }
}

/**
 * Emits an application event from the active TypeFerry server onto a channel.
 */
export const emitLatencyServerEvent: BrowserCommand<
  [channel: string, event: string, payload?: unknown],
  Promise<void>
> = async (ctx, channel, event, payload) => {
  const harness = activeHarnesses.get(ctx.sessionId)
  if (!harness) {
    throw new Error('No active latency harness for browser session')
  }
  harness.server.channel(channel).emit(event, payload)
}

/**
 * Applies Chromium CDP `Network.emulateNetworkConditions` to the active page.
 */
export const setCdpNetworkConditions: BrowserCommand<
  [conditions: CdpNetworkConditions],
  Promise<void>
> = async (ctx, conditions) => {
  const harness = activeHarnesses.get(ctx.sessionId)
  if (!harness) {
    throw new Error('No active latency harness for browser session')
  }
  if (!harness.cdp) {
    harness.cdp = await ctx.context.newCDPSession(ctx.page)
    await harness.cdp.send('Network.enable')
  }
  await harness.cdp.send('Network.emulateNetworkConditions', conditions)
}

/**
 * Resets any CDP network throttling and tears down proxy and server cleanly.
 */
export const stopLatencyServer: BrowserCommand<[], Promise<void>> = async ctx => {
  await cleanupHarness(ctx.sessionId)
}
