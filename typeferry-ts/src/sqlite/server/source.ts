import type { DatabaseSync, StatementSync } from 'node:sqlite'

import { assertValidSqliteTableName } from './publication'

const SQLITE_TEMP_DIRTY_TABLE = '__tf_dirty'
const SQLITE_SCHEDULE_FUNCTION = '__tf_schedule'
const SQLITE_TRIGGER_PREFIX = '__tf_watch_'
const SQLITE_ASYNC_TX_DRAIN_MS = 5

const TRIGGER_OPERATIONS = [
  ['ai', 'INSERT'],
  ['au', 'UPDATE'],
  ['ad', 'DELETE'],
] as const

interface TableChangeSubscription {
  readonly tables: ReadonlySet<string>
  readonly listener: (dirtyTables: ReadonlySet<string>) => void
}

/**
 * Connection-local SQLite change source backed by transactional `TEMP` objects.
 *
 * Installs `temp.__tf_dirty` and `TEMP` triggers on watched `main` tables so:
 * - bulk mutations cross from C into JavaScript at most once per table per
 *   transaction (`WHEN NOT EXISTS`);
 * - SQLite's ACID engine automatically rolls back uncommitted dirty markers on
 *   `ROLLBACK` and `ROLLBACK TO SAVEPOINT`; and
 * - `main.sqlite_master` and the persisted `.db` file remain untouched.
 */
export class SqliteTableChangeSource {
  private readonly watchedTables = new Set<string>()
  private readonly installedTriggers = new Set<string>()
  private readonly subscriptions = new Set<TableChangeSubscription>()

  private drainDirtyStmt: StatementSync | null = null
  private tableExistsStmt: StatementSync | null = null
  private microtaskScheduled = false
  private asyncTxTimer: ReturnType<typeof setTimeout> | null = null
  private closed = false

  /**
   * Initializes `temp.__tf_dirty` and installs triggers on `initialTables`.
   */
  constructor(
    private readonly db: DatabaseSync,
    initialTables: Iterable<string> = [],
  ) {
    for (const table of initialTables) {
      this.watchedTables.add(assertValidSqliteTableName(table))
    }

    this.initializeTempObjects()
    this.reconcileTriggers()
  }

  /**
   * Registers a callback invoked after committed writes touch any table in `tables`.
   */
  subscribe(
    tables: readonly string[],
    listener: (dirtyTables: ReadonlySet<string>) => void,
  ): () => void {
    const tableSet = new Set<string>()
    let addedNewTable = false

    for (const table of tables) {
      const validated = assertValidSqliteTableName(table)
      tableSet.add(validated)

      if (!this.watchedTables.has(validated)) {
        this.watchedTables.add(validated)
        addedNewTable = true
      }
    }

    if (addedNewTable && !this.closed) {
      this.reconcileTriggers()
    }

    const entry: TableChangeSubscription = {
      tables: tableSet,
      listener,
    }
    this.subscriptions.add(entry)

    return () => {
      this.subscriptions.delete(entry)
    }
  }

  /**
   * Validates watched tables against `main.sqlite_master` and ensures `TEMP`
   * triggers exist for each watched table.
   */
  reconcileTriggers(): void {
    if (this.closed || !this.db.isOpen) {
      return
    }

    const checkTableStmt = this.getTableExistsStatement()

    for (const table of this.watchedTables) {
      const exists = checkTableStmt.get(table)
      if (!exists) {
        throw new Error(
          `SQLite watched table "${table}" does not exist in main.sqlite_master.`,
        )
      }

      for (const [suffix, operation] of TRIGGER_OPERATIONS) {
        const triggerName = `${SQLITE_TRIGGER_PREFIX}${table}_${suffix}`
        if (this.installedTriggers.has(triggerName)) {
          continue
        }

        this.db.exec(`
          CREATE TEMP TRIGGER IF NOT EXISTS "${triggerName}"
          AFTER ${operation} ON main."${table}"
          WHEN NOT EXISTS (
            SELECT 1 FROM temp."${SQLITE_TEMP_DIRTY_TABLE}" WHERE "tbl" = '${table}'
          )
          BEGIN
            INSERT INTO temp."${SQLITE_TEMP_DIRTY_TABLE}" ("tbl") VALUES ('${table}');
            SELECT ${SQLITE_SCHEDULE_FUNCTION}();
          END;
        `)
        this.installedTriggers.add(triggerName)
      }
    }
  }

