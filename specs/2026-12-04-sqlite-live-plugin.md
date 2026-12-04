---
status: shipped
project: typeferry
project-root: /Users/leonardo/Repositories/typeferry
created: 2026-12-04
updated: 2026-12-04
owner: typescript-runtime
decision: decisions/2026-12-04-sqlite-live-queries-plugin.md
supersedes:
superseded-by:
implementation:
  commits:
    - 31f0439
    - 3946c6f
    - 3bcb5cd
    - 358642a
    - aaf46c4
    - c032654
    - 6f07d7d
    - c4911af
    - 1d510e4
  pull-request: https://github.com/techstertech/typeferry/pull/35
---

# Optional SQLite Live Queries Plugin

## Outcome

TypeScript TypeFerry applications can build persistent, zero-daemon real-time
local applications using Node.js built-in `node:sqlite` (`DatabaseSync`) by
importing `typeferry/sqlite`, `typeferry/sqlite/server`, and
`typeferry/sqlite/react`. Server code retains direct native `DatabaseSync` and
`StatementSync` access, defines named Zod-validated live SQL (Structured Query
Language) publications backed by `(db, scope, args) => rows` callbacks, and
streams authoritative snapshots plus atomic `added`, `changed`, `removed`, and
`window-splice` deltas over the existing TypeFerry WebSocket transport.
Applications that do not import `typeferry/sqlite/*` incur zero runtime overhead
and zero wire or behavioral changes.

## Problem and evidence

TypeFerry currently offers two data integrations in
`typeferry-ts/package.json`, leaving a gap for local desktop tools, developer
utilities, single-node self-hosted services, and LAN (Local Area Network)
applications:

- `typeferry/mongodb` (`typeferry-ts/src/mongodb/`) provides server-owned live
  publications (`MongoLiveEngine` and `MongoLiveView`), but requires an external
  MongoDB server configured as a replica set or sharded cluster
  (`decisions/2026-07-27-mongodb-live-views-mvp.md`).
- `typeferry/minimongo` (`typeferry-ts/src/minimongo/`) provides an immutable
  reactive document collection in memory (`LocalCollection`), but does not
  persist data across restarts or synchronize multiple clients
  (`decisions/2026-09-12-typeferry-local-document-store.md`).

Repository and runtime evidence gathered on Node.js `24.19.0`:

1. **Zero-addon SQLite runtime**: `typeferry-ts/package.json` already pins
   `"node": ">=24.19.0 <27"`. Node.js `24.19.0` ships `node:sqlite`
   (`DatabaseSync`, `StatementSync`, `Session`, `backup`). Because
   `createServerBuildOptions` in `typeferry-ts/src/application/server-build.ts`
   sets `platform: 'node'`, `esbuild` leaves `node:sqlite` external
   automatically without native C++ compilation or `build.server.external`
   configuration.
2. **ACID-aligned change detection without polling or schema pollution**:
   `DatabaseSync` supports `TEMP TABLE`, `TEMP TRIGGER`, `db.function()`,
   `db.isTransaction`, and `DELETE ... RETURNING`. In SQLite, `TEMP` tables
   participate in ACID (Atomicity, Consistency, Isolation, Durability)
   transactions and `SAVEPOINT` rollbacks while leaving `main.sqlite_master` and
   the persisted `.db` file untouched. A `TEMP TRIGGER` guarded by
   `WHEN NOT EXISTS (SELECT 1 FROM temp.__tf_dirty WHERE tbl = ...)` crosses
   from C into JavaScript at most once per table per transaction (~2 ms measured
   for a 10,000-row bulk `UPDATE`), and `ROLLBACK` automatically discards
   uncommitted markers from `temp.__tf_dirty`. Also, `ON DELETE CASCADE` and
   `INSERT OR REPLACE` fire `AFTER` triggers on affected tables under SQLite's
   default `recursive_triggers = OFF` setting.
3. **Read-only publication safety and row normalization**: `PRAGMA query_only = ON`
   causes `DatabaseSync` to reject accidental writes (`ERR_SQLITE_ERROR: attempt
   to write a readonly database`), preventing mutation feedback loops inside
   live query callbacks. `StatementSync.prototype.all()` returns null-prototype
   objects (`Object.create(null)`), which `EJSON.equals` handles via
   `Object.prototype.hasOwnProperty.call`, and which the server observer can
   normalize to plain frozen objects before caching and serialization.
4. **Proven live-view transport mechanics**: `MongoLiveEngine`
   (`typeferry-ts/src/mongodb/live/engine.ts`) and `MongoLiveView`
   (`typeferry-ts/src/mongodb/live/client.ts`) already establish TypeFerry's
   invariants for WebSocket-only subscription RPCs (Remote Procedure Calls),
   contiguous `generation + sequence` delivery, slow-consumer `bufferedBytes`
   eviction, reconnect resynchronization, and `ServerEvents.DISCONNECTION` /
   `ServerEvents.LOGOUT` cleanup.

## Scope and non-goals

### In scope

