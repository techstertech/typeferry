import { EJSON } from '../ejson'
import type { SqliteLiveId } from './types'

/**
 * Checks whether an untrusted value is a valid `SqliteLiveId`.
 *
 * Accepts non-empty strings and safe finite integers so wire keys serialize
 * losslessly through EJSON without floating-point or BigInt ambiguity.
 */
export function isValidSqliteLiveId(value: unknown): value is SqliteLiveId {
  if (typeof value === 'string') {
    return value.length > 0
  }

  if (typeof value === 'number') {
    return Number.isSafeInteger(value)
  }

  return false
}

/**
 * Validates and returns a `SqliteLiveId`, throwing when the value is invalid.
 */
export function assertSqliteLiveId(
  value: unknown,
  context = 'SQLite live row',
): SqliteLiveId {
  if (!isValidSqliteLiveId(value)) {
    throw new Error(
      `${context} must define "id" as a non-empty string or safe integer.`,
    )
  }

  return value
}

/**
 * Produces a collision-proof canonical dictionary key for a `SqliteLiveId`.
 *
 * Using canonical EJSON serialization keeps numeric `42` and string `"42"`
 * distinct inside client and server lookup maps.
 */
export function canonicalSqliteLiveId(id: SqliteLiveId): string {
  return EJSON.stringify(id, { canonical: true })
}
