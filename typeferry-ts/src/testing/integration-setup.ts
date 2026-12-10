import { once } from 'node:events'

import { afterAll, beforeAll, beforeEach } from 'vitest'

import { Server, type ServerOptions } from '../server'
import {
  clearTestMongoDatabase,
  dropTestMongoDatabase,
  getTestMongoUri,
  shouldDropStaleIndexes,
  type MongoTestConnectionLike,
  type TestMongoEnvSource,
  type TestMongoGlobal,
} from './mongo'

/** Options configuring {@link createIntegrationSetup}. */
export interface IntegrationSetupOptions {
  readonly defaultMongoUri: string
  readonly connectDatabase: (uri: string) => Promise<void>
  readonly getConnection: () => MongoTestConnectionLike
  readonly env?: TestMongoEnvSource
  readonly globalObject?: TestMongoGlobal
  readonly serverOptions?: Omit<ServerOptions, 'listen'>
  readonly registerApplication?: (server: Server) => Promise<void> | void
  readonly onBeforeAll?: () => Promise<void> | void
  readonly onBeforeEach?: () => Promise<void> | void
  readonly onAfterAll?: () => Promise<void> | void
  readonly dropDatabaseOnTeardown?: boolean
}

/**
 * Registers Vitest integration lifecycle hooks (`beforeAll`, `beforeEach`,
 * `afterAll`) with isolated MongoDB database lifecycle and TypeFerry server
 * bootstrap.
 */
export function createIntegrationSetup(
  options: IntegrationSetupOptions,
): void {
  const env = options.env ?? process.env
  const globalObject = options.globalObject ?? globalThis
  let connected = false
  let server: Server | undefined

  beforeAll(async () => {
    if (!connected) {
      const uri = getTestMongoUri(env, options.defaultMongoUri, globalObject)
      await options.connectDatabase(uri)
      connected = true

      server = new Server({
        port: 0,
        host: '127.0.0.1',
        globalInstance: true,
        ...options.serverOptions,
        listen: false,
      })

      await options.registerApplication?.(server)
      await server.start()

      const listener = server.httpTransport.http
      if (!listener) {
        throw new Error('Missing TypeFerry integration listener')
      }
      if (!listener.listening) {
        await once(listener, 'listening')
      }
    }

    const connection = options.getConnection()
    if (shouldDropStaleIndexes(env) && connection.collections) {
      await Promise.all(
        Object.values(connection.collections).map(async (collection) => {
          try {
            await collection.dropIndexes()
          } catch {
            // Collection might not exist yet
          }
        }),
      )
    }

    if (connection.models) {
      await Promise.all(
        Object.values(connection.models).map((model) => model.ensureIndexes()),
      )
    }

    await options.onBeforeAll?.()
  })

  beforeEach(async () => {
    await clearTestMongoDatabase(options.getConnection())

    if (typeof localStorage !== 'undefined') {
      localStorage.clear()
    }

    await options.onBeforeEach?.()
  })

  afterAll(async () => {
    await options.onAfterAll?.()

    if (connected && options.dropDatabaseOnTeardown !== false) {
      await dropTestMongoDatabase(options.getConnection())
    }

    if (server) {
      await server.close()
      server = undefined
    }
  })
}
