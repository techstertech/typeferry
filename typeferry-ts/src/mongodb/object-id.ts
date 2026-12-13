import { ObjectId } from 'mongodb'

export { ObjectId }

export type ObjectIdLike =
  | ObjectId
  | string
  | { readonly toHexString: () => string }
  | { readonly toString: () => string }

const HEX_24_PATTERN = /^[0-9a-f]{24}$/iu

function normalizeObjectIdValue(
  value: ObjectIdLike | null | undefined,
): string | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return value
  if (
    typeof value === 'object' &&
    'toHexString' in value &&
    typeof value.toHexString === 'function'
  ) {
    return value.toHexString()
  }

  const stringValue = String(value)
  return stringValue === '[object Object]' ? null : stringValue
}

/**
 * Compares two `ObjectId` instances or string identifiers safely without
 * serializing objects via JSON.
 */
export function isObjectIdEqual(
  id1: ObjectIdLike | null | undefined,
  id2: ObjectIdLike | null | undefined,
): boolean {
  const left = normalizeObjectIdValue(id1)
  const right = normalizeObjectIdValue(id2)
  if (left === null || right === null) return false

  if (left === right) return true

  return (
    HEX_24_PATTERN.test(left) &&
    HEX_24_PATTERN.test(right) &&
    left.toLowerCase() === right.toLowerCase()
  )
}

/**
 * Returns whether `id` matches any element of `ids` according to {@link isObjectIdEqual}.
 */
export function isObjectIdInArray(
  id: ObjectIdLike | null | undefined,
  ids: readonly (ObjectIdLike | null | undefined)[] | null | undefined,
): boolean {
  if (!Array.isArray(ids)) return false
  return ids.some(entry => isObjectIdEqual(entry, id))
}
