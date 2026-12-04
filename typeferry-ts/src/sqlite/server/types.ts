import type { DatabaseSync, DatabaseSyncOptions } from 'node:sqlite'
import type { z } from 'zod'

import type { ClientNode, Server } from '../../server'
import type { SqliteLivePublicationDescriptor, SqliteLiveRow } from '../types'

/**
 * Connection context passed while authorizing a SQLite live subscription.
 */
export interface SqliteLiveAuthorizationContext {
  /**
   * Calling TypeFerry WebSocket client node.
   */
  readonly client: ClientNode
  /**
   * Aborts when the owning connection disconnects, logs out, or unsubscribes.
   */
  readonly signal: AbortSignal
}

/**
 * Typed server configuration for one SQLite live publication.
 */
export interface SqliteLivePublicationConfig<
  TArgs,
  TScope,
  TRow extends SqliteLiveRow,
> {
  /**
   * Non-empty list of SQLite `main` table names read by `query`.
   */
  readonly tables: readonly [string, ...string[]]
  /**
   * Runtime Zod validator for untrusted client subscription arguments.
   */
  readonly args: z.ZodType<TArgs>
  /**
   * Require an authenticated WebSocket peer unless explicitly disabled (`true`).
   */
  readonly protected?: boolean
  /**
   * Preserve exact SQL `ORDER BY` array order via `window-splice` deltas.
   */
  readonly ordered?: boolean
  /**
   * Authorizes the caller and produces immutable scope before SQL executes.
   */
  readonly authorize: (
    context: SqliteLiveAuthorizationContext,
    args: TArgs,
  ) => TScope | Promise<TScope>
  /**
   * Executes a synchronous read-only SQLite query and returns client rows.
   *
   * Runs inside `PRAGMA query_only = ON` so accidental writes fail closed.
   */
  readonly query: (
    db: DatabaseSync,
    scope: NoInfer<TScope>,
    args: NoInfer<TArgs>,
  ) => readonly TRow[]
}

/**
 * Runtime-erased publication consumed by `SqliteLiveEngine` and observers.
 */
export interface SqliteLiveRuntimePublication {
  /**
   * Unique public publication name.
   */
  readonly name: string
  /**
   * Deduplicated validated SQLite `main` table names watched by this publication.
   */
  readonly tables: readonly string[]
  /**
   * Whether subscribing peers must be authenticated.
   */
  readonly protected: boolean
  /**
   * Whether row order is part of the authoritative contract.
   */
  readonly ordered: boolean
  /**
   * Validates untrusted client subscription arguments.
   */
  parseArgs(value: unknown): unknown
  /**
   * Authorizes the caller and returns immutable query scope.
   */
  authorize(
    context: SqliteLiveAuthorizationContext,
    args: unknown,
  ): Promise<unknown>
  /**
   * Executes the server-owned SQLite read query.
   */
  query(
    db: DatabaseSync,
    scope: unknown,
    args: unknown,
  ): readonly SqliteLiveRow[]
}

/**
 * Server publication registration retaining its typed client descriptor.
 */
export interface SqliteLivePublicationDefinition<
  TDescriptor extends SqliteLivePublicationDescriptor<
    string,
    unknown,
    SqliteLiveRow
  >,
> extends SqliteLiveRuntimePublication {
  /**
   * Client-safe descriptor paired with this server implementation.
   */
  readonly descriptor: TDescriptor
}

/**
 * Supported SQLite `PRAGMA synchronous` durability levels.
 */
export const SqliteSynchronousModes = {
  OFF: 'OFF',
  NORMAL: 'NORMAL',
  FULL: 'FULL',
  EXTRA: 'EXTRA',
} as const

/**
 * Union of supported SQLite `PRAGMA synchronous` durability levels.
 */
export type SqliteSynchronousMode =
  (typeof SqliteSynchronousModes)[keyof typeof SqliteSynchronousModes]

/**
 * Startup SQLite pragma settings applied by `createTypeFerrySqlite`.
 */
export interface SqlitePragmaOptions {
  /**
   * Enable `WAL` journal mode on file-backed databases. Default: `true`.
   */
  readonly wal?: boolean
  /**
   * Enable `PRAGMA foreign_keys = ON`. Default: `true`.
   */
  readonly foreignKeys?: boolean
  /**
   * Set `PRAGMA busy_timeout` in milliseconds. Default: `5000`.
   */
  readonly busyTimeoutMs?: number
  /**
   * Set `PRAGMA synchronous` durability level. Default: `'NORMAL'`.
   */
  readonly synchronous?: SqliteSynchronousMode
}

/**
 * Capacity and backpressure configuration for SQLite live publications.
 */
export interface SqliteLiveOptions {
  /**
   * Named server publications exposed by this SQLite instance.
   */
  readonly publications: readonly SqliteLiveRuntimePublication[]
  /**
   * Maximum active subscriptions owned by one WebSocket connection.
   */
  readonly maxSubscriptionsPerConnection?: number
  /**
   * Maximum rows accepted in one snapshot or refresh result.
   */
  readonly maxSnapshotRows?: number
  /**
   * Native WebSocket buffer ceiling before a subscription becomes stale.
   */
  readonly maxBufferedBytes?: number
  /**
   * Recovery grace period before closing an overloaded slow-consumer socket.
   */
  readonly slowConsumerGraceMs?: number
}

/**
 * Connection target accepted by `createTypeFerrySqlite`.
 */
export type TypeFerrySqliteConnectionOptions =
  | {
      /**
       * File path or `':memory:'` opened and owned by TypeFerry.
       */
      readonly path: string
      /**
       * Optional native `DatabaseSync` constructor flags.
       */
      readonly databaseOptions?: DatabaseSyncOptions
    }
  | {
      /**
       * Application-supplied `DatabaseSync` handle.
       */
      readonly db: DatabaseSync
      /**
       * Whether `sqlite.close()` should also close the external `DatabaseSync`.
       */
      readonly closeExternalDb?: boolean
    }

/**
 * Full configuration accepted by `createTypeFerrySqlite`.
 */
export type TypeFerrySqliteOptions = TypeFerrySqliteConnectionOptions & {
  /**
   * Pragmas applied before `schema` and live triggers; pass `false` to skip.
   */
  readonly pragmas?: SqlitePragmaOptions | false
  /**
   * Optional idempotent DDL executed before watched-table validation.
   */
  readonly schema?: string | readonly string[]
  /**
   * TypeFerry server required when `live` publications are configured.
   */
  readonly server?: Server
  /**
   * Optional live SQL publication engine configuration.
   */
  readonly live?: SqliteLiveOptions
}

/**
 * Runtime handle returned by `createTypeFerrySqlite`.
 */
export interface TypeFerrySqlite {
  /**
   * Native Node.js `DatabaseSync` handle for direct SQL and prepared statements.
   */
  readonly db: DatabaseSync
  /**
   * Executes `fn` atomically inside `BEGIN IMMEDIATE` (or a nested `SAVEPOINT`)
   * and flushes committed live table changes synchronously on outer `COMMIT`.
   */
  transaction<TResult>(fn: (db: DatabaseSync) => TResult): TResult
  /**
   * Reconciles `TEMP` change triggers and flushes committed dirty tables when
   * outside a transaction.
   */
  flushLiveChanges(): void
  /**
   * Stops live subscriptions, unregisters server methods/events, and closes
   * the owned `DatabaseSync` connection.
   */
  close(): Promise<void>
}
