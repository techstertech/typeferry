import { ObjectId } from 'mongodb'
import { describe, expect, it, vi } from 'vitest'

import { buildSyncFilter, synchronizeDocuments, tryToObjectId } from './sync'

describe('mongodb synchronizeDocuments helpers', () => {
  it('converts 24-hex strings to ObjectId and leaves non-hex IDs intact', () => {
    const hex = new ObjectId().toHexString()
    expect(tryToObjectId(hex)).toBeInstanceOf(ObjectId)
    expect((tryToObjectId(hex) as ObjectId).toHexString()).toBe(hex)
    expect(tryToObjectId('custom-slug-1')).toBe('custom-slug-1')
    expect(tryToObjectId('12charslong!')).toBe('12charslong!')
  })

  it('builds incremental $or filters with epoch fallback and optional new IDs', () => {
    const id = new ObjectId().toHexString()
    const baseFilter = { board: 'board-1' }

    expect(buildSyncFilter(baseFilter, undefined, [])).toEqual({
      $and: [
        { board: 'board-1' },
        { $or: [{ updatedAt: { $gt: new Date(0) } }] },
      ],
    })

    const since = new Date('2026-12-13T01:00:00.000Z')
    expect(buildSyncFilter(baseFilter, since, [id])).toEqual({
      $and: [
        { board: 'board-1' },
        {
          $or: [
            { updatedAt: { $gt: since } },
            { _id: { $in: [new ObjectId(id)] } },
          ],
        },
      ],
    })
  })

  it('preserves baseFilter _id and updatedAt predicates instead of overwriting them', () => {
    const allowedId = new ObjectId().toHexString()
    const attackerId = new ObjectId().toHexString()
    const since = new Date('2026-12-13T01:00:00.000Z')
    const baseFilter = { _id: allowedId, updatedAt: { $ne: null } }

    const filter = buildSyncFilter(baseFilter, since, [attackerId])
    expect(filter).toEqual({
      $and: [
        baseFilter,
        {
          $or: [
            { updatedAt: { $gt: since } },
            { _id: { $in: [new ObjectId(attackerId)] } },
          ],
        },
      ],
    })
  })

  it('skips getExistingIds on initial cold load and diffs IDs on incremental sync', async () => {
    const getExistingIds = vi.fn(async () => ['id-1', 'id-3'])
    const findDocuments = vi.fn(async () => [{ _id: 'id-1' }])

    const cold = await synchronizeDocuments(
      { baseFilter: { owner: 'u1' } },
      getExistingIds,
      findDocuments,
    )
    expect(getExistingIds).not.toHaveBeenCalled()
    expect(findDocuments).toHaveBeenCalledWith({ owner: 'u1' })
    expect(cold).toEqual({
      data: [{ _id: 'id-1' }],
      documentIdsToRemove: [],
    })

    const since = new Date('2026-12-13T02:00:00.000Z')
    const deltaFind = vi.fn(async () => [{ _id: 'id-3' }])
    const incremental = await synchronizeDocuments(
      {
        clientDocumentIds: ['id-1', 'id-2'],
        lastUpdatedAt: since,
        baseFilter: { owner: 'u1' },
      },
      getExistingIds,
      deltaFind,
    )
    expect(getExistingIds).toHaveBeenCalledOnce()
    expect(deltaFind).toHaveBeenCalledWith({
      $and: [
        { owner: 'u1' },
        {
          $or: [
            { updatedAt: { $gt: since } },
            { _id: { $in: ['id-3'] } },
          ],
        },
      ],
    })
    expect(incremental).toEqual({
      data: [{ _id: 'id-3' }],
      documentIdsToRemove: ['id-2'],
    })
  })
})
