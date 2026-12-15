/**
 * Atomic `$set` / `$unset` field operations produced from a partial persistence update.
 */
export interface MongoFieldUpdate {
  readonly $set: Record<string, unknown>
  readonly $unset: Record<string, ''>
}

const FORBIDDEN_UPDATE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function assertSafeUpdateField(key: string): void {
  if (!key || key.startsWith('$') || key.includes('\0') || FORBIDDEN_UPDATE_KEYS.has(key)) {
    throw new TypeError(`Invalid update field key: ${key}`)
  }
}

/**
 * Splits nullable, `undefined`, and empty-string field removals into `$unset`
 * while preserving all other values (including `false` and `0`) in `$set`.
 */
export function createUpdateQuery<T extends object>(data: T): MongoFieldUpdate {
  const $set: Record<string, unknown> = {}
  const $unset: Record<string, ''> = {}

  for (const [key, value] of Object.entries(data)) {
    assertSafeUpdateField(key)
    if (value === null || value === undefined || value === '') {
      $unset[key] = ''
    } else {
      $set[key] = value
    }
  }

  return {
    $set,
    $unset,
  }
}