- Additive optional package subpaths in `typeferry-ts/package.json`:
  - `typeferry/sqlite` (browser-safe descriptors, shared wire types, and
    framework-independent `SqliteLiveView`)
  - `typeferry/sqlite/server` (`node:sqlite` registry, WAL (Write-Ahead Logging)
    pragmas, `transaction()` helper, `TEMP` change source, and
    `SqliteLiveEngine`)
  - `typeferry/sqlite/react` (`useSqliteLivePublication` hook)
- Zero new runtime or peer dependencies beyond existing `typeferry` dependencies
  (`zod`) and optional `react` peer dependency.
- Direct native `DatabaseSync` exposure (`sqlite.db`) following TypeFerry's
  driver-first architecture (`decisions/2026-04-21-typeferry-mongodb-driver-first-registry.md`).
- Safe local SQLite startup defaults (`journal_mode = WAL` for file-backed
  databases, `foreign_keys = ON`, `busy_timeout = 5000`, `synchronous = NORMAL`)
  and optional idempotent startup DDL (`schema`).
- Nestable synchronous `sqlite.transaction(fn)` helper using `BEGIN IMMEDIATE`
  for outer transactions and `SAVEPOINT` for nested calls, with immediate
  post-commit live notification flush.
- Named, Zod-validated, server-owned live publications defined via
  `(db, scope, args) => rows` callbacks (`defineSqliteLivePublication`),
  supporting `JOIN` queries, CTEs (Common Table Expressions), custom TypeScript
  projections, unordered sets (`added`, `changed`, `removed`), and ordered
  results (`ordered: true` via `window-splice`).
- Unit, real-WebSocket integration, Vite browser-bundle isolation, and consumer
  package verification suites, plus consumer documentation in
  `docs/typescript/sqlite.md`.

### Non-goals

- An ORM (Object-Relational Mapping), SQL query builder, schema-to-SQL compiler,
  or migration runner.
- Multi-process external SQLite writer detection (`fs.watch` or background
  `PRAGMA data_version` polling); a single Node.js `DatabaseSync` handle owns
  writes in v1.
- Client-side browser SQLite (WASM (WebAssembly) / OPFS (Origin Private File
  System)), Capacitor mobile SQLite, or offline mutation outbox / CRDT sync.
- Persistence backing for `typeferry/minimongo` (`LocalCollection`).
- Wire protocol changes in `PROTOCOL.md` or cross-language server parity in
  `typeferry-py` and `typeferry-go`.

## Contracts

### 1. Packaging and module boundaries

Add to `typeferry-ts/package.json`:

- `exports["./sqlite"]`:
  - `types`: `./dist/sqlite/index.d.ts`
  - `import`: `./dist/sqlite/index.js`
- `exports["./sqlite/server"]`:
  - `types`: `./dist/sqlite/server/index.d.ts`
  - `import`: `./dist/sqlite/server/index.js`
- `exports["./sqlite/react"]`:
  - `types`: `./dist/sqlite/react/index.d.ts`
  - `import`: `./dist/sqlite/react/index.js`

Module isolation invariants:

- `typeferry/sqlite` MUST NOT import `node:sqlite`, any `node:*` built-in,
  `react`, or `typeferry/server`. It depends only on `typeferry/client`,
  `typeferry/ejson`, and `typeferry/utils`.
- `typeferry/sqlite/react` MUST NOT import `node:sqlite`, any `node:*` built-in,
  or `typeferry/server`. It depends only on `react`, `typeferry/sqlite`,
  `typeferry/ejson`, and `typeferry/react`.
- `typeferry/sqlite/server` owns all `node:sqlite` imports and server-side live
  registration.
- Core entry points (`typeferry/client`, `typeferry/server`, `typeferry/react`,
  `typeferry/auth`, `typeferry/minimongo`, `typeferry/mongodb`) MUST NOT import
  `src/sqlite/*`.

### 2. Shared descriptors, row identity, and client view (`typeferry/sqlite`)

Reserved TypeFerry RPC and event names:

```ts
/** Reserved WebSocket RPC used to create a connection-owned SQLite live subscription. */
export const SQLITE_LIVE_SUBSCRIBE_METHOD = 'sqlite:live:subscribe' as const

/** Reserved WebSocket RPC used to replace a stale SQLite live subscription snapshot. */
export const SQLITE_LIVE_RESYNC_METHOD = 'sqlite:live:resync' as const

/** Reserved WebSocket RPC used to stop a connection-owned SQLite live subscription. */
export const SQLITE_LIVE_UNSUBSCRIBE_METHOD = 'sqlite:live:unsubscribe' as const

/** Reserved server-pushed event carrying SQLite live deltas and resync controls. */
export const SQLITE_LIVE_EVENT = 'sqlite:live:delta' as const

/** Client capability required before an ordered `window-splice` can be delivered. */
export const SQLITE_LIVE_ORDERED_WINDOW_CAPABILITY =
  'ordered-window-splice-v1' as const
```

Row identity and descriptor contracts:

