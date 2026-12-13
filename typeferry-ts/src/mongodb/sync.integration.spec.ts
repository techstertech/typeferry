import { ObjectId } from 'mongodb'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { synchronizeDocuments } from './sync'
import type { MongoIntegrationHarness } from './test/mongodb-test-utility'
import { createMongoIntegrationHarness } from './test/mongodb-test-utility'

interface SyncRecord {
  readonly _id: ObjectId
  readonly board: string
  readonly title: string
  readonly updatedAt: Date
}

describe('mongodb synchronizeDocuments integration', () => {
  let harness: MongoIntegrationHarness

  beforeAll(async () => {
    harness = await createMongoIntegrationHarness('sync.integration.spec')
  })

  beforeEach(async () => {
    await harness.reset()
  })

  afterAll(async () => {
    await harness.close()
  })

  it('converges cold load and incremental delta sync to identical authoritative state', async () => {
    const collection = harness.db.collection<SyncRecord>(
      harness.collectionName('notes'),
    )
    const t0 = new Date('2026-12-13T00:00:00.000Z')
    const t1 = new Date('2026-12-13T01:00:00.000Z')
    const t2 = new Date('2026-12-13T02:00:00.000Z')

    const id1 = new ObjectId()
    const id2 = new ObjectId()
    const id3 = new ObjectId()

    await collection.insertMany([
      { _id: id1, board: 'b1', title: 'One', updatedAt: t0 },
      { _id: id2, board: 'b1', title: 'Two', updatedAt: t1 },
    ])

    const coldInitial = await synchronizeDocuments(
      { baseFilter: { board: 'b1' } },
      async () => [],
      filter => collection.find(filter).toArray(),
    )
    expect(coldInitial.documentIdsToRemove).toEqual([])
    expect(coldInitial.data.map(doc => doc.title).sort()).toEqual(['One', 'Two'])

    // Update id1, delete id2, and insert id3 at t2.
    await collection.updateOne(
      { _id: id1 },
      { $set: { title: 'One Updated', updatedAt: t2 } },
    )
    await collection.deleteOne({ _id: id2 })
    await collection.insertOne({
      _id: id3,
      board: 'b1',
      title: 'Three',
      updatedAt: t2,
    })

    const delta = await synchronizeDocuments(
      {
        baseFilter: { board: 'b1' },
        clientDocumentIds: coldInitial.data.map(doc => doc._id.toHexString()),
        lastUpdatedAt: t1,
      },
      async () => {
        const docs = await collection
          .find({ board: 'b1' }, { projection: { _id: 1 } })
          .toArray()
        return docs.map(doc => doc._id.toHexString())
      },
      filter => collection.find(filter).toArray(),
    )

    expect(delta.documentIdsToRemove).toEqual([id2.toHexString()])

    const mergedById = new Map<string, SyncRecord>()
    for (const doc of coldInitial.data) {
      mergedById.set(doc._id.toHexString(), doc)
    }
    for (const removedId of delta.documentIdsToRemove) {
      mergedById.delete(removedId)
    }
    for (const updatedDoc of delta.data) {
      mergedById.set(updatedDoc._id.toHexString(), updatedDoc)
    }

    const authoritativeCold = await synchronizeDocuments(
      { baseFilter: { board: 'b1' } },
      async () => [],
      filter => collection.find(filter).toArray(),
    )

    const normalize = (docs: readonly SyncRecord[]) =>
      [...docs]
        .map(doc => ({
          id: doc._id.toHexString(),
          board: doc.board,
          title: doc.title,
          updatedAt: doc.updatedAt.toISOString(),
        }))
        .sort((left, right) => left.id.localeCompare(right.id))

    expect(normalize(Array.from(mergedById.values()))).toEqual(
      normalize(authoritativeCold.data),
    )
  })
})
