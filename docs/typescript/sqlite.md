# SQLite Live Queries

The optional SQLite extension builds persistent, zero-daemon real-time local
applications on Node.js built-in `node:sqlite` (`DatabaseSync`) without adding
an ORM, query builder, or native C++ addon.

## Entry points and browser isolation

Import only the subpath that matches each runtime boundary so browser bundles
never load `node:sqlite`:

| Import | Environment | Responsibility |
| --- | --- | --- |
| `typeferry/sqlite` | Browser, shared `common/`, Node | Shared publication descriptors (`sqliteLivePublication`), wire types, and framework-independent `createSqliteLiveView` |
| `typeferry/sqlite/server` | Node.js server only | `createTypeFerrySqlite`, `DatabaseSync`, `transaction()`, `TEMP` change tracking, and `defineSqliteLivePublication` |
| `typeferry/sqlite/react` | Browser / React | `useSqliteLivePublication` hook |

Because `typeferry build` bundles servers with `platform: 'node'`, `node:sqlite`
works automatically without `build.server.external` entries.

## 1. Declare a shared publication contract (`common/`)

Clients subscribe by publication name and Zod-validated arguments. Every
materialized row must expose `id` as a non-empty `string` or safe integer
`number`:

```ts
// common/publications.ts
import { sqliteLivePublication, type SqliteLiveRow } from 'typeferry/sqlite'

export interface TaskItem extends SqliteLiveRow {
  readonly id: string
  readonly title: string
  readonly priority: number
  readonly projectName: string
}

export const TasksByOwner = sqliteLivePublication<
  { readonly ownerId: string },
  TaskItem
>()('tasks.by-owner')

export const TopTasksForOwner = sqliteLivePublication<
  { readonly ownerId: string; readonly limit: number },
  TaskItem
>()('tasks.top-ordered')
```

## 2. Configure SQLite and live publications (`server/`)

`createTypeFerrySqlite` opens or wraps a `DatabaseSync` handle, configures safe
local defaults (`journal_mode = WAL` on file-backed databases,
`foreign_keys = ON`, `busy_timeout = 5000`, `synchronous = NORMAL`), runs
optional startup DDL, and attaches live publications to a TypeFerry `Server`:

```ts
// server/db.ts
import { z } from 'zod'
import { Server } from 'typeferry/server'
import {
  createTypeFerrySqlite,
  defineSqliteLivePublication,
} from 'typeferry/sqlite/server'
import {
  TasksByOwner,
  TopTasksForOwner,
  type TaskItem,
} from '../common/publications'

export const server = new Server({ port: 8002, listen: false })

const taskRows = z.array(z.object({
  id: z.string().min(1),
  title: z.string(),
  priority: z.number().int(),
  projectName: z.string(),
}))

const tasksByOwner = defineSqliteLivePublication(TasksByOwner, {
  tables: ['projects', 'tasks'],
  args: z.object({ ownerId: z.string().min(1) }),
  authorize: ({ client }, args) => {
    if (client.userId !== args.ownerId) {
      throw new Error('Forbidden')
    }
    return { ownerId: args.ownerId }
  },
  query: (db, scope): readonly TaskItem[] => taskRows.parse(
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
      .all(scope.ownerId),
  ),
})

const topTasksForOwner = defineSqliteLivePublication(TopTasksForOwner, {
  tables: ['projects', 'tasks'],
  args: z.object({
    ownerId: z.string().min(1),
    limit: z.number().int().min(1).max(50),
  }),
  ordered: true,
  authorize: ({ client }, args) => {
    if (client.userId !== args.ownerId) {
      throw new Error('Forbidden')
    }
    return { ownerId: args.ownerId }
  },
  query: (db, scope, args): readonly TaskItem[] => taskRows.parse(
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
      .all(scope.ownerId, args.limit),
  ),
})

export const sqlite = createTypeFerrySqlite({
  path: './data/app.db',
  schema: `
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      name TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      priority INTEGER NOT NULL
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_projects_owner ON projects(owner_id);
    CREATE INDEX IF NOT EXISTS idx_tasks_project_priority
      ON tasks(project_id, priority DESC, id ASC);
  `,
  server,
  live: {
    publications: [tasksByOwner, topTasksForOwner],
  },
})
```