```ts
/** Stable row key supported on the TypeFerry EJSON wire (non-empty string or safe integer). */
export type SqliteLiveId = string | number

/** Minimum row contract materialized by a SQLite live publication. */
export interface SqliteLiveRow {
  readonly id: SqliteLiveId
}

declare const SQLITE_LIVE_ARGS: unique symbol
declare const SQLITE_LIVE_ROW: unique symbol

/** Browser-safe publication contract shared between server and client. */
export interface SqliteLivePublicationDescriptor<
  TName extends string,
  TArgs,
  TRow extends SqliteLiveRow,
> {
  readonly name: TName
  readonly [SQLITE_LIVE_ARGS]?: TArgs
  readonly [SQLITE_LIVE_ROW]?: TRow
}

export type SqliteLiveArgsOf<TDescriptor> =
  TDescriptor extends SqliteLivePublicationDescriptor<string, infer TArgs, SqliteLiveRow>
    ? TArgs
    : never

export type SqliteLiveRowOf<TDescriptor> =
  TDescriptor extends SqliteLivePublicationDescriptor<string, unknown, infer TRow>
    ? TRow
    : never

/** Creates a typed, browser-safe SQLite live publication descriptor. */
export declare function sqliteLivePublication<
  TArgs,
  TRow extends SqliteLiveRow,
>(): <const TName extends string>(
  name: TName,
) => SqliteLivePublicationDescriptor<TName, TArgs, TRow>
```

Wire payload and client view contracts:

```ts
export interface SqliteLiveSnapshot<TRow extends SqliteLiveRow = SqliteLiveRow> {
  readonly subscriptionId: string
  readonly generation: string
  readonly sequence: number
  readonly ordered: boolean
  readonly rows: readonly TRow[]
}

export interface SqliteLiveWindowSpliceOperation<
  TRow extends SqliteLiveRow = SqliteLiveRow,
> {
  readonly type: 'window-splice'
  readonly index: number
  readonly deleteCount: number
  readonly rows: readonly TRow[]
}

export type SqliteLiveOperation<TRow extends SqliteLiveRow = SqliteLiveRow> =
  | { readonly type: 'added'; readonly row: TRow }
  | { readonly type: 'changed'; readonly row: TRow }
  | { readonly type: 'removed'; readonly id: SqliteLiveId }
  | SqliteLiveWindowSpliceOperation<TRow>

export interface SqliteLiveDelta<TRow extends SqliteLiveRow = SqliteLiveRow> {
  readonly type: 'delta'
  readonly subscriptionId: string
  readonly generation: string
  readonly sequence: number
  readonly operations: readonly SqliteLiveOperation<TRow>[]
}

export interface SqliteLiveResyncRequired {
  readonly type: 'resync-required'
  readonly subscriptionId: string
  readonly staleGeneration: string
}

export type SqliteLiveEvent<TRow extends SqliteLiveRow = SqliteLiveRow> =
  | SqliteLiveDelta<TRow>
  | SqliteLiveResyncRequired

export interface SqliteLiveViewSnapshot<TRow extends SqliteLiveRow> {
  readonly status: 'connecting' | 'ready' | 'resyncing' | 'stopped' | 'error'
  readonly rows: readonly TRow[]
  readonly error: Error | null
}

export interface CreateSqliteLiveViewOptions<
  TDescriptor extends SqliteLivePublicationDescriptor<string, unknown, SqliteLiveRow>,
> {
  readonly client: Client
  readonly publication: TDescriptor
  readonly args: SqliteLiveArgsOf<TDescriptor>
}

export declare class SqliteLiveView<
  TDescriptor extends SqliteLivePublicationDescriptor<string, unknown, SqliteLiveRow>,
> {
  readonly getSnapshot: () => SqliteLiveViewSnapshot<SqliteLiveRowOf<TDescriptor>>
  readonly subscribe: (listener: () => void) => () => void
  start(): Promise<void>
  resync(): Promise<void>
  stop(): Promise<void>
}

export declare function createSqliteLiveView<
  TDescriptor extends SqliteLivePublicationDescriptor<string, unknown, SqliteLiveRow>,
>(
  options: CreateSqliteLiveViewOptions<TDescriptor>,
): SqliteLiveView<TDescriptor>
```

Identity invariants:

- Every materialized row MUST expose `id` as either a non-empty `string` or a
  safe finite integer (`Number.isSafeInteger(id)`). Empty strings, `NaN`,
  floats, `bigint`, objects, or duplicate canonical IDs in one query result MUST
  fail closed on the server.
- Canonical map keys MUST use `EJSON.stringify(id, { canonical: true })` so
  string `"1"` and integer `1` never collide.

### 3. Server runtime, transactions, and publications (`typeferry/sqlite/server`)

