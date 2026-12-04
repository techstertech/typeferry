import type { DatabaseSync } from 'node:sqlite'

import { EJSON } from '../../ejson'
import { assertSqliteLiveId, canonicalSqliteLiveId } from '../identity'
import type {
  SqliteLiveDelta,
  SqliteLiveOperation,
  SqliteLiveRow,
  SqliteLiveSnapshot,
} from '../types'
import { createSqliteLiveWindowSplice } from '../window'
import type { SqliteTableChangeSource } from './source'
import type { SqliteLiveRuntimePublication } from './types'

/**
 * Options required to maintain one connection-owned SQLite live query result.
 */
export interface SqliteLiveObserverOptions {
  /**
   * Stable client subscription identifier.
   */
  readonly subscriptionId: string
  /**
   * Unique generation allocated for this observer incarnation.
   */
  readonly generation: string
  /**
   * Native `DatabaseSync` queried for snapshots and refreshes.
   */
  readonly db: DatabaseSync
  /**
   * Validated runtime publication contract.
   */
  readonly publication: SqliteLiveRuntimePublication
  /**
   * Immutable scope returned by `publication.authorize`.
   */
  readonly scope: unknown
  /**
   * Validated subscription arguments.
   */
  readonly args: unknown
  /**
   * Shared transactional table-change source.
   */
  readonly source: SqliteTableChangeSource
  /**
   * Maximum rows accepted in one snapshot or refresh evaluation.
   */
  readonly maxSnapshotRows: number
  /**
   * Sends a contiguous delta batch to the owning WebSocket peer.
   */
  readonly onDelta: (delta: SqliteLiveDelta) => void
  /**
   * Marks the owning subscription stale when refresh evaluation fails.
   */
  readonly onStale: () => void
}

/**
 * Maintains authoritative SQLite query membership and emits atomic deltas.
 */
export class SqliteLiveObserver {
  private readonly rowsByKey = new Map<string, SqliteLiveRow>()
  private orderedRows: readonly SqliteLiveRow[] = []
  private unsubscribeSource: (() => void) | null = null
  private stopped = false
  private sequence = 0

  /**
   * Creates one connection-private SQLite live observer.
   */
  constructor(private readonly options: SqliteLiveObserverOptions) {}

  /**
   * Evaluates the initial read-only SQLite snapshot and starts table observation.
   */
  start(): SqliteLiveSnapshot {
    const initialRows = this.evaluateNormalizedRows()

    if (this.options.publication.ordered) {
      this.orderedRows = initialRows
    } else {
      for (const row of initialRows) {
        this.rowsByKey.set(canonicalSqliteLiveId(row.id), row)
      }
    }

    this.unsubscribeSource = this.options.source.subscribe(
      this.options.publication.tables,
      () => {
        this.refresh()
      },
    )

    return {
      subscriptionId: this.options.subscriptionId,
      generation: this.options.generation,
      sequence: this.sequence,
      ordered: this.options.publication.ordered,
      rows: this.options.publication.ordered
        ? this.orderedRows
        : [...this.rowsByKey.values()],
    }
  }

  /**
   * Detaches table listeners and clears retained row snapshots.
   */
  stop(): void {
    if (this.stopped) {
      return
    }

    this.stopped = true
    this.unsubscribeSource?.()
    this.unsubscribeSource = null
    this.rowsByKey.clear()
    this.orderedRows = []
  }

  private refresh(): void {
    if (this.stopped) {
      return
    }

    let nextRows: readonly SqliteLiveRow[]

    try {
      nextRows = this.evaluateNormalizedRows()
    } catch {
      if (!this.stopped) {
        this.stop()
        this.options.onStale()
      }
      return
    }

    if (this.options.publication.ordered) {
      this.refreshOrdered(nextRows)
      return
    }

    this.refreshUnordered(nextRows)
  }

  private refreshOrdered(nextRows: readonly SqliteLiveRow[]): void {
    let splice: ReturnType<typeof createSqliteLiveWindowSplice>

    try {
      splice = createSqliteLiveWindowSplice(this.orderedRows, nextRows)
    } catch {
      this.stop()
      this.options.onStale()
      return
    }

    if (!splice) {
      return
    }

    this.orderedRows = nextRows
    this.options.onDelta({
      type: 'delta',
      subscriptionId: this.options.subscriptionId,
      generation: this.options.generation,
      sequence: ++this.sequence,
      operations: [splice],
    })
  }

