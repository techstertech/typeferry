# Database-agnostic TypeFerry project template

Status: accepted
Supersedes: [TypeFerry project template architecture](2026-08-30-typeferry-project-template-architecture.md)

## Context

The initial TypeFerry application template coupled the starter to MongoDB,
replica-set Docker Compose configuration, ordered MongoDB migrations, and
`mongodb-memory-server` for integration tests.

In practice:

- `mongodb-memory-server` added a package `postinstall` script and large
  binary download surface to the template dependency graph.
- Requiring a local replica set added Docker Compose startup overhead for
  contributors who only needed to evaluate or scaffold TypeFerry's RPC, event,
  React, and build architecture.
- TypeFerry itself supports multiple persistence layers (`typeferry/mongodb`,
  `typeferry/sqlite`, custom SQL/NoSQL drivers), so prescribing MongoDB in the
  canonical starter created unnecessary coupling.

## Decision

- Remove MongoDB as the template's default database, along with `mongodb`,
  `mongodb-memory-server`, `compose.yaml`, `DATABASE_URL`, and MongoDB
  migrations.
- Rename the template package from `typeferry-react-mongodb-template` to
  `typeferry-react-template`.
- Introduce a typed `MessageStore` persistence port and an ephemeral
  `InMemoryMessageStore` development seam in
  `template/server/data/message-store.ts`, mirroring the template's existing
  `SAMPLE_AUTH_TOKEN` seam as an explicit boundary consumers replace before
  production.
- Drive `/healthz` from `getMessageStore().checkHealth()` so replacing the
  store automatically wires readiness checks to the consumer's database.
- Preserve all non-database architectural choices from the superseded decision:
  standalone `template/` package, flat root-level `client/` / `common/` /
  `server/` / `test/` layout with `@/` imports, Mise + bundled npm toolchain,
  React + Tailwind CSS 4 through Vite, package-owned TypeFerry CLI commands,
  strict TypeScript / ESLint / Prettier, split unit / integration / browser
  Vitest suites, CommonJS server bundling, and the multi-stage non-root Docker
  image.

## Rejected alternatives

- **Keeping MongoDB with `mongodb-memory-server-core`:** Removes the npm
  `postinstall` hook, but still couples the starter to MongoDB and downloads
  `mongod` binaries during the first test run.
- **Requiring Docker Compose MongoDB for template integration tests:** Removes
  `mongodb-memory-server`, but retains MongoDB coupling and Docker setup
  overhead for local runs and CI.
- **Using Node's built-in `node:sqlite` as the default store:** Requires zero
  npm packages, but still bakes SQLite assumptions and schema management into
  the generic starter.

## Rationale

An in-memory `MessageStore` seam keeps the template minimal, deterministic, and
free of database-specific dependencies or install scripts. Local development,
unit/integration/browser tests, CI, and container smoke checks work out of the
box without external services, while consumers retain a clean repository boundary
to plug in MongoDB, SQLite, PostgreSQL, or any other store.

## Consequences

- Default template state is ephemeral and resets when the server restarts;
  consumers must replace `InMemoryMessageStore` (alongside `SAMPLE_AUTH_TOKEN`)
  with a durable database adapter before production deployment.
- `template/` no longer demonstrates MongoDB replica-set configuration or
  database migrations; MongoDB usage and integration patterns remain documented
  and tested in `typeferry-ts/src/mongodb/` and `docs/typescript/mongodb.md`.
- `ci-template` runs `npm run test:integration` directly in CI with no
  external database container.
