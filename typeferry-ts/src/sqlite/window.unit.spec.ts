import { describe, expect, it } from 'vitest'

import { canonicalSqliteLiveId, isValidSqliteLiveId } from './identity'
import type { SqliteLiveId, SqliteLiveRow } from './types'
import {
  applySqliteLiveWindowSplice,
  createSqliteLiveWindowSplice,
} from './window'

interface TaskRow extends SqliteLiveRow {
  readonly id: SqliteLiveId
  readonly rank: number
  readonly title: string
}

function makeTask(index: number, prefix = 'task'): TaskRow {
  return {
    id: `${prefix}-${index}`,
    rank: index * 10,
    title: `Task ${index}`,
  }
}

describe('SQLite live identity and ordered window splices', () => {
  it('accepts non-empty strings and safe integers while rejecting invalid IDs', () => {
    expect(isValidSqliteLiveId('row-1')).toBe(true)
    expect(isValidSqliteLiveId(0)).toBe(true)
    expect(isValidSqliteLiveId(-42)).toBe(true)

    expect(isValidSqliteLiveId('')).toBe(false)
    expect(isValidSqliteLiveId(1.5)).toBe(false)
    expect(isValidSqliteLiveId(Number.NaN)).toBe(false)
    expect(isValidSqliteLiveId(Number.POSITIVE_INFINITY)).toBe(false)
    expect(isValidSqliteLiveId(10n)).toBe(false)
    expect(isValidSqliteLiveId(null)).toBe(false)
    expect(isValidSqliteLiveId({ id: '1' })).toBe(false)
  })

  it('keeps numeric and string representations of the same digits distinct', () => {
    const numericKey = canonicalSqliteLiveId(42)
    const stringKey = canonicalSqliteLiveId('42')

    expect(numericKey).not.toBe(stringKey)

    const applied = applySqliteLiveWindowSplice<TaskRow>([], {
      type: 'window-splice',
      index: 0,
      deleteCount: 0,
      rows: [
        { id: 42, rank: 1, title: 'Numeric ID' },
        { id: '42', rank: 2, title: 'String ID' },
      ],
    })

    expect(applied).toHaveLength(2)
  })

  it('computes minimal prefix/suffix splices across procedurally generated windows', () => {
    const previous = Array.from({ length: 8 }, (_, index) => makeTask(index + 1))
    const current = [
      ...previous.slice(0, 2),
      makeTask(99, 'inserted'),
      { ...previous[3]!, title: 'Updated Task 4' },
      ...previous.slice(5),
    ]

    const splice = createSqliteLiveWindowSplice(previous, current)

    expect(splice).toEqual({
      type: 'window-splice',
      index: 2,
      deleteCount: 3,
      rows: current.slice(2, 4),
    })
    expect(splice && applySqliteLiveWindowSplice(previous, splice)).toEqual(
      current,
    )
    expect(createSqliteLiveWindowSplice(current, current)).toBeNull()
  })

  it('rejects out-of-bounds indices, invalid IDs, and duplicate row identities', () => {
    const previous = [makeTask(1), makeTask(2)]

    expect(
      applySqliteLiveWindowSplice(previous, {
        type: 'window-splice',
        index: 3,
        deleteCount: 0,
        rows: [],
      }),
    ).toBeNull()

    expect(
      applySqliteLiveWindowSplice(previous, {
        type: 'window-splice',
        index: -1,
        deleteCount: 1,
        rows: [],
      }),
    ).toBeNull()

    expect(
      applySqliteLiveWindowSplice(previous, {
        type: 'window-splice',
        index: 1,
        deleteCount: 0,
        rows: [{ id: 'task-1', rank: 99, title: 'Duplicate' }],
      }),
    ).toBeNull()

    expect(
      applySqliteLiveWindowSplice(previous, {
        type: 'window-splice',
        index: 1,
        deleteCount: 0,
        rows: [{ id: '' as SqliteLiveId, rank: 99, title: 'Empty ID' }],
      }),
    ).toBeNull()

    expect(
      applySqliteLiveWindowSplice(previous, {
        type: 'window-splice',
        index: 1,
        deleteCount: 0,
        rows: [null as unknown as TaskRow],
      }),
    ).toBeNull()

    expect(
      applySqliteLiveWindowSplice(previous, {
        type: 'window-splice',
        index: 1,
        deleteCount: 0,
        rows: ['not-an-object' as unknown as TaskRow],
      }),
    ).toBeNull()
  })
})