```ts
import type { DatabaseSync, DatabaseSyncOptions } from 'node:sqlite'
import type { z } from 'zod'
import type { ClientNode, Server } from '../../server'
import type {
  SqliteLivePublicationDescriptor,
  SqliteLiveRow,
} from '../index'

export interface SqliteLiveAuthorizationContext {
  /** Calling TypeFerry WebSocket client node. */
  readonly client: ClientNode
  /** Aborts when the owning connection disconnects, logs out, or unsubscribes. */
  readonly signal: AbortSignal
}

export interface SqliteLivePublicationConfig<
  TArgs,
  TScope,
  TRow extends SqliteLiveRow,
> {
  /**
   * Non-empty list of SQLite `main` table names read by `query`.
   * Validated against `^[A-Za-z_][A-Za-z0-9_]*$` and `main.sqlite_master`.
   */
  readonly tables: readonly [string, ...string[]]
  /** Runtime validator for untrusted client subscription arguments. */
  readonly args: z.ZodType<TArgs>
  /** Require authenticated WebSocket peer by default (`true`). */
  readonly protected?: boolean
  /**
   * Preserve exact SQL `ORDER BY` array order via `window-splice` deltas.
   * Defaults to `false` (unordered set keyed by `row.id`).
   */
  readonly ordered?: boolean
  /** Authorizes the caller and returns immutable query scope before SQL runs. */
  readonly authorize: (
    context: SqliteLiveAuthorizationContext,
    args: TArgs,
  ) => TScope | Promise<TScope>
  /**
   * Executes a synchronous read-only SQLite query and returns client-visible rows.
   * Runs with `PRAGMA query_only = ON` so accidental writes fail closed.
   */
  readonly query: (
    db: DatabaseSync,
    scope: NoInfer<TScope>,
    args: NoInfer<TArgs>,
  ) => readonly TRow[]
}

export declare function defineSqliteLivePublication<
  const TName extends string,
  TArgs,
  TScope,
  TRow extends SqliteLiveRow,
>(
  descriptor: SqliteLivePublicationDescriptor<TName, TArgs, TRow>,
  config: SqliteLivePublicationConfig<TArgs, TScope, TRow>,
): SqliteLivePublicationDefinition<typeof descriptor>

export interface SqlitePragmaOptions {
  /** Enable `WAL` journal mode on file-backed databases. Default: `true`. */
  readonly wal?: boolean
  /** Enable `PRAGMA foreign_keys = ON`. Default: `true`. */
  readonly foreignKeys?: boolean
  /** Set `PRAGMA busy_timeout` in milliseconds. Default: `5000`. */
  readonly busyTimeoutMs?: number
  /** Synchronous durability setting. Default: `'NORMAL'`. */
  readonly synchronous?: 'OFF' | 'NORMAL' | 'FULL' | 'EXTRA'
}

export interface SqliteLiveOptions {
  readonly publications: readonly SqliteLiveRuntimePublication[]
  /** Default: `32`. */
  readonly maxSubscriptionsPerConnection?: number
  /** Default: `10_000`. */
  readonly maxSnapshotRows?: number
  /** Default: `2 * 1024 * 1024` (2 MiB). */
  readonly maxBufferedBytes?: number
  /** Default: `30_000` (30 seconds). */
  readonly slowConsumerGraceMs?: number
}

export type TypeFerrySqliteConnectionOptions =
  | {
      /** File path or `':memory:'` opened and owned by TypeFerry. */
      readonly path: string
      readonly databaseOptions?: DatabaseSyncOptions
    }
  | {
      /** Application-supplied `DatabaseSync` handle. */
      readonly db: DatabaseSync
      /** Close external `db` during `sqlite.close()`. Default: `false`. */
      readonly closeExternalDb?: boolean
    }

export type TypeFerrySqliteOptions = TypeFerrySqliteConnectionOptions & {
  /** Optional pragmas applied before `schema` and live triggers; pass `false` to skip. */
  readonly pragmas?: SqlitePragmaOptions | false
  /** Optional idempotent DDL SQL executed before live triggers are installed. */
  readonly schema?: string | readonly string[]
  /** TypeFerry server required when `live` is configured. */
  readonly server?: Server
  /** Optional server-owned live SQL publications. */
  readonly live?: SqliteLiveOptions
}

export interface TypeFerrySqlite {
  /** Native Node.js `DatabaseSync` handle for prepared statements and queries. */
  readonly db: DatabaseSync
  /**
   * Runs `fn` atomically inside `BEGIN IMMEDIATE` (or a nested `SAVEPOINT`)
   * and flushes committed live table changes synchronously on outer `COMMIT`.
   */
  transaction<TResult>(fn: (db: DatabaseSync) => TResult): TResult
  /**
   * Reconciles `TEMP` change triggers if new watched tables were created after
   * startup, or flushes pending dirty tables when outside a transaction.
   */
  flushLiveChanges(): void
  /** Drains live subscriptions, removes server registrations, and closes owned `db`. */
  close(): Promise<void>
}

export declare function createTypeFerrySqlite(
  options: TypeFerrySqliteOptions,
): TypeFerrySqlite
```

Server lifecycle invariants:

- Startup order MUST be: (1) open or validate `db`, (2) apply `pragmas` unless
  `pragmas === false`, (3) execute `schema` DDL if provided, (4) validate every
  publication's `tables` against `main.sqlite_master` (`type = 'table'`),
  (5) install `temp.__tf_dirty` and `TEMP` triggers on union of watched tables,
  and (6) register reserved `sqlite:live:*` server methods and event. If any
  step fails, owned `db` and partial registrations MUST be cleaned up before
  re-throwing.
