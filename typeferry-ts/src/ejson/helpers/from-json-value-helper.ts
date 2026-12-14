/**
 * Either return the argument changed to have the non-json
 * rep of itself (the Object version) or the argument itself.
 * DOES NOT RECURSE into ordinary objects/arrays. For full recursive decoding,
 * use `EJSON.fromJSONValue`.
 */
import {
  binaryConverter,
  customConverter,
  dateConverter,
  escapeConverter,
  infNaNConverter,
  regexpConverter,
} from '../built-in-converters'
import { hasOwn, isObjectRecord } from '../utils'

const DOLLAR_CHAR_CODE = 36

export const fromJSONValueHelper = (value: unknown, depth = 0): unknown => {
  if (!isObjectRecord(value) || Array.isArray(value)) {
    return value
  }

  const keys = Object.keys(value)
  const keyCount = keys.length

  if (keyCount === 0 || keyCount > 2) {
    return value
  }

  const firstKey = keys[0]
  if (firstKey === undefined || firstKey.charCodeAt(0) !== DOLLAR_CHAR_CODE) {
    return value
  }

  if (keyCount === 1) {
    switch (firstKey) {
      case '$date':
        return dateConverter.fromJSONValue(value)
      case '$InfNaN':
        return infNaNConverter.fromJSONValue(value)
      case '$binary':
        return binaryConverter.fromJSONValue(value)
      case '$escape':
        return escapeConverter.fromJSONValue(value, depth)
      default:
        return value
    }
  }

  const secondKey = keys[1]
  if (secondKey === undefined || secondKey.charCodeAt(0) !== DOLLAR_CHAR_CODE) {
    return value
  }

  if (hasOwn(value, '$regexp') && hasOwn(value, '$flags')) {
    return regexpConverter.fromJSONValue(value)
  }

  if (hasOwn(value, '$type') && hasOwn(value, '$value')) {
    return customConverter.fromJSONValue(value)
  }

  return value
}