  /**
   * Synchronously drains committed dirty tables and notifies matching listeners
   * when the connection is outside an active SQLite transaction.
   */
  flush(): void {
    if (this.closed || !this.db.isOpen) {
      this.clearAsyncTimer()
      return
    }

    if (this.db.isTransaction) {
      this.ensureAsyncTransactionWatch()
      return
    }

    this.clearAsyncTimer()

    const rows = this.getDrainDirtyStatement().all() as Array<{
      readonly tbl: string
    }>

    if (rows.length === 0) {
      return
    }

    const dirtyTables = new Set<string>()
    for (const row of rows) {
      dirtyTables.add(row.tbl)
    }

    for (const subscription of [...this.subscriptions]) {
      let matches = false

      for (const table of subscription.tables) {
        if (dirtyTables.has(table)) {
          matches = true
          break
        }
      }

      if (matches) {
        try {
          subscription.listener(dirtyTables)
        } catch {
          // Isolate listener errors so sibling observers still receive dirty table sets.
        }
      }
    }
  }

  /**
   * Cancels pending flushes, drops owned `TEMP` triggers and table, and detaches
   * all listeners.
   */
  close(): void {
    if (this.closed) {
      return
    }

    this.closed = true
    this.clearAsyncTimer()
    this.subscriptions.clear()
    this.drainDirtyStmt = null
    this.tableExistsStmt = null

    if (!this.db.isOpen) {
      return
    }

    try {
      for (const triggerName of this.installedTriggers) {
        this.db.exec(`DROP TRIGGER IF EXISTS temp."${triggerName}";`)
      }
      this.installedTriggers.clear()

      if (!this.db.isTransaction) {
        this.db.exec(`DROP TABLE IF EXISTS temp."${SQLITE_TEMP_DIRTY_TABLE}";`)
      }
    } catch {
      // Connection teardown ignores best-effort TEMP object cleanup failures.
    }
  }

  private initializeTempObjects(): void {
    this.db.function(
      SQLITE_SCHEDULE_FUNCTION,
      { deterministic: false, directOnly: false },
      () => {
        this.scheduleFlush()
        return 0
      },
    )

    this.db.exec(`
      CREATE TEMP TABLE IF NOT EXISTS "${SQLITE_TEMP_DIRTY_TABLE}" (
        "tbl" TEXT PRIMARY KEY
      ) WITHOUT ROWID;
    `)
  }

  private scheduleFlush(): void {
    if (this.closed || this.microtaskScheduled) {
      return
    }

    this.microtaskScheduled = true
    queueMicrotask(() => {
      this.microtaskScheduled = false
      this.flush()
    })
  }

  private ensureAsyncTransactionWatch(): void {
    if (this.closed || this.asyncTxTimer !== null) {
      return
    }

    this.asyncTxTimer = setTimeout(() => {
      this.asyncTxTimer = null
      this.flush()
    }, SQLITE_ASYNC_TX_DRAIN_MS)
    this.asyncTxTimer.unref?.()
  }

  private clearAsyncTimer(): void {
    if (this.asyncTxTimer !== null) {
      clearTimeout(this.asyncTxTimer)
      this.asyncTxTimer = null
    }
  }

  private getDrainDirtyStatement(): StatementSync {
    if (!this.drainDirtyStmt) {
      this.drainDirtyStmt = this.db.prepare(
        `DELETE FROM temp."${SQLITE_TEMP_DIRTY_TABLE}" RETURNING "tbl"`,
      )
    }

    return this.drainDirtyStmt
  }

  private getTableExistsStatement(): StatementSync {
    if (!this.tableExistsStmt) {
      this.tableExistsStmt = this.db.prepare(
        "SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = ?",
      )
    }

    return this.tableExistsStmt
  }
}