- Applications MUST call `await sqlite.close()` before `await server.close()` so
  in-flight authorizations, observers, timers, and reserved methods drain cleanly.

### 4. React adapter (`typeferry/sqlite/react`)

```ts
export interface UseSqliteLivePublicationOptions<
  TDescriptor extends SqliteLivePublicationDescriptor<string, unknown, SqliteLiveRow>,
> {
  readonly publication: TDescriptor
  readonly args: SqliteLiveArgsOf<TDescriptor>
}

export declare function useSqliteLivePublication<
  TDescriptor extends SqliteLivePublicationDescriptor<string, unknown, SqliteLiveRow>,
>(
  options: UseSqliteLivePublicationOptions<TDescriptor>,
): SqliteLiveViewSnapshot<SqliteLiveRowOf<TDescriptor>> & {
  readonly resync: () => Promise<void>
}
```

- Uses `useClient()` from `typeferry/react`, memoizes the `SqliteLiveView`
  instance by `[client, options.publication, EJSON.stringify(options.args, { canonical: true })]`,
  subscribes via `useSyncExternalStore`, starts in `useEffect`, and calls
  `view.stop()` on unmount or key change.

## Design

### Component and boundary map

```text
+-------------------------------------------------------------------------+
| Browser / Desktop / LAN Client                                          |
|                                                                         |
|  useSqliteLivePublication (typeferry/sqlite/react)                      |
|           |  useSyncExternalStore                                       |
|           v                                                             |
|  SqliteLiveView (typeferry/sqlite)  <--- zero node:* imports            |
|           |                                                             |
+-----------|-------------------------------------------------------------+
            | WebSocket (/typeferry-ws)
            | RPC: sqlite:live:{subscribe,resync,unsubscribe}
            | Event: sqlite:live:delta (added / changed / removed / splice)
+-----------v-------------------------------------------------------------+
| Local Node.js Server (typeferry/sqlite/server)                          |
|                                                                         |
|  SqliteLiveEngine  ---> per-connection SqliteLiveObserver instances     |
|        ^                         |  PRAGMA query_only = ON              |
|        | committed table set     v                                      |
|  SqliteTableChangeSource ---> DatabaseSync (node:sqlite, WAL mode)      |
|   (temp.__tf_dirty + TEMP TRIGGERs + db.function('__tf_schedule'))      |
+-------------------------------------------------------------------------+
```

### Transactional change-detection flow

1. `SqliteTableChangeSource` registers a deterministic internal SQLite scalar
   function (`__tf_schedule`) on `db` and creates:
   ```sql
   CREATE TEMP TABLE IF NOT EXISTS "__tf_dirty" (
     "tbl" TEXT PRIMARY KEY
   ) WITHOUT ROWID;
   ```
2. For each distinct watched table `<T>` across registered publications, it
   installs three connection-scoped triggers (`INSERT`, `UPDATE`, `DELETE`) in
   `temp`:
   ```sql
   CREATE TEMP TRIGGER IF NOT EXISTS "__tf_watch_<T>_ai"
   AFTER INSERT ON main."<T>"
   WHEN NOT EXISTS (SELECT 1 FROM temp."__tf_dirty" WHERE "tbl" = '<T>')
   BEGIN
     INSERT INTO temp."__tf_dirty" ("tbl") VALUES ('<T>');
     SELECT __tf_schedule();
   END;
   ```
   (And symmetric `AFTER UPDATE` and `AFTER DELETE` triggers.)
3. Because `temp."__tf_dirty"` is a normal SQLite `TEMP` table:
   - Autocommit writes populate `temp."__tf_dirty"` and schedule a microtask
     flush (`queueMicrotask`).
   - Explicit `sqlite.transaction(fn)` calls run `BEGIN IMMEDIATE` (or a nested
     `SAVEPOINT "__tf_sp_<depth>"`), execute `fn(db)`, run `COMMIT` (or
     `RELEASE SAVEPOINT`), and immediately invoke `flush()` synchronously when
     the outer transaction commits. On error, `ROLLBACK` (or
     `ROLLBACK TO SAVEPOINT`) automatically removes uncommitted entries from
     `temp."__tf_dirty"`.
   - Manual `db.exec('BEGIN')` transactions that span an asynchronous tick keep
     `db.isTransaction === true` when the first microtask runs. When `flush()`
     observes `db.isTransaction === true`, it arms a short `setTimeout(..., 5)`
     drain check active only until `db.isTransaction` returns to `false` or
     `close()` runs; zero timers run while idle.
4. When `flush()` executes with `db.isTransaction === false`, it runs a single
   prepared statement:
   ```sql
   DELETE FROM temp."__tf_dirty" RETURNING "tbl"
   ```
   and notifies every active `SqliteLiveObserver` whose publication declares any
   returned table.

### Observer evaluation, read-only guard, and atomic delta batching

- Each connection subscription owns an isolated `SqliteLiveObserver` with a UUID
  `generation` and monotonic `sequence` starting at `0`.
