import { encodeBase64 } from './base64'
import { customConverter, escapeConverter } from './built-in-converters'
import { isBinary } from './is-binary'
import {
  MAX_EJSON_DEPTH,
  defineOwnProperty,
  isArguments,
  isFunction,
  isNonPlainObject,
  isObjectAndNotNull,
} from './utils'

const DOLLAR_CHAR_CODE = 36

function isEscapeKeyCandidate(keys: readonly string[]): boolean {
  const count = keys.length
  return (
    (count === 1 || count === 2) &&
    keys[0] !== undefined &&
    keys[0].charCodeAt(0) === DOLLAR_CHAR_CODE
  )
}

function encodeArray(
  arr: ArrayLike<unknown>,
  depth: number,
  seen: WeakSet<object>,
  copyOnWrite: boolean,
  forceCopy: boolean,
): unknown[] {
  seen.add(arr as unknown as object)
  const len = arr.length
  if (!copyOnWrite || forceCopy) {
    const out: unknown[] = []
    for (let i = 0; i < len; i++) {
      const val = arr[i]
      if (isObjectAndNotNull(val)) {
        if (seen.has(val)) continue
        seen.add(val)
      }
      const encoded = encodeNode(val, depth + 1, seen, copyOnWrite)
      if (encoded !== undefined) {
        out.push(encoded)
      }
    }
    return out
  }

  let out: unknown[] | undefined
  for (let i = 0; i < len; i++) {
    const val = arr[i]
    if (isObjectAndNotNull(val)) {
      if (seen.has(val)) {
        if (!out) {
          out = []
          for (let j = 0; j < i; j++) out.push(arr[j])
        }
        continue
      }
      seen.add(val)
    }

    const encoded = encodeNode(val, depth + 1, seen, true)
    if (encoded === undefined) {
      if (!out) {
        out = []
        for (let j = 0; j < i; j++) out.push(arr[j])
      }
      continue
    }

    if (out) {
      out.push(encoded)
    } else if (encoded !== val) {
      out = []
      for (let j = 0; j < i; j++) out.push(arr[j])
      out.push(encoded)
    }
  }

  return out ?? (arr as unknown[])
}

function encodePlainObject(
  record: Record<string, unknown>,
  depth: number,
  seen: WeakSet<object>,
  copyOnWrite: boolean,
): Record<string, unknown> {
  const keys = Object.keys(record)

  if (isEscapeKeyCandidate(keys) && escapeConverter.matchObject(record)) {
    return escapeConverter.toJSONValue(record, depth) as Record<string, unknown>
  }

  seen.add(record)

  if (!copyOnWrite) {
    const out: Record<string, unknown> = {}
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]
      if (key === undefined) continue
      const val = record[key]
      if (isObjectAndNotNull(val)) {
        if (seen.has(val)) continue
        seen.add(val)
      }
      defineOwnProperty(out, key, encodeNode(val, depth + 1, seen, false))
    }
    return out
  }

  let out: Record<string, unknown> | undefined
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]
    if (key === undefined) continue
    const val = record[key]

    if (isObjectAndNotNull(val)) {
      if (seen.has(val)) {
        if (!out) {
          out = {}
          for (let j = 0; j < i; j++) {
            const prevKey = keys[j]
            if (prevKey !== undefined) {
              defineOwnProperty(out, prevKey, record[prevKey])
            }
          }
        }
        continue
      }
      seen.add(val)
    }

    const encoded = encodeNode(val, depth + 1, seen, true)
    if (out) {
      defineOwnProperty(out, key, encoded)
    } else if (encoded !== val) {
      out = {}
      for (let j = 0; j < i; j++) {
        const prevKey = keys[j]
        if (prevKey !== undefined) {
          defineOwnProperty(out, prevKey, record[prevKey])
        }
      }
      defineOwnProperty(out, key, encoded)
    }
  }

  return out ?? record
}

function encodeNode(
  item: unknown,
  depth: number,
  seen: WeakSet<object>,
  copyOnWrite: boolean,
): unknown {
  if (depth > MAX_EJSON_DEPTH) {
    throw new RangeError('Maximum EJSON nesting depth exceeded')
  }

  if (item === null || item === undefined) {
    return item
  }

  const kind = typeof item
  if (kind === 'string' || kind === 'boolean') {
    return item
  }
  if (kind === 'number') {
    if (Number.isFinite(item)) return item
    return {
      $InfNaN: Number.isNaN(item) ? 0 : item === Infinity ? 1 : -1,
    }
  }
  if (kind !== 'object') {
    return item
  }

  if (item instanceof Date) {
    return { $date: item.getTime() }
  }
  if (item instanceof RegExp) {
    return { $regexp: item.source, $flags: item.flags }
  }
  if (isBinary(item)) {
    return { $binary: encodeBase64(item) }
  }

  if (Array.isArray(item)) {
    return encodeArray(item, depth, seen, copyOnWrite, false)
  }

  if (isArguments(item)) {
    return encodeArray(item, depth, seen, copyOnWrite, true)
  }

  const record = item as Record<string, unknown>
  const nonPlain = isNonPlainObject(record)

  if (nonPlain && record._bsontype === 'ObjectId' && isFunction(record.toString)) {
    return record.toString()
  }

  if (
    nonPlain &&
    (record.constructor?.name === 'model' || isObjectAndNotNull(record.$__)) &&
    isObjectAndNotNull(record._doc)
  ) {
    return encodeNode(record._doc, depth + 1, seen, copyOnWrite)
  }

  if (customConverter.matchObject(record)) {
    return customConverter.toJSONValue(record)
  }

  if (nonPlain && isFunction(record.clone)) {
    return encodeNode(record.clone(), depth + 1, seen, copyOnWrite)
  }

  return encodePlainObject(record, depth, seen, copyOnWrite)
}

/**
 * Converts a runtime JavaScript/EJSON value tree into a detached JSON-compatible value.
 */
export const toJSONValue = (item: unknown, depth = 0): unknown => {
  return encodeNode(item, depth, new WeakSet(), false)
}

/**
 * Prepares an EJSON value tree for immediate read-only consumption by `JSON.stringify`
 * using copy-on-write to skip cloning plain objects and arrays that contain no EJSON types.
 */
export const prepareJsonForStringify = (item: unknown): unknown => {
  return encodeNode(item, 0, new WeakSet(), true)
}
