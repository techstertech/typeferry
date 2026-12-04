import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { build as viteBuild } from 'vite'
import { afterEach, describe, expect, it } from 'vitest'
import NodeWebSocket from 'ws'
import { z } from 'zod'

import { Client } from '../client'
import { Server } from '../server'
import { ClientEvents, ServerEvents } from '../utils'
import {
  SqliteLiveStatus,
  createSqliteLiveView,
  sqliteLivePublication,
  type SqliteLiveRow,
} from './index'
import {
  createTypeFerrySqlite,
  defineSqliteLivePublication,
  type TypeFerrySqlite,
} from './server'

interface TaskBoardItem extends SqliteLiveRow {
  readonly id: string
  readonly title: string
  readonly priority: number
  readonly projectName: string
}

const tasksByOwnerDescriptor = sqliteLivePublication<
  { readonly ownerId: string },
  TaskBoardItem
>()('tasks.by-owner')

const topTasksDescriptor = sqliteLivePublication<
  { readonly ownerId: string; readonly limit: number },
  TaskBoardItem
>()('tasks.top-ordered')

const SCHEMA_SQL = `
  CREATE TABLE projects (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    name TEXT NOT NULL
  ) STRICT;

  CREATE TABLE tasks (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    priority INTEGER NOT NULL,
    secret_note TEXT NOT NULL
  ) STRICT;

  CREATE INDEX idx_projects_owner ON projects(owner_id);
  CREATE INDEX idx_tasks_project_priority ON tasks(project_id, priority DESC, id ASC);
`

async function createTestServer(options?: {
  readonly authTokens?: Readonly<Record<string, string>>
}): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = new Server({
      host: '127.0.0.1',
      port: 0,
      globalInstance: false,
      origins: ['http://localhost'],
      allowOriginless: true,
      ws: { allowOriginless: true },
    })

    if (options?.authTokens) {
      const tokenMap = options.authTokens
      server.setAuth({
        auth: async ({ token }) => {
          if (!token) {
            throw new Error('Invalid token')
          }

          const userId = tokenMap[token]
          if (!userId) {
            throw new Error('Invalid token')
          }

          return {
            token,
            user: { _id: userId },
          }
        },
        logIn: async () => null,
      })
    }

    server.once(ServerEvents.READY, () => resolve(server))
    server.once(Server.ERROR_EVENT, error => reject(error))
  })
}

async function createConnectedClient(
  port: number,
  token?: string,
): Promise<Client> {
  globalThis.WebSocket = NodeWebSocket as unknown as typeof WebSocket

  return new Promise((resolve, reject) => {
    const client = new Client({
      host: '127.0.0.1',
      port,
      ...(token ? { initialContext: { token } } : {}),
    })

    client.once(ClientEvents.INITIALIZED, () => resolve(client))
    client.once(ClientEvents.ERROR, error => reject(error))
  })
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs

  while (Date.now() < deadline) {
    if (predicate()) {
      return
    }
    await new Promise(resolve => setTimeout(resolve, 10))
  }

  throw new Error('Timed out waiting for live SQLite condition')
}