- Every execution of `publication.query(db, scope, args)` runs through a guard:
  1. Read current `PRAGMA query_only` value.
  2. Set `PRAGMA query_only = ON` if not already enabled.
  3. Execute `publication.query(db, scope, args)` synchronously, restoring the
     prior `query_only` value in `finally`.
  4. Enforce `rows.length <= maxSnapshotRows`, normalize each row (`{ ...row }`)
     so null-prototype `StatementSync` records become plain frozen snapshots,
     and validate unique `SqliteLiveId` (`row.id`).
- **Unordered publications (`ordered: false`)**:
  - Maintain `Map<string, TRow>` keyed by canonical `row.id`.
  - On refresh, compute all `removed`, `added`, and `changed` (`!EJSON.equals`)
    transitions produced by the committed SQLite transaction and emit them in
    **one single `SqliteLiveDelta` frame** (`operations.length >= 1`), avoiding
    intermediate partial-transaction renders on the client.
- **Ordered publications (`ordered: true`)**:
  - Require client capability `'ordered-window-splice-v1'` at subscribe time;
    reject incapable clients before sending positional splices.
  - Compute minimal prefix/suffix `window-splice` (`{ type: 'window-splice', index, deleteCount, rows }`)
    via shared `createSqliteLiveWindowSplice` / `applySqliteLiveWindowSplice`
    helpers, verifying no duplicate canonical IDs after splice application.

### Connection ownership and slow-consumer backpressure

- `sqlite:live:subscribe`, `sqlite:live:resync`, and `sqlite:live:unsubscribe`
  are registered with `{ protected: false, schema, sensitive: true }` so HTTP
  caching never applies, and `assertWebSocket` rejects HTTP `/__h` calls or
  transports without `supportsBufferedBytes`.
- Per-node lifecycle mutations (`subscribe`, `resync`, `unsubscribe`) serialize
  per `ClientNode` and abort pending `authorize` `AbortSignal` instances on
  `ServerEvents.DISCONNECTION`, `ServerEvents.LOGOUT`, and `sqlite.close()`.
- If `node.bufferedBytes > maxBufferedBytes` (default `2 MiB`) before or after
  `node.sendTypeFerryEvent(SQLITE_LIVE_EVENT, NO_CHANNEL, delta)`, the
  subscription transitions to `stale`, stops its observer, and retries sending
  `{ type: 'resync-required', subscriptionId, staleGeneration }` for up to
  `slowConsumerGraceMs` (`30_000` ms) before closing the socket with RFC 6455
  code `1013` (`Sqlite live resync required`).

## Security and data

- **Server-owned query boundary**: Clients pass only `{ subscriptionId, publication, args, capabilities }`
  and never transmit SQL strings, table names, column names, `WHERE` fragments,
  or `LIMIT` values.
- **Fail-closed authentication and authorization**: Publications default to
  `protected: true`. Unauthenticated peers are rejected before `parseArgs` or
  `authorize`. `ServerEvents.LOGOUT` immediately aborts pending authorizations
  and tears down all connection-owned subscriptions.
- **SQL identifier hardening**: Publication `tables` entries are validated at
  registration against `^[A-Za-z_][A-Za-z0-9_]*$` (excluding `sqlite_*` and
  `__tf_*`), checked via parameterized `SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = ?`,
  and double-quoted in generated `TEMP TRIGGER` DDL. Untrusted client data never
  enters trigger DDL.
- **Read-only query enforcement**: `PRAGMA query_only = ON` prevents a
  publication `query()` callback from mutating database state or triggering
  recursive notifications.
- **Persisted data preservation**: Change-tracking artifacts (`temp.__tf_dirty`
  and `temp.__tf_watch_*`) exist exclusively in connection-local `temp` storage
  and never alter `main.sqlite_master` or on-disk schema compatibility with
  standard SQLite tools.

## Acceptance criteria

