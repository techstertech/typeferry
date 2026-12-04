// @vitest-environment jsdom

import { renderHook, waitFor } from '@testing-library/react'
import React, { type ReactNode } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import NodeWebSocket from 'ws'
import { z } from 'zod'

import { Client } from '../../client'
import { ClientProvider } from '../../react'
import { Server } from '../../server'
import { ClientEvents, ServerEvents } from '../../utils'
import {
  SqliteLiveStatus,
  sqliteLivePublication,
  type SqliteLiveRow,
} from '../index'
import {
  createTypeFerrySqlite,
  defineSqliteLivePublication,
  type TypeFerrySqlite,
} from '../server'
import { useSqliteLivePublication } from './index'

interface CounterRow extends SqliteLiveRow {
  readonly id: number
  readonly label: string
  readonly count: number
}

const countersPublication = sqliteLivePublication<
  { readonly minCount: number },
  CounterRow
>()('counters.active')

describe('useSqliteLivePublication real-server integration', () => {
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
  })

  it('renders initial SQLite rows and reacts to committed writes over a real WebSocket', async () => {
    globalThis.WebSocket = NodeWebSocket as unknown as typeof WebSocket

    const server = await new Promise<Server>((resolve, reject) => {
      const instance = new Server({
        host: '127.0.0.1',
        port: 0,
        globalInstance: false,
        origins: ['http://localhost'],
        allowOriginless: true,
        ws: { allowOriginless: true },
      })
      instance.once(ServerEvents.READY, () => resolve(instance))
      instance.once(Server.ERROR_EVENT, error => reject(error))
    })
    servers.push(server)

    const publication = defineSqliteLivePublication(countersPublication, {
      tables: ['counters'],
      args: z.object({ minCount: z.number().int() }),
      protected: false,
      ordered: true,
      authorize: () => null,
      query: (db, _scope, args) =>
        db
          .prepare(
            'SELECT id, label, count FROM counters WHERE count >= ? ORDER BY count DESC, id ASC',
          )
          .all(args.minCount) as unknown as readonly CounterRow[],
    })

    const sqlite = createTypeFerrySqlite({
      path: ':memory:',
      schema:
        'CREATE TABLE counters (id INTEGER PRIMARY KEY, label TEXT NOT NULL, count INTEGER NOT NULL) STRICT;',
      server,
      live: {
        publications: [publication],
      },
    })
    sqliteHandles.push(sqlite)

    sqlite.transaction(db => {
      db.prepare('INSERT INTO counters (id, label, count) VALUES (?, ?, ?)').run(
        1,
        'Clicks',
        5,
      )
    })

    const client = await new Promise<Client>((resolve, reject) => {
      const instance = new Client({
        host: '127.0.0.1',
        port: server.port,
      })
      instance.once(ClientEvents.INITIALIZED, () => resolve(instance))
      instance.once(ClientEvents.ERROR, error => reject(error))
    })
    clients.push(client)

    const wrapper = ({ children }: { readonly children: ReactNode }) => (
      <ClientProvider clientInstance={client}>
        <React.StrictMode>{children}</React.StrictMode>
      </ClientProvider>
    )

    const { result, unmount } = renderHook(
      () =>
        useSqliteLivePublication({
          publication: countersPublication,
          args: { minCount: 3 },
        }),
      { wrapper },
    )

    await waitFor(() => {
      expect(result.current.status).toBe(SqliteLiveStatus.READY)
      expect(result.current.rows).toEqual([
        { id: 1, label: 'Clicks', count: 5 },
      ])
    })

    sqlite.transaction(db => {
      db.prepare('INSERT INTO counters (id, label, count) VALUES (?, ?, ?)').run(
        2,
        'Views',
        12,
      )
      db.prepare('UPDATE counters SET count = ? WHERE id = ?').run(1, 1)
    })

    await waitFor(() => {
      expect(result.current.rows).toEqual([
        { id: 2, label: 'Views', count: 12 },
      ])
    })

    unmount()
  })
})