describe('SQLite live views WebSocket, WAL, and Vite bundle integration', () => {
  const tempDirs: string[] = []
  const clients: Client[] = []
  const sqliteHandles: TypeFerrySqlite[] = []
  const servers: Server[] = []

  afterEach(async () => {
    while (clients.length > 0) {
      const client = clients.pop()
      await client?.close()
    }

    while (sqliteHandles.length > 0) {
      const sqlite = sqliteHandles.pop()
      await sqlite?.close()
    }

    while (servers.length > 0) {
      const server = servers.pop()
      await server?.close()
    }

    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) {
        await rm(dir, { force: true, recursive: true })
      }
    }
  })

  it('streams file-backed WAL JOIN queries, ordered windows, rollbacks, and reconnects over WebSocket', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'tf-sqlite-int-'))
    tempDirs.push(tempDir)
    const dbPath = path.join(tempDir, 'workspace.db')

    const server = await createTestServer({
      authTokens: {
        'token-alice': 'user-alice',
        'token-bob': 'user-bob',
      },
    })
    servers.push(server)

    const tasksByOwner = defineSqliteLivePublication(tasksByOwnerDescriptor, {
      tables: ['projects', 'tasks'],
      args: z.object({ ownerId: z.string() }),
      authorize: ({ client }, args) => {
        if (client.userId !== args.ownerId) {
          throw new Error('Forbidden owner scope')
        }
        return { ownerId: args.ownerId }
      },
      query: (db, scope) =>
        db
          .prepare(`
            SELECT
              t.id AS id,
              t.title AS title,
              t.priority AS priority,
              p.name AS projectName
            FROM tasks t
            JOIN projects p ON p.id = t.project_id
            WHERE p.owner_id = ?
          `)
          .all(scope.ownerId) as unknown as readonly TaskBoardItem[],
    })

    const topTasksOrdered = defineSqliteLivePublication(topTasksDescriptor, {
      tables: ['projects', 'tasks'],
      args: z.object({
        ownerId: z.string(),
        limit: z.number().int().min(1).max(20),
      }),
      ordered: true,
      authorize: ({ client }, args) => {
        if (client.userId !== args.ownerId) {
          throw new Error('Forbidden owner scope')
        }
        return { ownerId: args.ownerId }
      },
      query: (db, scope, args) =>
        db
          .prepare(`
            SELECT
              t.id AS id,
              t.title AS title,
              t.priority AS priority,
              p.name AS projectName
            FROM tasks t
            JOIN projects p ON p.id = t.project_id
            WHERE p.owner_id = ?
            ORDER BY t.priority DESC, t.id ASC
            LIMIT ?
          `)
          .all(scope.ownerId, args.limit) as unknown as readonly TaskBoardItem[],
    })

    const sqlite = createTypeFerrySqlite({
      path: dbPath,
      schema: SCHEMA_SQL,
      server,
      live: {
        publications: [tasksByOwner, topTasksOrdered],
      },
    })
    sqliteHandles.push(sqlite)

    sqlite.transaction(db => {
      db.prepare('INSERT INTO projects (id, owner_id, name) VALUES (?, ?, ?)').run(
        'p-alice',
        'user-alice',
        'Local First',
      )
      db.prepare('INSERT INTO projects (id, owner_id, name) VALUES (?, ?, ?)').run(
        'p-bob',
        'user-bob',
        'Bob Private',
      )
      db.prepare(
        'INSERT INTO tasks (id, project_id, title, priority, secret_note) VALUES (?, ?, ?, ?, ?)',
      ).run('t-1', 'p-alice', 'Initial task', 10, 'do-not-expose')
      db.prepare(
        'INSERT INTO tasks (id, project_id, title, priority, secret_note) VALUES (?, ?, ?, ?, ?)',
      ).run('t-bob', 'p-bob', 'Bob secret task', 99, 'bob-only')
    })

    const aliceClient = await createConnectedClient(server.port, 'token-alice')
    const bobClient = await createConnectedClient(server.port, 'token-bob')
    clients.push(aliceClient, bobClient)

    // Cross-principal subscription attempt must fail closed.
    const forbiddenView = createSqliteLiveView({
      client: bobClient,
      publication: tasksByOwnerDescriptor,
      args: { ownerId: 'user-alice' },
    })
    await forbiddenView.start()
    expect(forbiddenView.getSnapshot().status).toBe(SqliteLiveStatus.ERROR)
    await forbiddenView.stop()

    const aliceUnordered = createSqliteLiveView({
      client: aliceClient,
      publication: tasksByOwnerDescriptor,
      args: { ownerId: 'user-alice' },
    })
    const aliceOrdered = createSqliteLiveView({
      client: aliceClient,
      publication: topTasksDescriptor,
      args: { ownerId: 'user-alice', limit: 2 },
    })

    await Promise.all([aliceUnordered.start(), aliceOrdered.start()])

    expect(aliceUnordered.getSnapshot().rows).toEqual([
      {
        id: 't-1',
        title: 'Initial task',
        priority: 10,
        projectName: 'Local First',
      },
    ])
    expect(
      Object.prototype.hasOwnProperty.call(
        aliceUnordered.getSnapshot().rows[0],
        'secret_note',
      ),
    ).toBe(false)

    // Rolled-back transaction must never leak to connected WebSocket subscribers.
    let sawUnexpectedUpdate = false
    const unsubscribeWatch = aliceUnordered.subscribe(() => {
      if (
        aliceUnordered
          .getSnapshot()
          .rows.some(row => row.id === 't-rolled-back')
      ) {
        sawUnexpectedUpdate = true
      }
    })

    expect(() =>
      sqlite.transaction(db => {
        db.prepare(
          'INSERT INTO tasks (id, project_id, title, priority, secret_note) VALUES (?, ?, ?, ?, ?)',
        ).run('t-rolled-back', 'p-alice', 'Ghost', 999, 'never')
        throw new Error('rollback write')
      }),
    ).toThrow('rollback write')

    // Commit multi-table update + insert and verify ordered window-splice and JOIN projection.
    sqlite.transaction(db => {
      db.prepare('UPDATE projects SET name = ? WHERE id = ?').run(
        'SQLite Live',
        'p-alice',
      )
      db.prepare(
        'INSERT INTO tasks (id, project_id, title, priority, secret_note) VALUES (?, ?, ?, ?, ?)',
      ).run('t-2', 'p-alice', 'High priority', 50, 'hidden')
      db.prepare(
        'INSERT INTO tasks (id, project_id, title, priority, secret_note) VALUES (?, ?, ?, ?, ?)',
      ).run('t-3', 'p-alice', 'Medium priority', 30, 'hidden')
    })

    await waitFor(
      () =>
        aliceOrdered.getSnapshot().rows.length === 2 &&
        aliceOrdered.getSnapshot().rows[0]?.id === 't-2' &&
        aliceOrdered.getSnapshot().rows[1]?.id === 't-3',
    )

    unsubscribeWatch()
    expect(sawUnexpectedUpdate).toBe(false)
    expect(aliceOrdered.getSnapshot().rows).toEqual([
      {
        id: 't-2',
        title: 'High priority',
        priority: 50,
        projectName: 'SQLite Live',
      },
      {
        id: 't-3',
        title: 'Medium priority',
        priority: 30,
        projectName: 'SQLite Live',
      },
    ])

    // Simulate WebSocket drop while server writes a CASCADE delete, then verify reconnect resync.
    aliceClient.clientSocket.socket?.close()
    await waitFor(
      () => aliceUnordered.getSnapshot().status === SqliteLiveStatus.CONNECTING,
    )

    sqlite.transaction(db => {
      db.prepare('DELETE FROM projects WHERE id = ?').run('p-alice')
    })

    await waitFor(
      () =>
        aliceUnordered.getSnapshot().status === SqliteLiveStatus.READY &&
        aliceUnordered.getSnapshot().rows.length === 0,
    )
    expect(aliceOrdered.getSnapshot().rows).toEqual([])

    await Promise.all([aliceUnordered.stop(), aliceOrdered.stop()])
  })

  it('bundles typeferry/sqlite and typeferry/sqlite/react for the browser with zero node:* references', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'tf-sqlite-vite-'))
    tempDirs.push(tempDir)

    const packageRoot = path.resolve(import.meta.dirname, '../..')
    const entryFile = path.join(tempDir, 'entry.tsx')
    const outDir = path.join(tempDir, 'dist')

    await writeFile(
      entryFile,
      [
        "import { createSqliteLiveView, sqliteLivePublication } from 'typeferry/sqlite'",
        "import { useSqliteLivePublication } from 'typeferry/sqlite/react'",
        '',
        "export const pub = sqliteLivePublication<{ q: string }, { id: string; title: string }>()('items.search')",
        'export { createSqliteLiveView, useSqliteLivePublication }',
        '',
      ].join('\n'),
    )

    await viteBuild({
      root: tempDir,
      logLevel: 'silent',
      resolve: {
        alias: {
          'typeferry/': `${path.join(packageRoot, 'src')}/`,
        },
      },
      build: {
        outDir,
        minify: false,
        lib: {
          entry: entryFile,
          formats: ['es'],
          fileName: 'bundle',
        },
        rollupOptions: {
          external: ['react'],
        },
      },
    })

    const bundleSource = await readFile(path.join(outDir, 'bundle.mjs'), 'utf8')

    expect(bundleSource).toContain('sqlite:live:subscribe')
    expect(bundleSource).not.toContain('node:sqlite')
    expect(bundleSource).not.toContain('DatabaseSync')
  })
})
