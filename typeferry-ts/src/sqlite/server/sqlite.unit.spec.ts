import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'

import { sqliteLivePublication, type SqliteLiveDelta, type SqliteLiveRow } from '../index'
import { SqliteLiveObserver } from './observer'
import { defineSqliteLivePublication } from './publication'
import { SqliteTableChangeSource } from './source'
import { createTypeFerrySqlite } from './sqlite'
import type { TypeFerrySqlite } from './types'

interface BoardRow extends SqliteLiveRow {
  readonly id: string
  readonly name: string
}

interface CardWithBoardRow extends SqliteLiveRow {
  readonly id: string
  readonly title: string
  readonly priority: number
  readonly boardName: string
}

const SCHEMA_SQL = `
  CREATE TABLE boards (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL
  ) STRICT;

  CREATE TABLE cards (
    id TEXT PRIMARY KEY,
    board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    priority INTEGER NOT NULL
  ) STRICT;
`

describe('createTypeFerrySqlite, transactions, source, and observer', () => {
  const tempDirs: string[] = []
  const handles: TypeFerrySqlite[] = []

  afterEach(async () => {
    while (handles.length > 0) {
      const handle = handles.pop()
      await handle?.close()
    }

    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) {
        await rm(dir, { force: true, recursive: true })
      }
    }
  })

  it('configures WAL and safety pragmas on file-backed DBs while keeping sqlite_master clean', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tf-sqlite-unit-'))
    tempDirs.push(dir)
    const dbPath = path.join(dir, 'local.db')

    const sqlite = createTypeFerrySqlite({
      path: dbPath,
      schema: SCHEMA_SQL,
    })
    handles.push(sqlite)

    const journalMode = sqlite.db.prepare('PRAGMA journal_mode').get() as {
      readonly journal_mode: string
    }
    const foreignKeys = sqlite.db.prepare('PRAGMA foreign_keys').get() as {
      readonly foreign_keys: number
    }
    const busyTimeout = sqlite.db.prepare('PRAGMA busy_timeout').get() as {
      readonly timeout: number
    }
    const synchronous = sqlite.db.prepare('PRAGMA synchronous').get() as {
      readonly synchronous: number
    }

    expect(journalMode.journal_mode.toLowerCase()).toBe('wal')
    expect(foreignKeys.foreign_keys).toBe(1)
    expect(busyTimeout.timeout).toBe(5000)
    // SQLite synchronous NORMAL === 1
    expect(synchronous.synchronous).toBe(1)

    const persistedInternalObjects = sqlite.db
      .prepare("SELECT name, type FROM main.sqlite_master WHERE name LIKE '__tf_%'")
      .all()

    expect(persistedInternalObjects).toEqual([])
  })

  it('closes owned DatabaseSync when startup DDL or watched-table validation fails', () => {
    expect(() =>
      createTypeFerrySqlite({
        path: ':memory:',
        schema: 'CREATE TABLE invalid_sql (',
      }),
    ).toThrow()

    const externalDb = new DatabaseSync(':memory:')
    expect(() =>
      createTypeFerrySqlite({
        db: externalDb,
        closeExternalDb: false,
        schema: 'CREATE TABLE invalid_sql (',
      }),
    ).toThrow()

    expect(externalDb.isOpen).toBe(true)
    externalDb.close()
  })

  it('supports nested SAVEPOINT transactions and suppresses notifications on rollback', async () => {
    const sqlite = createTypeFerrySqlite({
      path: ':memory:',
      schema: SCHEMA_SQL,
    })
    handles.push(sqlite)

    const source = new SqliteTableChangeSource(sqlite.db, ['boards', 'cards'])
    const flushedBatches: string[][] = []
    source.subscribe(['boards', 'cards'], dirtyTables => {
      flushedBatches.push([...dirtyTables].sort())
    })

    const persistedTriggers = sqlite.db
      .prepare("SELECT name FROM main.sqlite_master WHERE type = 'trigger'")
      .all()
    expect(persistedTriggers).toEqual([])

    // 1. Full outer transaction rollback emits zero notifications.
    expect(() =>
      sqlite.transaction(db => {
        db.prepare('INSERT INTO boards (id, name) VALUES (?, ?)').run('b-rollback', 'Discard')
        throw new Error('abort outer')
      }),
    ).toThrow('abort outer')
    source.flush()
    expect(flushedBatches).toEqual([])

    // 2. Nested savepoint rollback discards inner write while outer write commits and flushes once.
    sqlite.transaction(db => {
      db.prepare('INSERT INTO boards (id, name) VALUES (?, ?)').run('b-keep', 'Keep')

      expect(() =>
        sqlite.transaction(innerDb => {
          innerDb
            .prepare('INSERT INTO cards (id, board_id, title, priority) VALUES (?, ?, ?, ?)')
            .run('c-discard', 'b-keep', 'Dropped card', 1)
          throw new Error('abort savepoint')
        }),
      ).toThrow('abort savepoint')
    })
    source.flush()

    expect(flushedBatches).toEqual([['boards']])
    expect(sqlite.db.prepare('SELECT id FROM cards').all()).toEqual([])

    // 3. Manual BEGIN / ROLLBACK across an async tick emits nothing; manual BEGIN / COMMIT flushes.
    sqlite.db.exec('BEGIN')
    sqlite.db
      .prepare('INSERT INTO cards (id, board_id, title, priority) VALUES (?, ?, ?, ?)')
      .run('c-async-rb', 'b-keep', 'Async rollback', 2)
    await new Promise(resolve => setTimeout(resolve, 15))
    sqlite.db.exec('ROLLBACK')
    await new Promise(resolve => setTimeout(resolve, 15))

    expect(flushedBatches).toEqual([['boards']])

    sqlite.db.exec('BEGIN')
    sqlite.db
      .prepare('INSERT INTO cards (id, board_id, title, priority) VALUES (?, ?, ?, ?)')
      .run('c-async-ok', 'b-keep', 'Async commit', 3)
    await new Promise(resolve => setTimeout(resolve, 15))
    sqlite.db.exec('COMMIT')
    await new Promise(resolve => setTimeout(resolve, 15))

    expect(flushedBatches).toEqual([['boards'], ['cards']])
    source.close()
  })

  it('tracks JOIN, INSERT OR REPLACE, ON DELETE CASCADE, ordered splices, and blocks writes inside query()', () => {
    const sqlite = createTypeFerrySqlite({
      path: ':memory:',
      schema: SCHEMA_SQL,
    })
    handles.push(sqlite)

    const source = new SqliteTableChangeSource(sqlite.db, ['boards', 'cards'])

    sqlite.transaction(db => {
      db.prepare('INSERT INTO boards (id, name) VALUES (?, ?)').run('b-1', 'Engineering')
      db.prepare('INSERT INTO cards (id, board_id, title, priority) VALUES (?, ?, ?, ?)').run(
        'c-1',
        'b-1',
        'Spec',
        10,
      )
    })
    source.flush()

    // Verify PRAGMA query_only blocks accidental writes inside query() and restores write capability.
    const mutatingDescriptor = sqliteLivePublication<Record<string, never>, BoardRow>()(
      'boards.bad-writer',
    )
    const mutatingPublication = defineSqliteLivePublication(mutatingDescriptor, {
      tables: ['boards'],
      args: z.object({}),
      protected: false,
      authorize: () => null,
      query: db => {
        db.prepare('INSERT INTO boards (id, name) VALUES (?, ?)').run('b-illegal', 'Mutated')
        return []
      },
    })

    const badObserver = new SqliteLiveObserver({
      subscriptionId: 'sub-bad',
      generation: 'gen-bad',
      db: sqlite.db,
      publication: mutatingPublication,
      scope: null,
      args: {},
      source,
      maxSnapshotRows: 100,
      onDelta: () => undefined,
      onStale: () => undefined,
    })

    expect(() => badObserver.start()).toThrow(/readonly/iu)

    // Subsequent server writes must still work cleanly after query_only restoration.
    const unorderedDeltas: SqliteLiveDelta<CardWithBoardRow>[] = []
    const joinDescriptor = sqliteLivePublication<
      { readonly boardId: string },
      CardWithBoardRow
    >()('cards.with-board')
    const joinSelect = sqlite.db.prepare(`
      SELECT
        c.id AS id,
        c.title AS title,
        c.priority AS priority,
        b.name AS boardName
      FROM cards c
      JOIN boards b ON b.id = c.board_id
      WHERE c.board_id = ?
    `)
    const joinPublication = defineSqliteLivePublication(joinDescriptor, {
      tables: ['boards', 'cards'],
      args: z.object({ boardId: z.string() }),
      protected: false,
      authorize: () => null,
      query: (_db, _scope, args) =>
        joinSelect.all(args.boardId) as unknown as readonly CardWithBoardRow[],
    })

    const unorderedObserver = new SqliteLiveObserver({
      subscriptionId: 'sub-join',
      generation: 'gen-join',
      db: sqlite.db,
      publication: joinPublication,
      scope: null,
      args: { boardId: 'b-1' },
      source,
      maxSnapshotRows: 100,
      onDelta: delta => unorderedDeltas.push(delta as SqliteLiveDelta<CardWithBoardRow>),
      onStale: () => undefined,
    })

    const initial = unorderedObserver.start()
    expect(Object.getPrototypeOf(initial.rows[0])).toBe(Object.prototype)
    expect(initial.rows).toEqual([
      { id: 'c-1', title: 'Spec', priority: 10, boardName: 'Engineering' },
    ])

    // Ordered window observer on the same underlying tables.
    const orderedDeltas: SqliteLiveDelta<CardWithBoardRow>[] = []
    const orderedSelect = sqlite.db.prepare(`
      SELECT
        c.id AS id,
        c.title AS title,
        c.priority AS priority,
        b.name AS boardName
      FROM cards c
      JOIN boards b ON b.id = c.board_id
      WHERE c.board_id = ?
      ORDER BY c.priority DESC, c.id ASC
      LIMIT 5
    `)
    const orderedDescriptor = sqliteLivePublication<
      { readonly boardId: string },
      CardWithBoardRow
    >()('cards.ranked')
    const orderedPublication = defineSqliteLivePublication(orderedDescriptor, {
      tables: ['boards', 'cards'],
      args: z.object({ boardId: z.string() }),
      protected: false,
      ordered: true,
      authorize: () => null,
      query: (_db, _scope, args) =>
        orderedSelect.all(args.boardId) as unknown as readonly CardWithBoardRow[],
    })

    const orderedObserver = new SqliteLiveObserver({
      subscriptionId: 'sub-ordered',
      generation: 'gen-ordered',
      db: sqlite.db,
      publication: orderedPublication,
      scope: null,
      args: { boardId: 'b-1' },
      source,
      maxSnapshotRows: 100,
      onDelta: delta => orderedDeltas.push(delta as SqliteLiveDelta<CardWithBoardRow>),
      onStale: () => undefined,
    })
    orderedObserver.start()

    // Updating parent `boards.name` + inserting new card in ONE transaction batches atomically.
    sqlite.transaction(db => {
      db.prepare('UPDATE boards SET name = ? WHERE id = ?').run('Core Platform', 'b-1')
      db.prepare(
        'INSERT OR REPLACE INTO cards (id, board_id, title, priority) VALUES (?, ?, ?, ?)',
      ).run('c-2', 'b-1', 'Ship', 50)
    })
    source.flush()

    expect(unorderedDeltas).toHaveLength(1)
    expect(unorderedDeltas[0]?.sequence).toBe(1)
    expect(unorderedDeltas[0]?.operations).toEqual([
      {
        type: 'changed',
        row: { id: 'c-1', title: 'Spec', priority: 10, boardName: 'Core Platform' },
      },
      {
        type: 'added',
        row: { id: 'c-2', title: 'Ship', priority: 50, boardName: 'Core Platform' },
      },
    ])

    expect(orderedDeltas).toHaveLength(1)
    expect(orderedDeltas[0]?.operations).toEqual([
      {
        type: 'window-splice',
        index: 0,
        deleteCount: 1,
        rows: [
          { id: 'c-2', title: 'Ship', priority: 50, boardName: 'Core Platform' },
          { id: 'c-1', title: 'Spec', priority: 10, boardName: 'Core Platform' },
        ],
      },
    ])

    // Deleting parent board cascades to child cards and emits atomic removal deltas.
    sqlite.transaction(db => {
      db.prepare('DELETE FROM boards WHERE id = ?').run('b-1')
    })
    source.flush()

    expect(unorderedDeltas).toHaveLength(2)
    expect(unorderedDeltas[1]?.operations).toEqual([
      { type: 'removed', id: 'c-1' },
      { type: 'removed', id: 'c-2' },
    ])

    unorderedObserver.stop()
    orderedObserver.stop()
    source.close()
  })

  it('isolates post-commit listener failures, detaches nested mutable row fields, and tolerates external readOnly DBs', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tf-sqlite-ro-'))
    tempDirs.push(dir)
    const dbPath = path.join(dir, 'readonly-target.db')

    const writer = createTypeFerrySqlite({
      path: dbPath,
      pragmas: { wal: false },
      schema: SCHEMA_SQL,
    })
    handles.push(writer)

    // 1. External readOnly DatabaseSync on a DELETE-mode file must tolerate WAL/synchronous pragmas.
    const externalReadOnly = new DatabaseSync(dbPath, { readOnly: true })
    const readerRuntime = createTypeFerrySqlite({
      db: externalReadOnly,
      closeExternalDb: true,
    })
    handles.push(readerRuntime)
    expect(readerRuntime.db.isOpen).toBe(true)

    // 2. A throwing change-source listener must neither abort committed transaction() nor starve sibling listeners.
    const source = new SqliteTableChangeSource(writer.db, ['boards'])
    const healthyNotifications: string[][] = []

    source.subscribe(['boards'], () => {
      throw new Error('boom inside first listener')
    })
    source.subscribe(['boards'], dirty => {
      healthyNotifications.push([...dirty])
    })

    expect(() => source.flush()).not.toThrow()
    writer.db.prepare('INSERT INTO boards (id, name) VALUES (?, ?)').run('b-iso', 'Isolated')
    expect(() => source.flush()).not.toThrow()
    expect(healthyNotifications).toEqual([['boards']])

    // Also verify sqlite.transaction() returns its value cleanly even if a table was dropped inside DDL migration.
    const migrationServer = createTypeFerrySqlite({
      path: ':memory:',
      schema: SCHEMA_SQL,
    })
    handles.push(migrationServer)
    const result = migrationServer.transaction(db => {
      db.exec('DROP TABLE cards;')
      return 'migrated'
    })
    expect(result).toBe('migrated')

    // 3. In-place mutation of cached nested arrays or Uint8Array fields must still emit `changed` deltas.
    const mutableTags = ['v1']
    const binaryPayload = new Uint8Array([1, 2, 3])
    interface RichBoardRow extends BoardRow {
      readonly tags: readonly string[]
      readonly payload: Uint8Array
    }

    const richDescriptor = sqliteLivePublication<Record<string, never>, RichBoardRow>()(
      'boards.rich',
    )
    const richPublication = defineSqliteLivePublication(richDescriptor, {
      tables: ['boards'],
      args: z.object({}),
      protected: false,
      authorize: () => null,
      query: db => {
        const rows = db.prepare('SELECT id, name FROM boards').all() as unknown as BoardRow[]
        return rows.map(row => ({
          id: row.id,
          name: row.name,
          tags: mutableTags,
          payload: binaryPayload,
        }))
      },
    })

    const richDeltas: SqliteLiveDelta<RichBoardRow>[] = []
    const richObserver = new SqliteLiveObserver({
      subscriptionId: 'sub-rich',
      generation: 'gen-rich',
      db: writer.db,
      publication: richPublication,
      scope: null,
      args: {},
      source,
      maxSnapshotRows: 100,
      onDelta: delta => richDeltas.push(delta as SqliteLiveDelta<RichBoardRow>),
      onStale: () => undefined,
    })

    richObserver.start()

    // Mutate cached array in place before triggering a table update.
    mutableTags.push('v2')
    writer.db.prepare('UPDATE boards SET name = name WHERE id = ?').run('b-iso')
    source.flush()

    expect(richDeltas).toHaveLength(1)
    expect(richDeltas[0]?.operations[0]).toMatchObject({
      type: 'changed',
      row: {
        id: 'b-iso',
        tags: ['v1', 'v2'],
      },
    })

    richObserver.stop()
    source.close()
  })
})
