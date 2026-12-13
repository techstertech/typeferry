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
})
