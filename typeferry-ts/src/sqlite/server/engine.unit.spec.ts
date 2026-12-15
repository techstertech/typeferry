import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'

import { ClientNode, Server, type TypeFerrySocket } from '../../server'
import { Presentation, ServerEvents } from '../../utils'
import {
  SQLITE_LIVE_EVENT,
  SQLITE_LIVE_ORDERED_WINDOW_CAPABILITY,
  SQLITE_LIVE_RESYNC_METHOD,
  SQLITE_LIVE_SUBSCRIBE_METHOD,
  SQLITE_LIVE_UNSUBSCRIBE_METHOD,
  sqliteLivePublication,
  type SqliteLiveRow,
} from '../index'
import { defineSqliteLivePublication } from './publication'
import { createTypeFerrySqlite } from './sqlite'
import type { TypeFerrySqlite } from './types'

interface TodoRow extends SqliteLiveRow {
  readonly id: string
  readonly ownerId: string
  readonly title: string
}

const todosPublicationDescriptor = sqliteLivePublication<
  { readonly ownerId: string },
  TodoRow
>()('todos.mine')

const orderedTodosDescriptor = sqliteLivePublication<
  Record<string, never>,
  TodoRow
>()('todos.ordered')

const publicTodosDescriptor = sqliteLivePublication<
  Record<string, never>,
  TodoRow
>()('todos.public')

function createServerInstance(): Server {
  return new Server({
    host: '127.0.0.1',
    port: 0,
    globalInstance: false,
  })
}

function createTestSocket(options?: {
  bufferedBytes?: () => number
  onClose?: (code?: number, reason?: string) => void
  onSend?: (payload: string) => void
}): TypeFerrySocket {
  return {
    readyState: 1,
    get bufferedAmount() {
      return options?.bufferedBytes?.() ?? 0
    },
    send(payload: string) {
      options?.onSend?.(payload)
    },
    close(code?: number, reason?: string) {
      options?.onClose?.(code, reason)
    },
  }
}

