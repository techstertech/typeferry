import { isPlainObject } from './lodash'

function copyOwnProperties(
  target: Record<string, unknown>,
  source: object,
): void {
  const record = source as Record<string, unknown>
  for (const key of Object.keys(record)) {
    Object.defineProperty(target, key, {
      value: record[key],
      enumerable: true,
      writable: true,
      configurable: true,
    })
  }
}

/**
 * Get the params and the result and combine in a single output.
 *
 * @param func
 */
export function intercept<TThis, TParams extends object, TResult>(
  func: (this: TThis, params: TParams) => TResult | Promise<TResult>,
) {
  return async function (this: TThis, params: TParams) {
    let result = func.call(this, params)

    if (func.constructor.name === 'AsyncFunction' || result instanceof Promise)
      result = await result

    /**
     * If the result is not an object, return it as is. We need to support primitives.
     */
    if (result != null && !isPlainObject(result)) {
      return result
    }

    const merged: Record<string, unknown> = {}
    if (params != null && typeof params === 'object') {
      copyOwnProperties(merged, params)
    }
    if (result != null) {
      copyOwnProperties(merged, result as object)
    }
    return merged
  }
}