| ID | Behavioral acceptance criterion | Planned verification method |
| --- | --- | --- |
| A1 | `typeferry` exports `typeferry/sqlite`, `typeferry/sqlite/server`, and `typeferry/sqlite/react` with complete TypeScript declarations and zero new runtime dependencies; consumers not importing `typeferry/sqlite/*` behave identically. | `npm run typecheck`, `npm run build`, `npm pack --dry-run`, and packed consumer smoke check (`npm run verify:consumer`). |
| A2 | Importing `typeferry/sqlite` and `typeferry/sqlite/react` in a browser bundle introduces zero `node:sqlite` or `node:*` imports. | Static AST/regex import check on `src/sqlite/` + `dist/sqlite/` and real Vite browser production bundle build check. |
| A3 | `createTypeFerrySqlite` configures WAL, `foreign_keys = ON`, `busy_timeout`, and `synchronous = NORMAL` by default, executes optional `schema` DDL, exposes native `DatabaseSync`, and leaves `main.sqlite_master` free of `__tf_*` tables or triggers. | Unit tests on both `':memory:'` and temporary file-backed SQLite databases inspecting `PRAGMA` values and `sqlite_master`. |
| A4 | Subscribing over WebSocket validates `args` via Zod, enforces `protected: true` by default (allowing `protected: false` opt-in), passes `{ client, signal }` to `authorize`, and returns an authoritative initial snapshot with normalized rows. | Unit and real `Server` + `Client` WebSocket integration tests covering auth rejection, Zod validation errors, and initial snapshot delivery. |
| A5 | Committed writes (autocommit, `sqlite.transaction()`, `INSERT OR REPLACE`, `ON DELETE CASCADE`, and multi-table `JOIN` dependencies) emit contiguous atomic `added`, `changed`, and `removed` deltas for unordered publications and `window-splice` deltas for `ordered: true` publications. | Unit and real WebSocket integration tests across single-table, `JOIN`, `CASCADE`, and `ORDER BY ... LIMIT` queries. |
| A6 | Rolled-back transactions (`sqlite.transaction` throw, nested `SAVEPOINT` rollback, and manual `BEGIN` ... `ROLLBACK`, including across an async tick) emit zero false deltas while preserving subsequent committed deltas. | Deterministic transaction and savepoint unit + integration tests. |
| A7 | Attempting a database write (`INSERT`, `UPDATE`, `DELETE`, `CREATE`) inside a publication `query()` callback fails closed without modifying SQLite state, and restore logic leaves normal server writes functional afterward. | Unit test asserting `ERR_SQLITE_ERROR` inside `query()` followed by a succeeding outside write. |
| A8 | Sequence gaps, `resync-required` control frames, WebSocket buffer pressure above `maxBufferedBytes`, and reconnects transition `SqliteLiveView` out of `ready` and recover via full authoritative resnapshot; slow consumers exceeding `slowConsumerGraceMs` close with code `1013`. | Client view unit tests and server backpressure / reconnect integration tests. |
| A9 | `ServerEvents.DISCONNECTION`, `ServerEvents.LOGOUT`, `unsubscribe`, and `sqlite.close()` abort in-flight authorizations, stop observers, and release owned resources without leaking listeners or methods. | Lifecycle unit and integration tests covering mid-`authorize` disconnect/logout and `sqlite.close()`. |
| A10 | `useSqliteLivePublication` renders `connecting`, `ready`, `resyncing`, and `error` states in React, re-subscribes when canonical `EJSON` `args` change, and stops its subscription on unmount. | React hook unit tests in jsdom and real-server integration test. |

## Risks and recovery

- **Event-loop blocking on synchronous SQLite queries**: `DatabaseSync` runs on
  the Node.js main thread. Unindexed table scans or large snapshots can stall
  concurrent WebSocket frames. Mitigations: enforce `maxSnapshotRows` (default
  `10_000`), coalesce dirty table notifications per transaction (`WHEN NOT EXISTS`),
  and document indexing guidelines for `WHERE` and `ORDER BY` columns in
  `docs/typescript/sqlite.md`.
- **Manual `BEGIN` across `await` boundaries**: Sharing one `DatabaseSync`
  connection across concurrent async RPC handlers while holding manual `BEGIN`
  open across `await` causes statement interleaving in SQLite. Document
  `sqlite.transaction(fn)` as the required synchronous transaction boundary, while
  retaining the bounded async `db.isTransaction` drain check so manual `BEGIN` /
  `COMMIT` still flushes notifications rather than stalling silently.
- **Rollback / removal**: All plugin code lives under additive `src/sqlite/*`
  subpaths and adds zero persisted tables or triggers to user `.db` files.
  Reverting the subpath commits cleanly removes the feature without data
  migration.

## Execution checklist

- [x] Add `./sqlite`, `./sqlite/server`, and `./sqlite/react` subpath exports in `typeferry-ts/package.json` and update package contract assertions.
- [x] Write unit tests first for shared descriptors, row ID canonicalization/validation, `window-splice` invariants, and `SqliteLiveView` state transitions (`src/sqlite/`).
- [x] Implement browser-safe `typeferry-ts/src/sqlite/` (`types.ts`, `identity.ts`, `window.ts`, `client.ts`, `index.ts`).
- [x] Write unit tests first for `createTypeFerrySqlite` pragmas/DDL, `sqlite.transaction()` nesting and rollbacks, `SqliteTableChangeSource` (`CASCADE`, `REPLACE`, async `BEGIN`/`ROLLBACK`), `PRAGMA query_only` enforcement, `SqliteLiveObserver`, and `SqliteLiveEngine` (`src/sqlite/server/`).
- [x] Implement `typeferry-ts/src/sqlite/server/` (`sqlite.ts`, `source.ts`, `publication.ts`, `observer.ts`, `engine.ts`, `index.ts`).
- [x] Write jsdom unit tests first, then implement `typeferry-ts/src/sqlite/react/` (`use-sqlite-live-publication.tsx`, `index.ts`).
- [x] Write real `Server` + `Client` + React WebSocket integration tests (`sqlite-live.integration.spec.ts`, `sqlite-react.integration.spec.tsx`) covering file-backed WAL databases, `JOIN` publications, ordered windows, logout eviction, reconnect resync, and Vite browser bundle verification.
- [x] Write consumer documentation (`docs/typescript/sqlite.md`) and update `docs/README.md`, `docs/agents/application-development.md`, `docs/architecture/typescript-runtime.md`, `llms.txt`, `typeferry-ts/README.md`, `typeferry-ts/AGENTS.md`, and `CHANGELOG.md`.
- [x] Run full verification (`npm run lint`, `npm run typecheck`, `npm run test:unit`, `npm run test:browser`, `npm run test:integration`, `npm run build`, `node ../scripts/verify-release-package.mjs`, `npm run verify:consumer`, `npm audit --audit-level=low`) and update lifecycle status.

