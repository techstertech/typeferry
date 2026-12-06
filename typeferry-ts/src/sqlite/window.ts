import { EJSON } from '../ejson'
import { canonicalSqliteLiveId, isValidSqliteLiveId } from './identity'
import type {
  SqliteLiveRow,
  SqliteLiveWindowSpliceOperation,
} from './types'

/**
 * Derives one minimal contiguous `window-splice` between two ordered row arrays.
 *
 * Returns `null` when both windows are EJSON-equal.
 */
export function createSqliteLiveWindowSplice<TRow extends SqliteLiveRow>(
  previous: readonly TRow[],
  current: readonly TRow[],
): SqliteLiveWindowSpliceOperation<TRow> | null {
  let prefix = 0

  while (
    prefix < previous.length &&
    prefix < current.length &&
    EJSON.equals(previous[prefix], current[prefix])
  ) {
    prefix += 1
  }

  if (prefix === previous.length && prefix === current.length) {
    return null
  }

  let suffix = 0

  while (
    suffix < previous.length - prefix &&
    suffix < current.length - prefix &&
    EJSON.equals(
      previous[previous.length - 1 - suffix],
      current[current.length - 1 - suffix],
    )
  ) {
    suffix += 1
  }

  const operation: SqliteLiveWindowSpliceOperation<TRow> = {
    type: 'window-splice',
    index: prefix,
    deleteCount: previous.length - prefix - suffix,
    rows: current.slice(prefix, current.length - suffix),
  }
  const applied = applySqliteLiveWindowSplice(previous, operation)

  if (!applied || !EJSON.equals(applied, current)) {
    throw new Error('SQLite live ordered window splice invariant failed.')
  }

  return operation
}

/**
 * Applies a `window-splice` operation after validating bounds and unique row IDs.
 *
 * Returns `null` when bounds are invalid, any row lacks a valid `SqliteLiveId`,
 * or the resulting window contains duplicate canonical row IDs.
 */
export function applySqliteLiveWindowSplice<TRow extends SqliteLiveRow>(
  previous: readonly TRow[],
  operation: SqliteLiveWindowSpliceOperation<TRow>,
): readonly TRow[] | null {
  if (
    !Number.isSafeInteger(operation.index) ||
    !Number.isSafeInteger(operation.deleteCount) ||
    operation.index < 0 ||
    operation.deleteCount < 0 ||
    operation.index > previous.length ||
    operation.index + operation.deleteCount > previous.length
  ) {
    return null
  }

  const nextRows = previous
    .slice(0, operation.index)
    .concat(operation.rows, previous.slice(operation.index + operation.deleteCount))

  const seenIdentities = new Set<string>()

  for (const row of nextRows) {
    if (!row || typeof row !== 'object' || !isValidSqliteLiveId(row.id)) {
      return null
    }

    const identity = canonicalSqliteLiveId(row.id)
    if (seenIdentities.has(identity)) {
      return null
    }

    seenIdentities.add(identity)
  }

  return nextRows
}
