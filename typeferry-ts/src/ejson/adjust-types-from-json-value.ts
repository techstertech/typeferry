/**
 * In-place EJSON type adjustment for freshly parsed JSON trees.
 */
import { fromJSONValueHelper } from './helpers/from-json-value-helper'
import {
  MAX_EJSON_DEPTH,
  defineOwnProperty,
  isObject,
  isObjectRecord,
} from './utils'

export const adjustTypesFromJSONValue = (obj: unknown, depth = 0): unknown => {
  if (depth > MAX_EJSON_DEPTH) {
    throw new RangeError('Maximum EJSON nesting depth exceeded')
  }

  if (obj === null || !isObject(obj)) {
    return obj
  }

  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) {
      const value: unknown = obj[i]
      if (value !== null && isObject(value)) {
        const changed = fromJSONValueHelper(value, depth)
        if (value !== changed) {
          obj[i] = changed
        } else {
          adjustTypesFromJSONValue(value, depth + 1)
        }
      }
    }
    return obj
  }

  const maybeChanged = fromJSONValueHelper(obj, depth)
  if (maybeChanged !== obj) {
    return maybeChanged
  }

  if (!isObjectRecord(obj)) return obj

  const keys = Object.keys(obj)
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]
    if (key === undefined) continue
    const value = obj[key]
    if (value !== null && isObject(value)) {
      const changed = fromJSONValueHelper(value, depth)
      if (value !== changed) {
        defineOwnProperty(obj, key, changed)
      } else {
        adjustTypesFromJSONValue(value, depth + 1)
      }
    }
  }

  return obj
}
