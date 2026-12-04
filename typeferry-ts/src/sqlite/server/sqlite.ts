import { DatabaseSync } from 'node:sqlite'

import { SqliteLiveEngine } from './engine'
import {
  SqliteSynchronousModes,
  type SqlitePragmaOptions,
  type SqliteSynchronousMode,
  type TypeFerrySqlite,
  type TypeFerrySqliteOptions,
} from './types'

const DEFAULT_BUSY_TIMEOUT_MS = 5_000
const SAVEPOINT_PREFIX = '__tf_sp_'
const SQLITE_READONLY_ERRCODE = 8

const ALLOWED_SYNCHRONOUS_MODES = new Set<SqliteSynchronousMode>([
  SqliteSynchronousModes.OFF,
  SqliteSynchronousModes.NORMAL,
  SqliteSynchronousModes.FULL,
  SqliteSynchronousModes.EXTRA,
])

/**
 * Runtime wrapper exposing native `DatabaseSync`, nestable synchronous
 * transactions, and optional server-owned live SQL publications.
 */
export class TypeFerrySqliteRuntime implements TypeFerrySqlite {
  /**
   * Native Node.js `DatabaseSync` handle.
   */
  readonly db: DatabaseSync

  private readonly shouldCloseDb: boolean
  private readonly liveEngine: SqliteLiveEngine | null
  private transactionDepth = 0
  private savepointSequence = 0
  private closed = false

  /**
   * Constructs a `TypeFerrySqliteRuntime` from resolved `DatabaseSync` handles.
   */
  constructor(
    options: TypeFerrySqliteOptions,
    connection: {
      readonly db: DatabaseSync
      readonly shouldCloseDb: boolean
      readonly readOnly: boolean
    },
  ) {
    this.db = connection.db
    this.shouldCloseDb = connection.shouldCloseDb

    if (options.live && !options.server) {
      throw new Error('SQLite live publications require a TypeFerry server.')
    }

    if (options.pragmas !== false && !connection.readOnly) {
      applySqlitePragmas(this.db, options.pragmas)
    }

    if (options.schema !== undefined) {
      executeStartupSchema(this.db, options.schema)
    }

    this.liveEngine =
      options.server && options.live
        ? new SqliteLiveEngine({
            server: options.server,
            db: this.db,
            options: options.live,
          })
        : null
  }

  /**
   * Executes `fn` atomically inside `BEGIN IMMEDIATE` (or a nested `SAVEPOINT`)
   * and flushes committed live table changes synchronously on outer `COMMIT`.
   */
  transaction<TResult>(fn: (db: DatabaseSync) => TResult): TResult {
    if (this.closed || !this.db.isOpen) {
      throw new Error('TypeFerry SQLite database is closed.')
    }

    if (this.transactionDepth > 0 || this.db.isTransaction) {
      const savepointName = `${SAVEPOINT_PREFIX}${++this.savepointSequence}`
      this.db.exec(`SAVEPOINT "${savepointName}";`)
      this.transactionDepth += 1

      try {
        const result = fn(this.db)
        this.db.exec(`RELEASE SAVEPOINT "${savepointName}";`)
        return result
      } catch (error) {
        if (this.db.isOpen && this.db.isTransaction) {
          this.db.exec(`ROLLBACK TO SAVEPOINT "${savepointName}";`)
          this.db.exec(`RELEASE SAVEPOINT "${savepointName}";`)
        }
        throw error
      } finally {
        this.transactionDepth -= 1
      }
    }

    this.db.exec('BEGIN IMMEDIATE;')
    this.transactionDepth += 1

    let committed = false

    try {
      const result = fn(this.db)
      this.db.exec('COMMIT;')
      committed = true
      return result
    } catch (error) {
      if (this.db.isOpen && this.db.isTransaction) {
        this.db.exec('ROLLBACK;')
      }
      throw error
    } finally {
      this.transactionDepth -= 1
      if (committed) {
        try {
          this.liveEngine?.flushCommitted()
        } catch {
          // Never mask a durably committed SQLite transaction with a post-commit flush error.
        }
      }
    }
  }

