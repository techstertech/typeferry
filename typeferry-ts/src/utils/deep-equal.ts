function areArraysEqual(a: readonly unknown[], b: readonly unknown[]): boolean {
  if (a.length !== b.length) {
    return false
  }

  for (let index = 0; index < a.length; index += 1) {
    if (!deepEqual(a[index], b[index])) {
      return false
    }
  }

  return true
}

function areByteViewsEqual(
  a: ArrayBufferView,
  b: ArrayBufferView,
): boolean {
  if (a.byteLength !== b.byteLength) {
    return false
  }

  const bytesA = new Uint8Array(a.buffer, a.byteOffset, a.byteLength)
  const bytesB = new Uint8Array(b.buffer, b.byteOffset, b.byteLength)

  for (let index = 0; index < bytesA.length; index += 1) {
    if (bytesA[index] !== bytesB[index]) {
      return false
    }
  }

  return true
}

function areMapsEqual(
  a: Map<unknown, unknown>,
  b: Map<unknown, unknown>,
): boolean {
  if (a.size !== b.size) {
    return false
  }

  for (const [key, value] of a) {
    if (!b.has(key) || !deepEqual(value, b.get(key))) {
      return false
    }
  }

  return true
}

function areSetsEqual(a: Set<unknown>, b: Set<unknown>): boolean {
  if (a.size !== b.size) {
    return false
  }

  for (const value of a) {
    if (!b.has(value)) {
      return false
    }
  }

  return true
}

function areRecordsEqual(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
): boolean {
  const keysA = Object.keys(a)
  if (keysA.length !== Object.keys(b).length) {
    return false
  }

  for (const key of keysA) {
    if (
      !Object.prototype.hasOwnProperty.call(b, key) ||
      !deepEqual(a[key], b[key])
    ) {
      return false
    }
  }

  return true
}

function areObjectsEqual(a: object, b: object): boolean {
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) {
    return false
  }

  if (Array.isArray(a) && Array.isArray(b)) {
    return areArraysEqual(a, b)
  }

  if (a instanceof Date && b instanceof Date) {
    return Object.is(a.getTime(), b.getTime())
  }

  if (a instanceof RegExp && b instanceof RegExp) {
    return a.source === b.source && a.flags === b.flags
  }

  if (ArrayBuffer.isView(a) && ArrayBuffer.isView(b)) {
    return areByteViewsEqual(a, b)
  }

  if (a instanceof Map && b instanceof Map) {
    return areMapsEqual(a, b)
  }

  if (a instanceof Set && b instanceof Set) {
    return areSetsEqual(a, b)
  }

  return areRecordsEqual(
    a as Record<string, unknown>,
    b as Record<string, unknown>,
  )
}

/**
 * Structural deep equality across primitives (including `NaN`), arrays, plain
 * and null-prototype objects, `Date`, `RegExp`, typed arrays, `Map`, and `Set`.
 */
export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) {
    return true
  }

  if (a && b && typeof a === 'object' && typeof b === 'object') {
    return areObjectsEqual(a, b)
  }

  return Number.isNaN(a) && Number.isNaN(b)
}
