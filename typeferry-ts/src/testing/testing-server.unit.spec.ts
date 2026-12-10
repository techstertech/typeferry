import { once } from 'node:events'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { type ClientNode, Server } from '../server'
import { Methods } from '../utils'
import {
  assertTestDatabaseName,
  callHttpMethod,
  clearTestMongoDatabase,
  createIntegrationSetup,
  createMethodCaller,
  createNodeTestHonoApp,
  dropTestMongoDatabase,
  getOrCreateCiRunId,
  getTestMongoUri,
  getTypeFerryHttpServer,
  loginHttpUser,
  normalizeTestContextUser,
  parseRpcAuthResponse,
  shouldDropStaleIndexes,
  type MongoTestConnectionLike,
  type TestMongoGlobal,
} from './server'

describe('typeferry/test/server method caller', () => {
  it('normalizes plain objects and .toObject() documents while rejecting invalid users', () => {
    expect(normalizeTestContextUser(undefined)).toBeUndefined()
    expect(normalizeTestContextUser(null)).toBeUndefined()
    expect(normalizeTestContextUser({ _id: 'u1', role: 'admin' })).toEqual({
      _id: 'u1',
      role: 'admin',
    })
    expect(
      normalizeTestContextUser({
        toObject: () => ({ _id: 'u2', email: 'user@example.com' }),
      }),
    ).toEqual({
      _id: 'u2',
      email: 'user@example.com',
    })
    expect(() => normalizeTestContextUser('bad-user')).toThrow(
      'Invalid test user object',
    )
    expect(() => normalizeTestContextUser({ toObject: () => [] })).toThrow(
      'Invalid test user document',
    )
  })

  it('delegates to server.invoke with normalized user context and EJSON serialization', async () => {
    const server = new Server({ listen: false, globalInstance: false })
    server.addMethod<{ when: Date }, { userId: string | null; when: Date }>(
      'sample.echo',
      function (this: ClientNode, params) {
        return {
          userId: typeof this.user?._id === 'string' ? this.user._id : null,
          when: params.when,
        }
      },
    )

    const callMethod = createMethodCaller<{
      'sample.echo': { userId: string | null; when: Date }
    }>(() => server)

    const when = new Date('2026-12-10T10:00:00.000Z')
    const result = await callMethod(
      { user: { toObject: () => ({ _id: 'user-99' }) } },
      'sample.echo',
      { when },
    )

    expect(result.userId).toBe('user-99')
    expect(result.when).toBeInstanceOf(Date)
    expect(result.when.toISOString()).toBe('2026-12-10T10:00:00.000Z')
  })
})