  /**
   * Reconciles `TEMP` triggers and flushes committed dirty tables immediately.
   */
  flushLiveChanges(): void {
    if (this.closed) {
      return
    }

    this.liveEngine?.flush()
  }

  /**
   * Drains live subscriptions, removes server registrations, and closes the
   * owned `DatabaseSync` connection.
   */
  async close(): Promise<void> {
    if (this.closed) {
      return
    }

    this.closed = true
    await this.liveEngine?.close()

    if (this.shouldCloseDb && this.db.isOpen) {
      this.db.close()
    }
  }
}

/**
 * Creates a driver-first TypeFerry SQLite runtime backed by `node:sqlite`.
 */
export function createTypeFerrySqlite(
  options: TypeFerrySqliteOptions,
): TypeFerrySqlite {
  const connection = resolveSqliteConnection(options)

  try {
    return new TypeFerrySqliteRuntime(options, connection)
  } catch (error) {
    if (connection.ownsDb && connection.db.isOpen) {
      connection.db.close()
    }
    throw error
  }
}

function resolveSqliteConnection(options: TypeFerrySqliteOptions): {
  readonly db: DatabaseSync
  readonly ownsDb: boolean
  readonly shouldCloseDb: boolean
  readonly readOnly: boolean
} {
  if ('path' in options) {
    if (typeof options.path !== 'string' || options.path.length === 0) {
      throw new Error('TypeFerry SQLite "path" must be a non-empty string.')
    }

    const db = options.databaseOptions
      ? new DatabaseSync(options.path, options.databaseOptions)
      : new DatabaseSync(options.path)
    return {
      db,
      ownsDb: true,
      shouldCloseDb: true,
      readOnly: Boolean(options.databaseOptions?.readOnly),
    }
  }

  if (!options.db.isOpen) {
    throw new Error('Provided DatabaseSync instance must be open.')
  }

  return {
    db: options.db,
    ownsDb: false,
    shouldCloseDb: Boolean(options.closeExternalDb),
    readOnly: false,
  }
}

function applySqlitePragmas(
  db: DatabaseSync,
  pragmas: SqlitePragmaOptions | undefined,
): void {
  const busyTimeoutMs = pragmas?.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS
  if (!Number.isSafeInteger(busyTimeoutMs) || busyTimeoutMs < 0) {
    throw new Error('SQLite pragma "busyTimeoutMs" must be a non-negative integer.')
  }

  const foreignKeys = pragmas?.foreignKeys ?? true
  const enableWal = pragmas?.wal ?? true
  const synchronous = pragmas?.synchronous ?? SqliteSynchronousModes.NORMAL

  if (!ALLOWED_SYNCHRONOUS_MODES.has(synchronous)) {
    throw new Error(`Invalid SQLite synchronous pragma "${String(synchronous)}".`)
  }

  db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`)
  db.exec(`PRAGMA foreign_keys = ${foreignKeys ? 'ON' : 'OFF'};`)

  const fileLocation = db.location()
  if (enableWal && fileLocation !== null && fileLocation.length > 0) {
    executeWritablePragma(db, 'PRAGMA journal_mode = WAL;')
  }

  executeWritablePragma(db, `PRAGMA synchronous = ${synchronous};`)
}

function executeWritablePragma(db: DatabaseSync, sql: string): void {
  try {
    db.exec(sql)
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      (error as { readonly errcode?: number }).errcode === SQLITE_READONLY_ERRCODE
    ) {
      return
    }
    throw error
  }
}

function executeStartupSchema(
  db: DatabaseSync,
  schema: string | readonly string[],
): void {
  const statements = typeof schema === 'string' ? [schema] : schema

  for (const statement of statements) {
    if (statement.trim().length > 0) {
      db.exec(statement)
    }
  }
}