  private refreshUnordered(nextRows: readonly SqliteLiveRow[]): void {
    const nextMap = new Map<string, SqliteLiveRow>()
    for (const row of nextRows) {
      nextMap.set(canonicalSqliteLiveId(row.id), row)
    }

    const operations: SqliteLiveOperation[] = []

    for (const [key, previousRow] of this.rowsByKey) {
      if (!nextMap.has(key)) {
        this.rowsByKey.delete(key)
        operations.push({ type: 'removed', id: previousRow.id })
      }
    }

    for (const [key, nextRow] of nextMap) {
      const previousRow = this.rowsByKey.get(key)
      this.rowsByKey.set(key, nextRow)

      if (!previousRow) {
        operations.push({ type: 'added', row: nextRow })
      } else if (!EJSON.equals(previousRow, nextRow)) {
        operations.push({ type: 'changed', row: nextRow })
      }
    }

    if (operations.length === 0) {
      return
    }

    this.options.onDelta({
      type: 'delta',
      subscriptionId: this.options.subscriptionId,
      generation: this.options.generation,
      sequence: ++this.sequence,
      operations,
    })
  }

  private evaluateNormalizedRows(): readonly SqliteLiveRow[] {
    const rawRows = runReadOnlySqliteQuery(this.options.db, () =>
      this.options.publication.query(
        this.options.db,
        this.options.scope,
        this.options.args,
      ),
    )

    if (!Array.isArray(rawRows)) {
      throw new Error(
        `SQLite live publication "${this.options.publication.name}" must return an array of rows.`,
      )
    }

    if (rawRows.length > this.options.maxSnapshotRows) {
      throw new Error(
        `SQLite live snapshot for "${this.options.publication.name}" exceeds ${this.options.maxSnapshotRows} rows.`,
      )
    }

    const normalizedRows: SqliteLiveRow[] = []
    const seenKeys = new Set<string>()

    for (const rawRow of rawRows) {
      if (!rawRow || typeof rawRow !== 'object') {
        throw new Error(
          `SQLite live publication "${this.options.publication.name}" returned a non-object row.`,
        )
      }

      // Normalize null-prototype `StatementSync` rows and detach nested mutable values.
      const detachedRow = EJSON.clone({ ...(rawRow as SqliteLiveRow) })
      const plainRow = deepFreezeRow(detachedRow)
      const validId = assertSqliteLiveId(
        plainRow.id,
        `SQLite live publication "${this.options.publication.name}" row`,
      )
      const canonicalKey = canonicalSqliteLiveId(validId)

      if (seenKeys.has(canonicalKey)) {
        throw new Error(
          `SQLite live publication "${this.options.publication.name}" returned duplicate row id ${canonicalKey}.`,
        )
      }

      seenKeys.add(canonicalKey)
      normalizedRows.push(plainRow)
    }

    return normalizedRows
  }
}

/**
 * Executes `callback` under `PRAGMA query_only = ON` and restores the previous
 * `query_only` state afterward so publication queries cannot mutate SQLite.
 */
export function runReadOnlySqliteQuery<TResult>(
  db: DatabaseSync,
  callback: () => TResult,
): TResult {
  const current = db.prepare('PRAGMA query_only').get() as
    | { readonly query_only?: number }
    | undefined
  const wasReadOnly = current?.query_only === 1

  if (!wasReadOnly) {
    db.exec('PRAGMA query_only = ON;')
  }

  try {
    return callback()
  } finally {
    if (!wasReadOnly && db.isOpen) {
      db.exec('PRAGMA query_only = OFF;')
    }
  }
}

function deepFreezeRow<TValue>(value: TValue): TValue {
  if (
    value === null ||
    typeof value !== 'object' ||
    value instanceof Date ||
    value instanceof RegExp ||
    ArrayBuffer.isView(value)
  ) {
    return value
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      deepFreezeRow(item)
    }

    return Object.freeze(value)
  }

  const prototype = Object.getPrototypeOf(value)
  if (prototype === Object.prototype || prototype === null) {
    for (const nested of Object.values(value as Record<string, unknown>)) {
      deepFreezeRow(nested)
    }

    return Object.freeze(value)
  }

  return value
}
