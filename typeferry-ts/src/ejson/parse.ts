import { adjustTypesFromJSONValue } from './adjust-types-from-json-value'

/**
 * Parses an EJSON wire string into runtime JavaScript values.
 */
export const parse = (item: unknown): unknown => {
  if (typeof item !== 'string') {
    throw new Error('EJSON.parse argument should be a string')
  }

  const parsed: unknown = JSON.parse(item)
  return adjustTypesFromJSONValue(parsed, 0)
}
