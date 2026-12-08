import { describe, expect, it } from 'vitest'

import { deepEqual } from './deep-equal'

class Box {
  constructor(readonly value: number) {}
}

describe('deepEqual', () => {
  it('compares primitives, NaN, zero signs, null, and undefined', () => {
    expect(deepEqual(1, 1)).toBe(true)
    expect(deepEqual(1, 2)).toBe(false)
    expect(deepEqual('a', 'a')).toBe(true)
    expect(deepEqual(true, false)).toBe(false)
    expect(deepEqual(null, null)).toBe(true)
    expect(deepEqual(undefined, undefined)).toBe(true)
    expect(deepEqual(null, undefined)).toBe(false)
    expect(deepEqual(Number.NaN, Number.NaN)).toBe(true)
    expect(deepEqual(+0, -0)).toBe(true)
  })

  it('compares nested plain objects regardless of key order and rejects extra keys', () => {
    expect(
      deepEqual(
        { a: 1, b: { c: 2, d: undefined } },
        { b: { d: undefined, c: 2 }, a: 1 },
      ),
    ).toBe(true)
    expect(deepEqual({ a: 1, b: undefined }, { a: 1 })).toBe(false)
  })

  it('compares null-prototype objects safely', () => {
    const a = Object.assign(Object.create(null) as Record<string, unknown>, {
      x: 1,
      toString: 'ok',
    })
    const b = Object.assign(Object.create(null) as Record<string, unknown>, {
      toString: 'ok',
      x: 1,
    })
    const c = { x: 1, toString: 'ok' }

    expect(deepEqual(a, b)).toBe(true)
    expect(deepEqual(a, c)).toBe(false)
  })

  it('compares arrays and detects prototype mismatches', () => {
    expect(deepEqual([1, { a: 2 }], [1, { a: 2 }])).toBe(true)
    expect(deepEqual([1, 2], [1, 2, 3])).toBe(false)
    expect(deepEqual(new Box(1), new Box(1))).toBe(true)
    expect(deepEqual(new Box(1), { value: 1 })).toBe(false)
  })

  it('compares Date and RegExp values', () => {
    expect(deepEqual(new Date(1000), new Date(1000))).toBe(true)
    expect(deepEqual(new Date(1000), new Date(2000))).toBe(false)
    expect(deepEqual(new Date('invalid'), new Date('invalid'))).toBe(true)
    expect(deepEqual(/abc/gi, /abc/gi)).toBe(true)
    expect(deepEqual(/abc/g, /abc/i)).toBe(false)
  })

  it('compares typed arrays including sliced subarrays with byte offsets', () => {
    const backing = new Uint8Array([99, 1, 2, 3, 88])
    const slice = backing.subarray(1, 4)

    expect(deepEqual(slice, new Uint8Array([1, 2, 3]))).toBe(true)
    expect(deepEqual(slice, new Uint8Array([1, 2, 4]))).toBe(false)
    expect(deepEqual(slice, new Uint8Array([1, 2]))).toBe(false)
    expect(deepEqual(new Uint8Array([1, 2]), new Int8Array([1, 2]))).toBe(false)
  })

  it('compares Map and Set collections', () => {
    const mapA = new Map<string, unknown>([
      ['k1', { nested: true }],
      ['k2', [1, 2]],
    ])
    const mapB = new Map<string, unknown>([
      ['k1', { nested: true }],
      ['k2', [1, 2]],
    ])
    const mapC = new Map<string, unknown>([
      ['k1', { nested: false }],
      ['k2', [1, 2]],
    ])

    expect(deepEqual(mapA, mapB)).toBe(true)
    expect(deepEqual(mapA, mapC)).toBe(false)

    expect(deepEqual(new Set([1, 2]), new Set([2, 1]))).toBe(true)
    expect(deepEqual(new Set([1, 2]), new Set([1, 3]))).toBe(false)
  })
})
