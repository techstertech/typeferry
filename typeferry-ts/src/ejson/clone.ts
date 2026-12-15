import { EJSON } from './index'
import {
  MAX_EJSON_DEPTH,
  defineOwnProperty,
  isArguments,
  isFunction,
  isNonPlainObject,
  isObject,
  isObjectAndNotNull,
} from './utils'

function cloneSpecialTypes(
  val: any,
  internalClone: (v: any) => any,
): { handled: boolean; result?: any } {
  const nonPlain = isNonPlainObject(val)

  if (nonPlain && val._bsontype === 'ObjectId' && isFunction(val.toString)) {
    return { handled: true, result: val.toString() }
  }

  /**
   * Embedded documents have different constructors but share document storage
   * and state. Never visit their internal parent backlinks: doing so consumes
   * parent fields in the shared-reference guard before those fields are cloned.
   */
  if (
    nonPlain &&
    (val.constructor?.name === 'model' || isObjectAndNotNull(val.$__)) &&
    isObjectAndNotNull(val._doc)
  ) {
    return { handled: true, result: internalClone(val._doc) }
  }

  if (EJSON.isBinary(val)) {
    if (val instanceof Uint8Array) {
      return { handled: true, result: new Uint8Array(val) }
    }
    const ret = EJSON.newBinary(val.length)
    for (let i = 0; i < val.length; i++) ret[i] = val[i] ?? 0
    return { handled: true, result: ret }
  }

  if (nonPlain && isFunction(val.clone)) {
    return { handled: true, result: val.clone() }
  }

  if (EJSON._isCustomType(val)) {
    return {
      handled: true,
      result: EJSON.fromJSONValue(internalClone(EJSON.toJSONValue(val))),
    }
  }

  return { handled: false }
}

export const clone = (rootVal: any) => {
  const set = new WeakSet()

  function cloneArray(arr: ArrayLike<any>, depth: number): any[] {
    const out: any[] = []

    for (let i = 0; i < arr.length; i++) {
      const val = arr[i]
      if (isObjectAndNotNull(val)) {
        if (set.has(val as object)) continue
        set.add(val as object)
      }
      const cloned = internalClone(val, depth + 1)
      if (cloned !== undefined) {
        out.push(cloned)
      }
    }

    return out
  }

  function internalClone(internalVal: any, depth = 0): any {
    if (depth > MAX_EJSON_DEPTH) {
      throw new RangeError('Maximum EJSON nesting depth exceeded')
    }

    if (internalVal === null || !isObject(internalVal)) {
      return internalVal
    }
    if (internalVal instanceof Date) {
      return new Date(internalVal.getTime())
    }
    if (internalVal instanceof RegExp) {
      return internalVal
    }

    const specialResult = cloneSpecialTypes(internalVal, v =>
      internalClone(v, depth + 1),
    )
    if (specialResult.handled) return specialResult.result

    if (Array.isArray(internalVal)) {
      set.add(internalVal)
      return cloneArray(internalVal, depth)
    }

    if (isArguments(internalVal)) {
      set.add(internalVal)
      return cloneArray(internalVal, depth)
    }

    set.add(internalVal)

    const ret: Record<string, unknown> = {}
    const keys = Object.keys(internalVal)
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]
      if (key === undefined) continue
      const val = internalVal[key]
      if (isObjectAndNotNull(val)) {
        if (set.has(val)) continue
        set.add(val)
      }
      defineOwnProperty(ret, key, internalClone(val, depth + 1))
    }

    return ret
  }

  return internalClone(rootVal)
}
