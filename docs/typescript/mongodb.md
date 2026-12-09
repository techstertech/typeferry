# MongoDB Extension

The optional TypeScript MongoDB extension builds typed collections, decorators, observers, and TypeFerry invalidation on the official MongoDB driver.

Import runtime APIs from `typeferry/mongodb` and decorator APIs from `typeferry/mongodb/decorators`. The detailed current API reference and examples live in [`src/mongodb/README.md`](../../typeferry-ts/src/mongodb/README.md).

## Development model

1. Create and own the `MongoClient` in application startup.
2. Define collection document types and runtime schemas.
3. Run ordered lease-locked startup migrations (`runMongoMigrations`, `assertMongoMigrationList`) and register collections and indexes before accepting traffic.
4. Scope every read and mutation by the authenticated principal where required.
5. Emit or observe invalidations only after acknowledged writes.
6. Close observers and the MongoDB client during graceful shutdown.

Change streams require a replica set, including during local development. See [`src/mongodb/README.md`](../../typeferry-ts/src/mongodb/README.md) and [`src/mongodb/test/mongodb-test-utility.ts`](../../typeferry-ts/src/mongodb/test/mongodb-test-utility.ts) for the replica-set integration setup, or adapt the database-agnostic [application template](../../template/README.md) by replacing its `MessageStore` seam with `typeferry/mongodb` or the official `mongodb` driver.

Never build a query directly from unchecked client input. Validate filters, projection, sorting, pagination, and tenant ownership on the server. Database credentials belong in runtime secret injection, not source or client bundles.
