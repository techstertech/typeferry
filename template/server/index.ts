import { createHash, timingSafeEqual } from 'node:crypto'
import path from 'node:path'

import { Server } from 'typeferry/server'

import { MESSAGES_CHANGED_EVENT, SAMPLE_USER_ID } from '@/common/messages'
import { env } from '@/server/config/environment'
import { getMessageStore } from '@/server/data/message-store'
import { logger } from '@/server/logging/logger'
import { registerMessageMethods } from '@/server/methods/messages'
import { configureStaticClient } from '@/server/static-client'

interface AuthContext {
  token?: unknown
}

let activeServer: Server | undefined

function tokensMatch(provided: unknown, expected: string): boolean {
  if (typeof provided !== 'string') {
    return false
  }

  const providedDigest = createHash('sha256').update(provided).digest()
  const expectedDigest = createHash('sha256').update(expected).digest()
  return timingSafeEqual(providedDigest, expectedDigest)
}

async function start(): Promise<void> {
  const server = new Server({
    host: '0.0.0.0',
    port: env.PORT,
    origins: [env.CLIENT_ORIGIN],
    allowedContextKeys: ['token'],
  })
  activeServer = server

  server.acceptConnections = false
  server.setAuth({
    auth(context: AuthContext) {
      if (!tokensMatch(context.token, env.SAMPLE_AUTH_TOKEN)) return false

      return {
        token: env.SAMPLE_AUTH_TOKEN,
        user: { _id: SAMPLE_USER_ID },
      }
    },
    async logIn(input: unknown): Promise<{ token: string } | undefined> {
      if (
        typeof input !== 'object' ||
        input === null ||
        !('token' in input) ||
        !tokensMatch(input.token, env.SAMPLE_AUTH_TOKEN)
      ) {
        return undefined
      }

      return { token: env.SAMPLE_AUTH_TOKEN }
    },
  })
  server.addEvent(MESSAGES_CHANGED_EVENT, { user: true })
  registerMessageMethods()
  server.app.get('/healthz', async context => {
    try {
      const healthy = await getMessageStore().checkHealth()
      if (!healthy) {
        return context.json({ status: 'unavailable' }, 503)
      }

      return context.json({ status: 'ok' })
    } catch {
      return context.json({ status: 'unavailable' }, 503)
    }
  })

  if (env.NODE_ENV === 'production') {
    await configureStaticClient(server, path.resolve('dist/client'))
  }

  await server.isReady()
  server.acceptConnections = true
  logger.info({ port: server.port }, 'TypeFerry server ready')

  let shuttingDown = false
  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    if (shuttingDown) return
    shuttingDown = true
    logger.info({ signal }, 'Shutting down')
    server.acceptConnections = false
    await server.close()
  }

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      void shutdown(signal)
    })
  }
}

void start().catch(async (error: unknown): Promise<void> => {
  logger.error({ error }, 'Server startup failed')
  await activeServer?.close()
  process.exitCode = 1
})
