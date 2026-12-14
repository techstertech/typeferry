import { fromJSONValueHelper } from './helpers/from-json-value-helper'
import {
  MAX_EJSON_DEPTH,
  defineOwnProperty,
  isObject,
  isObjectRecord,
} from './utils'

/**
 * Recursively decodes an EJSON JSON-compatible tree into runtime values
 * without mutating the caller's input object graph.
 */
export const fromJSONValue = (item: unknown, depth = 0): unknown => {
  if (depth > MAX_EJSON_DEPTH) {
    throw new RangeError('Maximum EJSON nesting depth exceeded')
  }

  if (item === null || !isObject(item)) {
    return item
  }

  if (Array.isArray(item)) {
    const result = new Array<unknown>(item.length)
    for (let i = 0; i < item.length; i++) {
      result[i] = fromJSONValue(item[i], depth + 1)
    }
    return result
  }

  const converted = fromJSONValueHelper(item, depth)
  if (converted !== item) {
    return converted
  }

  if (!isObjectRecord(item)) {
    return item
  }

  const keys = Object.keys(item)
  const result: Record<string, unknown> = {}
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]
    if (key === undefined) continue
    defineOwnProperty(result, key, fromJSONValue(item[key], depth + 1))
  }

  return result
}