Configure [authentication](authentication.md) on this server, then call
`await server.start()` inside your startup function. Publications require
authentication by default. For single-user local tools, `protected: false`
disables that check. Both examples still check `client.userId`, so an anonymous
tool also needs its own authorization policy.

## 3. Mutate data with `sqlite.transaction()`

Use `sqlite.db` directly for native prepared statements, and wrap multi-step
writes in `sqlite.transaction(fn)`. Here `userId` comes from the authenticated server context.

```ts
sqlite.transaction(db => {
  db.prepare('INSERT INTO projects (id, owner_id, name) VALUES (?, ?, ?)').run(
    'proj-1',
    userId,
    'Roadmap',
  )
  db.prepare(
    'INSERT INTO tasks (id, project_id, title, priority) VALUES (?, ?, ?, ?)',
  ).run('task-1', 'proj-1', 'Ship local sync', 10)
})
```

- Outer calls use `BEGIN IMMEDIATE` / `COMMIT` and flush committed live deltas
  atomically as a single batch per observer.
- Nested `sqlite.transaction()` calls compose automatically with SQLite
  `SAVEPOINT` / `ROLLBACK TO SAVEPOINT`.
- Rolled-back transactions and rolled-back savepoints emit zero client deltas.
- Do not hold manual `BEGIN` statements open across `await` boundaries on a
  shared `DatabaseSync` connection.

## 4. Subscribe from React or framework-agnostic clients

### React (`typeferry/sqlite/react`)

```tsx
import { useSqliteLivePublication } from 'typeferry/sqlite/react'
import { TopTasksForOwner } from '../common/publications'

export function TaskList({ ownerId }: { readonly ownerId: string }) {
  const { status, rows, error, resync } = useSqliteLivePublication({
    publication: TopTasksForOwner,
    args: { ownerId, limit: 20 },
  })

  if (status === 'error') {
    return <button onClick={() => void resync()}>Retry ({error?.message})</button>
  }

  return (
    <ul>
      {rows.map(task => (
        <li key={task.id}>
          {task.projectName}: {task.title}
        </li>
      ))}
    </ul>
  )
}
```

### Framework-agnostic client (`typeferry/sqlite`)

Reuse the authenticated `client` and the current user’s `userId`.

```ts
import { createSqliteLiveView } from 'typeferry/sqlite'
import { TasksByOwner } from '../common/publications'

const view = createSqliteLiveView({
  client,
  publication: TasksByOwner,
  args: { ownerId: userId },
})

const unsubscribe = view.subscribe(() => {
  const { status, rows, error } = view.getSnapshot()
  console.log(status, rows.length, error)
})

await view.start()
// Later:
unsubscribe()
await view.stop()
```

## Consistency, limits, and shutdown

- **Zero persisted schema pollution**: Change tracking installs `temp.__tf_dirty`
  and `TEMP` triggers on the server connection only; `main.sqlite_master` is
  never modified.
- **Read-only publication guard**: Every `query(db, scope, args)` execution runs
  under `PRAGMA query_only = ON` so accidental writes inside a live query fail
  closed.
- **Single-process writer scope**: Version 1 observes writes committed through
  the server's `DatabaseSync` handle. External OS processes writing directly to
  the same `.db` file do not trigger live deltas unless `sqlite.flushLiveChanges()`
  is invoked around managed tables.
- **Capacity defaults**: `32` subscriptions per WebSocket connection, `10,000`
  rows per snapshot (`maxSnapshotRows`), `2 MiB` WebSocket buffer threshold
  (`maxBufferedBytes`), and `30,000 ms` slow-consumer recovery window before
  code `1013` disconnect.
- **Index watched queries**: Because `DatabaseSync` runs synchronously on the
  Node.js thread, index `WHERE`, `JOIN`, and `ORDER BY` columns on tables used
  by live publications.
- **Shutdown order**: Call `await sqlite.close()` before `await server.close()`
  so active authorizations, observers, and reserved RPC methods drain cleanly.
