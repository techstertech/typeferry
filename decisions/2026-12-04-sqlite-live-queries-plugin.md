---
status: accepted
project: typeferry
project-root: /Users/leonardo/Repositories/typeferry
created: 2026-12-04
updated: 2026-12-04
supersedes:
superseded-by:
related-specs:
  - specs/2026-12-04-sqlite-live-plugin.md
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

# Optional SQLite Live Queries Plugin (`typeferry/sqlite`)

## Context

TypeFerry applications previously had to choose between `typeferry/mongodb`,
which requires an external MongoDB replica set or sharded cluster for live
publications, and `typeferry/minimongo`, which keeps reactive documents in
memory without persistence or multi-client synchronization. Local desktop tools,
developer CLIs, single-node self-hosted services, and LAN (Local Area Network)
applications needed persistent real-time data without external database daemons
or native C++ addon compilation.

Because `typeferry-ts` targets Node.js `>=24.19.0 <27`, Node's built-in
`node:sqlite` module (`DatabaseSync`, `StatementSync`) is guaranteed to exist in
every supported server runtime.

## Decision

Ship an optional TypeScript-only SQLite live-query extension across three
isolated subpaths without changing `PROTOCOL.md` or adding runtime dependencies:

1. **Split browser-safe and Node-only subpaths**:
   - `typeferry/sqlite` owns browser-safe publication descriptors
     (`sqliteLivePublication`), shared wire types, window-splice operations, and
     the framework-independent `SqliteLiveView` client (`createSqliteLiveView`).
   - `typeferry/sqlite/server` owns `createTypeFerrySqlite`, `DatabaseSync`
     access, WAL (Write-Ahead Logging) and foreign-key pragmas, nestable
     `sqlite.transaction()`, `TEMP` change tracking, and `SqliteLiveEngine`.
   - `typeferry/sqlite/react` owns `useSqliteLivePublication` so `typeferry/react`
     stays focused on core transport hooks.
2. **Driver-first callback publications (`(db, scope, args) => rows`)**:
   - Server publications declare watched `main` table names (`tables`), validate
     arguments with Zod, authorize callers before query execution, and run
     synchronous callbacks over native `DatabaseSync` / `StatementSync` handles
     inside a `PRAGMA query_only = ON` guard.
   - No ORM (Object-Relational Mapping) or SQL query builder is introduced;
     applications write native SQLite `SELECT`, `JOIN`, CTE (Common Table
     Expression), and `ORDER BY ... LIMIT` statements directly.
3. **ACID-aligned `TEMP` change tracking**:
   - `SqliteTableChangeSource` installs connection-local `temp.__tf_dirty` and
     `TEMP` triggers (`WHEN NOT EXISTS`) on watched tables rather than modifying
     `main.sqlite_master` or polling SQLite.
   - SQLite's transaction engine automatically rolls back uncommitted dirty
     markers on `ROLLBACK` and `ROLLBACK TO SAVEPOINT`, and committed changes
     emit one atomic `SqliteLiveDelta` per observer refresh.

## Rejected alternatives

- **Single `typeferry/sqlite` barrel mixing server and client exports**:
  Rejected because bundling `sqliteLivePublication` in Vite would rely on
  tree-shaking to avoid resolving `node:sqlite` in browser builds.
- **String-template SQL DSL or structured single-table filter builder**:
  Rejected because in-process SQLite prepared statements (`StatementSync`) run
  in microseconds and natively support joins, CTEs, custom projections, and
  collations without a second query abstraction.
- **`better-sqlite3` or WASM SQLite runtime dependency**:
  Rejected because `node:sqlite` ships in Node.js `24.19.0`, bundles cleanly as
  a Node built-in in `typeferry build`, and requires zero native build toolchains.
- **Offline browser WASM/OPFS changeset sync in v1**:
  Deferred because multi-writer conflict resolution and row-level patch
  authorization represent a separate distributed-systems contract.

## Rationale

Separating `typeferry/sqlite`, `typeferry/sqlite/server`, and
`typeferry/sqlite/react` enforces compile-time and bundler-time runtime
isolation while preserving end-to-end TypeScript inference from server
publication definitions to React components. Using SQLite's own `TEMP`
transactional storage for dirty-table tracking guarantees ACID rollback fidelity
and O(1) C-to-JavaScript boundary crossings per table per transaction without
polluting user database files.

## Consequences

- Local and single-node TypeFerry applications gain zero-daemon persistent live
  queries with zero external services or npm dependencies.
- Version 1 assumes a single Node.js writer connection; external processes
  writing directly to the same WAL file are outside the initial change-detection
  contract.
- Because `DatabaseSync` executes synchronously on the Node.js event loop,
  publications remain bounded by `maxSnapshotRows` (`10,000` by default) and
  rely on application-owned SQLite indexes for large tables.
