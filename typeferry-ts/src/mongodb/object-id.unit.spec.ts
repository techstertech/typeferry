import { describe, expect, it } from 'vitest'

import { isObjectIdEqual, isObjectIdInArray, ObjectId } from './object-id'

describe('mongodb ObjectId comparison helpers', () => {
  it('compares ObjectIds, hex strings, and custom hex wrappers safely', () => {
    const id = new ObjectId()
    const hex = id.toHexString()

    expect(isObjectIdEqual(id, new ObjectId(hex))).toBe(true)
    expect(isObjectIdEqual(id, hex)).toBe(true)
    expect(isObjectIdEqual(hex.toUpperCase(), id)).toBe(true)
    expect(
      isObjectIdEqual({ toHexString: () => hex }, id),
    ).toBe(true)
    expect(isObjectIdEqual(id, new ObjectId())).toBe(false)
    expect(isObjectIdEqual(id, null)).toBe(false)
    expect(isObjectIdEqual(undefined, hex)).toBe(false)
    expect(
      isObjectIdEqual(
        {} as unknown as string,
        {} as unknown as string,
      ),
    ).toBe(false)
  })

  it('checks membership across mixed ObjectId and string arrays', () => {
    const first = new ObjectId()
    const second = new ObjectId()
    const third = new ObjectId()

    expect(isObjectIdInArray(second.toHexString(), [first, second])).toBe(true)
    expect(isObjectIdInArray(third, [first, second.toHexString()])).toBe(false)
    expect(isObjectIdInArray(first, [])).toBe(false)
    expect(isObjectIdInArray(first, undefined)).toBe(false)
  })
})