describe('typeferry/test/server HTTP helpers', () => {
  const activeServers: Server[] = []

  afterEach(async () => {
    while (activeServers.length > 0) {
      await activeServers.pop()?.close()
    }
    delete (globalThis as { TypeFerry?: Server }).TypeFerry
  })

  it('attaches loopback conn info for in-memory Hono app.request calls', async () => {
    const app = createNodeTestHonoApp()
    let seenRemoteAddress: unknown

    app.get('/probe', (_context) => {
      seenRemoteAddress = _context.env
      return _context.json({ ok: true })
    })

    const response = await app.request('/probe')
    expect(response.status).toBe(200)
    expect(seenRemoteAddress).toMatchObject({
      incoming: { socket: { remoteAddress: '127.0.0.1' } },
    })
  })

  it('returns an active HTTP listener or throws clearly when none exists', async () => {
    delete (globalThis as { TypeFerry?: Server }).TypeFerry
    expect(() => getTypeFerryHttpServer()).toThrow(
      'Expected the TypeFerry Node.js HTTP listener to exist',
    )

    const server = new Server({
      port: 0,
      host: '127.0.0.1',
      listen: false,
      globalInstance: false,
    })
    activeServers.push(server)
    await server.start()

    const listener = getTypeFerryHttpServer(server)
    if (!listener.listening) {
      await once(listener, 'listening')
    }
    expect(listener.listening).toBe(true)
  })

  it('parses RPC auth responses and executes loginHttpUser + callHttpMethod', async () => {
    const server = new Server({
      port: 0,
      host: '127.0.0.1',
      listen: false,
      globalInstance: false,
    })
    server.setAuth({
      auth: (context) =>
        context.token === 'minted-test-token'
          ? { user: { _id: 'ada-id' } }
          : false,
      logIn: () => ({ token: 'minted-test-token' }),
    })
    server.addMethod<{ name: string }, { greeting: string }>(
      'sample.greet',
      (params) => ({
        greeting: `Hello ${params.name}`,
      }),
    )
    activeServers.push(server)
    await server.start()

    const listener = getTypeFerryHttpServer(server)
    if (!listener.listening) {
      await once(listener, 'listening')
    }
    const address = listener.address()
    if (!address || typeof address === 'string') {
      throw new Error('Expected TCP listener address')
    }
    const baseUrl = `http://127.0.0.1:${address.port}`

    const fetchAgent = {
      post(pathname: string) {
        const headers: Record<string, string> = {}
        let payloadBody = ''
        const builder = {
          set(field: string, value: string) {
            headers[field] = value
            return builder
          },
          send(body: string | object) {
            payloadBody = typeof body === 'string' ? body : JSON.stringify(body)
            return builder
          },
          then<TResult1 = { status: number; text: string }, TResult2 = never>(
            onfulfilled?:
              | ((value: { status: number; text: string }) => TResult1 | PromiseLike<TResult1>)
              | null,
            onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
          ) {
            return fetch(`${baseUrl}${pathname}`, {
              method: 'POST',
              headers,
              body: payloadBody,
            })
              .then(async (response) => ({
                status: response.status,
                text: await response.text(),
              }))
              .then(onfulfilled, onrejected)
          },
        }
        return builder
      },
    }

    const { token } = await loginHttpUser(fetchAgent, {
      email: 'user@example.com',
    })
    expect(token).toBe('minted-test-token')

    const parsed = parseRpcAuthResponse(
      JSON.stringify({ result: { token: 'minted-test-token' } }),
    )
    expect(parsed.result?.token).toBe('minted-test-token')

    const callResult = await callHttpMethod<{ greeting: string }>(
      fetchAgent,
      token,
      'sample.greet',
      { name: 'Ada' },
    )
    expect(callResult.result).toEqual({ greeting: 'Hello Ada' })
  })
})

describe('typeferry/test/server MongoDB helpers', () => {
  it('validates disposable test database names strictly', () => {
    expect(() => assertTestDatabaseName('app-test')).not.toThrow()
    expect(() => assertTestDatabaseName('test_db')).not.toThrow()
    expect(() => assertTestDatabaseName('production')).toThrow(
      'Integration tests require a database with a test name',
    )
    expect(() => assertTestDatabaseName('')).toThrow(
      'Integration tests require an explicit test database name',
    )
  })

  it('namespaces CI URIs per run and worker pool while keeping local URIs stable', () => {
    const defaultUri = 'mongodb://127.0.0.1:27017/app-test'
    expect(getTestMongoUri({}, defaultUri)).toBe(defaultUri)
    expect(shouldDropStaleIndexes({})).toBe(true)

    const globalStub: TestMongoGlobal = { ...globalThis }
    const generated = getOrCreateCiRunId(globalStub, { CI: 'true' })
    expect(generated.length).toBeGreaterThan(0)
    expect(getOrCreateCiRunId(globalStub, { CI: 'true' })).toBe(generated)

    expect(
      getTestMongoUri(
        {
          CI: 'true',
          FORGEJO_RUN_ID: '42',
          VITEST_POOL_ID: '3',
        },
        defaultUri,
      ),
    ).toBe('mongodb://127.0.0.1:27017/app-test-42-3')
    expect(shouldDropStaleIndexes({ CI: 'true' })).toBe(false)
  })

  it('clears non-system collections and drops validated test databases', async () => {
    const cleared: string[] = []
    const dropDatabase = vi.fn(async () => {})
    const connection: MongoTestConnectionLike = {
      db: {
        databaseName: 'app-integration-test',
        listCollections: () => ({
          toArray: async () => [
            { name: 'users' },
            { name: 'system.views' },
            { name: 'boards' },
          ],
        }),
        collection: (name: string) => ({
          deleteMany: async () => {
            cleared.push(name)
          },
        }),
        dropDatabase,
      },
    }

    await clearTestMongoDatabase(connection)
    expect(cleared).toEqual(['users', 'boards'])

    await dropTestMongoDatabase(connection)
    expect(dropDatabase).toHaveBeenCalledTimes(1)
    expect(createIntegrationSetup).toBeTypeOf('function')
  })
})
