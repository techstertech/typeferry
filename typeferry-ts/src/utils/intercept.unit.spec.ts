import { describe, expect, it } from 'vitest'

import { intercept } from './intercept'

describe('intercept', () => {
  it('merges __proto__ keys as own properties without mutating Object.prototype', async () => {
    const wrapped = intercept(async () =>
      JSON.parse('{"__proto__":{"polluted":true},"ok":1}'),
    )

    const merged = (await wrapped.call(
      null,
      JSON.parse('{"__proto__":{"fromParams":true},"a":2}'),
    )) as Record<string, unknown>

    expect(Object.getPrototypeOf(merged)).toBe(Object.prototype)
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined()
    expect(Object.hasOwn(merged, '__proto__')).toBe(true)
    expect(merged['ok']).toBe(1)
    expect(merged['a']).toBe(2)
  })

  it('handles undefined and null params without throwing', async () => {
    const wrapped = intercept(async () => ({ executionId: 'exec-1' }))

    const withUndefined = await (wrapped as (params?: unknown) => Promise<unknown>)(
      undefined,
    )
    const withNull = await (wrapped as (params?: unknown) => Promise<unknown>)(null)

    expect(withUndefined).toEqual({ executionId: 'exec-1' })
    expect(withNull).toEqual({ executionId: 'exec-1' })
  })
})
