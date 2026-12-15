import { describe, expect, it } from 'vitest'

import { createUpdateQuery } from './update-query'

describe('createUpdateQuery', () => {
  it('unsets null, undefined, and empty-string fields', () => {
    expect(
      createUpdateQuery({
        empty: '',
        missing: undefined,
        nullable: null,
      }),
    ).toEqual({
      $set: {},
      $unset: {
        empty: '',
        missing: '',
        nullable: '',
      },
    })
  })

  it('preserves falsy values, objects, arrays, and Dates in $set', () => {
    const updatedAt = new Date('2026-12-13T07:00:00.000Z')

    expect(
      createUpdateQuery({
        active: false,
        count: 0,
        tags: ['a'],
        metadata: { source: 'test' },
        updatedAt,
      }),
    ).toEqual({
      $set: {
        active: false,
        count: 0,
        tags: ['a'],
        metadata: { source: 'test' },
        updatedAt,
      },
      $unset: {},
    })
  })

  it('rejects $-prefixed operators and prototype-polluting field keys', () => {
    expect(() => createUpdateQuery({ $where: '1' })).toThrow(TypeError)
    expect(() => createUpdateQuery(JSON.parse('{"__proto__":{"x":1}}'))).toThrow(
      TypeError,
    )
    expect(() => createUpdateQuery({ constructor: 'bad' })).toThrow(TypeError)
  })
})