## Verification results

Executed on Mac Studio with pinned Node.js `24.19.0` and npm `11.17.0` from `typeferry-ts/`:

```sh
npm run lint
npm run typecheck
npm run test:unit
npm run test:browser
npm run test:integration -- src/sqlite/ src/workos/ src/application/proxy.integration.spec.ts
npm run build
node ../scripts/verify-release-package.mjs
npm run verify:consumer
npm audit --audit-level=low
```

Summary of executed checks:

- `npm run lint`: passed (0 errors, 0 warnings).
- `npm run typecheck`: passed (`tsc --noEmit`, strict mode with `exactOptionalPropertyTypes` and `noUncheckedIndexedAccess`, 0 errors).
- `npm run test:unit`: passed — 159/159 test files, 1,988/1,988 tests (including 21 SQLite unit tests across `window.unit.spec.ts`, `sqlite-client.unit.spec.ts`, `sqlite.unit.spec.ts`, `engine.unit.spec.ts`, and `use-sqlite-live-publication.unit.spec.tsx`).
- `npm run test:browser`: passed — 5/5 Playwright Chromium files, 25/25 tests.
- `npm run test:integration -- src/sqlite/ src/workos/ src/application/proxy.integration.spec.ts`: passed — 5/5 files, 8/8 tests (including `sqlite-live.integration.spec.ts` 2/2 and `sqlite-react.integration.spec.tsx` 1/1).
- `npm run build`: passed; emitted `dist/sqlite/`, `dist/sqlite/server/`, and `dist/sqlite/react/` with 0 `node:` references in all 7 browser-safe compiled files.
- `node ../scripts/verify-release-package.mjs`: passed (`667` allowed package files, `394,734` bytes packed).
- `npm run verify:consumer`: passed on packed tarball in an isolated temporary consumer application (`typeferry build`, `typeferry test unit`, and `runtime-smoke` importing `typeferry/sqlite` and `typeferry/sqlite/server`).
- `npm audit --audit-level=low`: passed (0 vulnerabilities).

### Acceptance criteria sign-off

| ID | Status | Evidence |
| --- | --- | --- |
| A1 | passed | `typecheck`, `build`, `verify-release-package.mjs`, `package-contract.unit.spec.ts`, and `npm run verify:consumer` (packed tarball smoke check). |
| A2 | passed | Static source checks in `sqlite-client.unit.spec.ts` and `use-sqlite-live-publication.unit.spec.tsx`, compiled `dist/` check across 7 browser-safe files, and Vite ES browser bundle build in `sqlite-live.integration.spec.ts`. |
| A3 | passed | `sqlite.unit.spec.ts` verifying WAL, `foreign_keys = 1`, `busy_timeout = 5000`, `synchronous = NORMAL`, startup failure cleanup, and empty `main.sqlite_master` (`__tf_*`). |
| A4 | passed | `engine.unit.spec.ts` and `sqlite-live.integration.spec.ts` verifying WebSocket requirement, `protected: true` default, `protected: false` opt-in, Zod validation, `authorize` scope, and plain-object row normalization. |
| A5 | passed | `sqlite.unit.spec.ts` and `sqlite-live.integration.spec.ts` verifying autocommit, `sqlite.transaction()`, `INSERT OR REPLACE`, `ON DELETE CASCADE`, multi-table `JOIN` updates, atomic batching, and `ordered: true` `window-splice`. |
| A6 | passed | `sqlite.unit.spec.ts` and `sqlite-live.integration.spec.ts` verifying outer rollback, nested `SAVEPOINT` rollback, and manual async `BEGIN` / `ROLLBACK` emit zero deltas while preserving committed deltas. |
| A7 | passed | `sqlite.unit.spec.ts` asserting `PRAGMA query_only = ON` throws on accidental writes inside `query()` and restores write capability afterward. |
| A8 | passed | `sqlite-client.unit.spec.ts`, `engine.unit.spec.ts`, and `sqlite-live.integration.spec.ts` verifying sequence-gap coalesced resync, `resync-required`, `1013` slow-consumer closure, and WebSocket reconnect resnapshot. |
| A9 | passed | `engine.unit.spec.ts` verifying `ServerEvents.DISCONNECTION`, `ServerEvents.LOGOUT` mid-`authorize` cancellation, `unsubscribe`, and `sqlite.close()` method/event cleanup. |
| A10 | passed | `use-sqlite-live-publication.unit.spec.tsx` (3/3) and `sqlite-react.integration.spec.tsx` (1/1) over real WebSocket + SQLite. |

Disclosed skipped external checks: MongoDB (`27017`) and Redis (`6379`) integration suites were not executed locally because local MongoDB and Redis daemons were not running; `src/mongodb/` and `redis` runtime files were untouched.