describe('SqliteLiveEngine registration, security, and backpressure', () => {
  const handles: TypeFerrySqlite[] = []
  const servers: Server[] = []

  afterEach(async () => {
    while (handles.length > 0) {
      const handle = handles.pop()
      await handle?.close()
    }

    while (servers.length > 0) {
      const server = servers.pop()
      await server?.close()
    }
  })

  it('enforces WebSocket transport, protected default, ordered capability, and clean close', async () => {
    const server = createServerInstance()
    servers.push(server)

    const protectedPub = defineSqliteLivePublication(todosPublicationDescriptor, {
      tables: ['todos'],
      args: z.object({ ownerId: z.string() }),
      authorize: ({ client }, args) => {
        if (client.userId !== args.ownerId) {
          throw new Error('forbidden owner')
        }
        return { ownerId: args.ownerId }
      },
      query: (db, scope) =>
        db
          .prepare('SELECT id, owner_id AS ownerId, title FROM todos WHERE owner_id = ?')
          .all(scope.ownerId) as unknown as readonly TodoRow[],
    })

    const orderedPub = defineSqliteLivePublication(orderedTodosDescriptor, {
      tables: ['todos'],
      args: z.object({}),
      protected: false,
      ordered: true,
      authorize: () => null,
      query: db =>
        db
          .prepare('SELECT id, owner_id AS ownerId, title FROM todos ORDER BY id ASC')
          .all() as unknown as readonly TodoRow[],
    })

    const publicPub = defineSqliteLivePublication(publicTodosDescriptor, {
      tables: ['todos'],
      args: z.object({}),
      protected: false,
      authorize: () => null,
      query: db =>
        db
          .prepare('SELECT id, owner_id AS ownerId, title FROM todos')
          .all() as unknown as readonly TodoRow[],
    })

    const sqlite = createTypeFerrySqlite({
      path: ':memory:',
      schema: 'CREATE TABLE todos (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, title TEXT NOT NULL) STRICT;',
      server,
      live: {
        publications: [protectedPub, orderedPub, publicPub],
      },
    })
    handles.push(sqlite)

    const subscribeMethod = server.methods.get(SQLITE_LIVE_SUBSCRIBE_METHOD)
    expect(subscribeMethod?.isSensitive).toBe(true)
    expect(server.methods.get(SQLITE_LIVE_RESYNC_METHOD)?.isSensitive).toBe(true)
    expect(server.methods.get(SQLITE_LIVE_UNSUBSCRIBE_METHOD)?.isSensitive).toBe(true)

    // 1. Reject HTTP node without socket.
    await expect(
      subscribeMethod?.exec(
        {
          subscriptionId: 'sub-1',
          publication: 'todos.public',
          args: {},
        },
        new ClientNode(server),
      ),
    ).rejects.toThrow('active WebSocket')

    // 2. Reject unauthenticated WebSocket peer on default protected publication.
    const unauthNode = new ClientNode(server, createTestSocket())
    await expect(
      subscribeMethod?.exec(
        {
          subscriptionId: 'sub-2',
          publication: 'todos.mine',
          args: { ownerId: 'u-1' },
        },
        unauthNode,
      ),
    ).rejects.toThrow('forbidden')

    // 3. Allow unauthenticated WebSocket peer on explicit `protected: false`.
    const publicSnapshot = await subscribeMethod?.exec(
      {
        subscriptionId: 'sub-3',
        publication: 'todos.public',
        args: {},
      },
      unauthNode,
    )
    expect(publicSnapshot).toMatchObject({
      subscriptionId: 'sub-3',
      ordered: false,
      rows: [],
    })

    // 4. Reject ordered publication when client omits ordered capability.
    await expect(
      subscribeMethod?.exec(
        {
          subscriptionId: 'sub-4',
          publication: 'todos.ordered',
          args: {},
        },
        unauthNode,
      ),
    ).rejects.toThrow('capability negotiation')

    const orderedSnapshot = await subscribeMethod?.exec(
      {
        subscriptionId: 'sub-4',
        publication: 'todos.ordered',
        args: {},
        capabilities: [SQLITE_LIVE_ORDERED_WINDOW_CAPABILITY],
      },
      unauthNode,
    )
    expect(orderedSnapshot).toMatchObject({
      subscriptionId: 'sub-4',
      ordered: true,
    })

    // 5. Cleanly unregister reserved server methods and event on close().
    await sqlite.close()
    expect(server.methods.has(SQLITE_LIVE_SUBSCRIBE_METHOD)).toBe(false)
    expect(server.methods.has(SQLITE_LIVE_RESYNC_METHOD)).toBe(false)
    expect(server.methods.has(SQLITE_LIVE_UNSUBSCRIBE_METHOD)).toBe(false)
    expect(server.events.has(SQLITE_LIVE_EVENT)).toBe(false)
  })

  it('aborts pending authorization on logout and disconnects slow consumers with 1013', async () => {
    const server = createServerInstance()
    servers.push(server)

    let releaseAuth: (() => void) | undefined
    let observedAbort = false

    const slowAuthPub = defineSqliteLivePublication(todosPublicationDescriptor, {
      tables: ['todos'],
      args: z.object({ ownerId: z.string() }),
      authorize: async ({ signal }, args) => {
        signal.addEventListener('abort', () => {
          observedAbort = true
        })
        await new Promise<void>(resolve => {
          releaseAuth = resolve
        })
        return { ownerId: args.ownerId }
      },
      query: () => [],
    })

    const publicPub = defineSqliteLivePublication(publicTodosDescriptor, {
      tables: ['todos'],
      args: z.object({}),
      protected: false,
      authorize: () => null,
      query: db =>
        db
          .prepare('SELECT id, owner_id AS ownerId, title FROM todos')
          .all() as unknown as readonly TodoRow[],
    })

    const sqlite = createTypeFerrySqlite({
      path: ':memory:',
      schema: 'CREATE TABLE todos (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, title TEXT NOT NULL) STRICT;',
      server,
      live: {
        publications: [slowAuthPub, publicPub],
        maxBufferedBytes: 64,
        slowConsumerGraceMs: 25,
      },
    })
    handles.push(sqlite)

    const subscribeMethod = server.methods.get(SQLITE_LIVE_SUBSCRIBE_METHOD)
    const authNode = new ClientNode(server, createTestSocket())
    authNode.authenticated = true
    authNode.setContext({ user: { _id: 'u-1' } })

    const pendingSub = subscribeMethod?.exec(
      {
        subscriptionId: 'sub-logout',
        publication: 'todos.mine',
        args: { ownerId: 'u-1' },
      },
      authNode,
    )

    for (let attempt = 0; !releaseAuth && attempt < 20; attempt += 1) {
      await Promise.resolve()
    }
    expect(releaseAuth).toBeDefined()

    server.emit(ServerEvents.LOGOUT, authNode)
    releaseAuth?.()

    await expect(pendingSub).rejects.toThrow('cancelled')
    expect(observedAbort).toBe(true)

    // Slow-consumer backpressure: exceed maxBufferedBytes and verify 1013 socket closure.
    let currentBufferedBytes = 0
    let closedWith: { code?: number | undefined; reason?: string | undefined } | null = null
    const sentFrames: Record<string, unknown>[] = []

    const slowNode = new ClientNode(
      server,
      createTestSocket({
        bufferedBytes: () => currentBufferedBytes,
        onSend: raw => {
          sentFrames.push(Presentation.decode<Record<string, unknown>>(raw))
        },
        onClose: (code, reason) => {
          closedWith = { code, reason }
        },
      }),
    )

    await subscribeMethod?.exec(
      {
        subscriptionId: 'sub-slow',
        publication: 'todos.public',
        args: {},
      },
      slowNode,
    )

    currentBufferedBytes = 1024
    sqlite.transaction(db => {
      db.prepare('INSERT INTO todos (id, owner_id, title) VALUES (?, ?, ?)').run(
        't-1',
        'u-1',
        'Backpressure',
      )
    })

    await new Promise(resolve => setTimeout(resolve, 60))

    expect(closedWith).toEqual({
      code: 1013,
      reason: 'SQLite live resync required',
    })
  })

  it('rejects resync calls after engine close', async () => {
    const server = createServerInstance()
    servers.push(server)

    const publicPub = defineSqliteLivePublication(publicTodosDescriptor, {
      tables: ['todos'],
      args: z.object({}),
      protected: false,
      authorize: () => null,
      query: db =>
        db
          .prepare('SELECT id, owner_id AS ownerId, title FROM todos')
          .all() as unknown as readonly TodoRow[],
    })

    const sqlite = createTypeFerrySqlite({
      path: ':memory:',
      schema: 'CREATE TABLE todos (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, title TEXT NOT NULL) STRICT;',
      server,
      live: {
        publications: [publicPub],
      },
    })
    handles.push(sqlite)

    const subscribeMethod = server.methods.get(SQLITE_LIVE_SUBSCRIBE_METHOD)!
    const resyncMethod = server.methods.get(SQLITE_LIVE_RESYNC_METHOD)!
    const node = new ClientNode(server, createTestSocket())

    const snapshot = (await subscribeMethod.exec(
      {
        subscriptionId: 'sub-close-check',
        publication: 'todos.public',
        args: {},
      },
      node,
    )) as { readonly generation: string }

    await sqlite.close()

    await expect(
      resyncMethod.exec(
        {
          subscriptionId: 'sub-close-check',
          staleGeneration: snapshot.generation,
        },
        node,
      ),
    ).rejects.toThrow('closed')
  })

  it('re-authorizes cached resyncs, stops revoked observers on resync failure, and drops deltas when unauthenticated', async () => {
    const server = createServerInstance()
    servers.push(server)

    let allowUser1 = true
    const authPub = defineSqliteLivePublication(todosPublicationDescriptor, {
      tables: ['todos'],
      args: z.object({ ownerId: z.string() }),
      authorize: ({ client }, args) => {
        if (!allowUser1 || client.userId !== args.ownerId) {
          throw new Error('forbidden owner')
        }
        return { ownerId: args.ownerId }
      },
      query: (db, scope) =>
        db
          .prepare('SELECT id, owner_id AS ownerId, title FROM todos WHERE owner_id = ?')
          .all(scope.ownerId) as unknown as readonly TodoRow[],
    })

    const sqlite = createTypeFerrySqlite({
      path: ':memory:',
      schema: 'CREATE TABLE todos (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, title TEXT NOT NULL) STRICT;',
      server,
      live: {
        publications: [authPub],
      },
    })
    handles.push(sqlite)

    const subscribeMethod = server.methods.get(SQLITE_LIVE_SUBSCRIBE_METHOD)!
    const resyncMethod = server.methods.get(SQLITE_LIVE_RESYNC_METHOD)!
    const sentFrames: Record<string, unknown>[] = []
    const node = new ClientNode(
      server,
      createTestSocket({
        onSend: raw => {
          sentFrames.push(Presentation.decode<Record<string, unknown>>(raw))
        },
      }),
    )
    node.authenticated = true
    node.setContext({ user: { _id: 'u-1' } })

    const snapshot = (await subscribeMethod.exec(
      {
        subscriptionId: 'sub-reauth',
        publication: 'todos.mine',
        args: { ownerId: 'u-1' },
      },
      node,
    )) as { readonly generation: string }

    // First resync populates resyncSnapshots cache for `sub-reauth:${snapshot.generation}`.
    await resyncMethod.exec(
      {
        subscriptionId: 'sub-reauth',
        staleGeneration: snapshot.generation,
      },
      node,
    )

    // Revoke authorization and call resync again with the same key; cached snapshot must NOT bypass authorize().
    allowUser1 = false
    await expect(
      resyncMethod.exec(
        {
          subscriptionId: 'sub-reauth',
          staleGeneration: snapshot.generation,
        },
        node,
      ),
    ).rejects.toThrow('forbidden owner')

    // Subsequent DB writes must NOT emit deltas to the stopped subscription.
    const countAfterDenial = sentFrames.length
    sqlite.transaction(db => {
      db.prepare('INSERT INTO todos (id, owner_id, title) VALUES (?, ?, ?)').run(
        't-denied',
        'u-1',
        'Should not deliver',
      )
    })
    expect(sentFrames.length).toBe(countAfterDenial)

    // Defense-in-depth in deliver(): if node.authenticated becomes false without LOGOUT/DISCONNECTION, drop delta and stop.
    allowUser1 = true
    await subscribeMethod.exec(
      {
        subscriptionId: 'sub-unauth-deliver',
        publication: 'todos.mine',
        args: { ownerId: 'u-1' },
      },
      node,
    )

    const beforeDrop = sentFrames.length
    node.isAuthenticated = false
    sqlite.transaction(db => {
      db.prepare('INSERT INTO todos (id, owner_id, title) VALUES (?, ?, ?)').run(
        't-unauth',
        'u-1',
        'Dropped delta',
      )
    })
    expect(sentFrames.length).toBe(beforeDrop)
  })

  it('keeps __proto__ SQLite column aliases safe from Object.prototype pollution', async () => {
    const server = createServerInstance()
    servers.push(server)

    const protoPub = defineSqliteLivePublication(publicTodosDescriptor, {
      tables: ['todos'],
      args: z.object({}),
      protected: false,
      authorize: () => null,
      query: db =>
        db
          .prepare('SELECT id, owner_id AS ownerId, title, title AS "__proto__" FROM todos')
          .all() as unknown as readonly TodoRow[],
    })

    const sqlite = createTypeFerrySqlite({
      path: ':memory:',
      schema: 'CREATE TABLE todos (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, title TEXT NOT NULL) STRICT;',
      server,
      live: {
        publications: [protoPub],
      },
    })
    handles.push(sqlite)

    sqlite.transaction(db => {
      db.prepare('INSERT INTO todos (id, owner_id, title) VALUES (?, ?, ?)').run(
        't-proto',
        'u-1',
        'Safe',
      )
    })

    const subscribeMethod = server.methods.get(SQLITE_LIVE_SUBSCRIBE_METHOD)!
    const node = new ClientNode(server, createTestSocket())
    const snapshot = (await subscribeMethod.exec(
      {
        subscriptionId: 'sub-proto',
        publication: 'todos.public',
        args: {},
      },
      node,
    )) as { readonly rows: readonly Record<string, unknown>[] }

    expect(snapshot.rows).toHaveLength(1)
    expect(Object.isFrozen(snapshot.rows[0])).toBe(true)
    expect(Object.getPrototypeOf(snapshot.rows[0])).toBe(Object.prototype)
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined()
  })

  it('invalidates cached resync snapshots when authorize() scope changes across resync', async () => {
    const server = createServerInstance()
    servers.push(server)
    let activeTenant = 'u-1'

    const scopedPub = defineSqliteLivePublication(todosPublicationDescriptor, {
      tables: ['todos'],
      args: z.object({ ownerId: z.string() }),
      authorize: () => ({ ownerId: activeTenant }),
      query: (db, scope) =>
        db
          .prepare('SELECT id, owner_id AS ownerId, title FROM todos WHERE owner_id = ?')
          .all((scope as { ownerId: string }).ownerId) as unknown as readonly TodoRow[],
    })

    const sqlite = createTypeFerrySqlite({
      path: ':memory:',
      schema: 'CREATE TABLE todos (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, title TEXT NOT NULL) STRICT;',
      server,
      live: { publications: [scopedPub] },
    })
    handles.push(sqlite)

    sqlite.transaction(db => {
      db.prepare('INSERT INTO todos (id, owner_id, title) VALUES (?, ?, ?)').run('t1', 'u-1', 'User 1 Todo')
      db.prepare('INSERT INTO todos (id, owner_id, title) VALUES (?, ?, ?)').run('t2', 'u-2', 'User 2 Todo')
    })

    const subscribeMethod = server.methods.get(SQLITE_LIVE_SUBSCRIBE_METHOD)!
    const resyncMethod = server.methods.get(SQLITE_LIVE_RESYNC_METHOD)!
    const node = new ClientNode(server, createTestSocket())
    node.authenticated = true
    const subSnap = (await subscribeMethod.exec(
      { subscriptionId: 'sub-scope', publication: 'todos.mine', args: { ownerId: 'u-1' } },
      node,
    )) as { generation: string; rows: readonly TodoRow[] }
    expect(subSnap.rows.map(r => r.id)).toEqual(['t1'])

    // Populate resyncSnapshots cache with initial u-1 scope.
    const firstResync = (await resyncMethod.exec(
      { subscriptionId: 'sub-scope', staleGeneration: subSnap.generation },
      node,
    )) as { generation: string; rows: readonly TodoRow[] }
    expect(firstResync.rows.map(r => r.id)).toEqual(['t1'])

    // Even if client requests the cached key again, changed authorize() scope forces fresh query.
    activeTenant = 'u-2'
    const resynced = (await resyncMethod.exec(
      { subscriptionId: 'sub-scope', staleGeneration: subSnap.generation },
      node,
    )) as { rows: readonly TodoRow[] }
    expect(resynced.rows.map(r => r.id)).toEqual(['t2'])
  })
})
