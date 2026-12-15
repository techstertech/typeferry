import { ObjectId } from 'mongodb'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  createResilientChangeStream,
  watchMongoCollection,
} from './change-streams'
import { MongoCollection, MongoWatch } from './decorators'
import { createTypeFerryMongo, typedMongoCollection } from './index'
import type { MongoWatchPayload } from './types'
import type { MongoIntegrationHarness } from './test/mongodb-test-utility'
import { createMongoIntegrationHarness } from './test/mongodb-test-utility'

interface Board {
  _id: ObjectId
  name: string
  author: ObjectId
  analytics?: number
}

interface EmittedEvent {
  readonly channel: string
  readonly event: string
  readonly payload: MongoWatchPayload<Board>
}

function createServerRecorder(events: EmittedEvent[]) {
  return {
    addEvent: vi.fn(),
    channel: (channel: string) => ({
      emit(event: string, payload: MongoWatchPayload<Board>): void {
        events.push({ channel, event, payload })
      },
    }),
  }
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 5000,
): Promise<void> {
  const startedAt = Date.now()
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error('timed out waiting for MongoDB change stream event')
    }
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

describe('mongodb change-stream integration', () => {
  let harness: MongoIntegrationHarness

  beforeAll(async () => {
    harness = await createMongoIntegrationHarness('change-streams.integration.spec')
  })

  beforeEach(async () => {
    await harness.reset()
  })

  afterAll(async () => {
    await harness.close()
  })

  it('emits TypeFerry events from native MongoDB change streams', async () => {
    if (!(await harness.supportsChangeStreams())) {
      console.warn(
        '[TypeFerry MongoDB] Skipping change-stream integration: local MongoDB is not a replica set.',
      )
      return
    }

    const events: EmittedEvent[] = []
    const collectionName = harness.collectionName('boards')

    @MongoCollection(collectionName)
    @MongoWatch<Board>({
      event: 'boards.changed',
      eventOptions: { protected: true },
      getChannel: board => board.author.toHexString(),
      excludeFields: ['analytics'],
    })
    class BoardsCollectionDefinition {}

    const BoardsCollection = typedMongoCollection<Board>(
      BoardsCollectionDefinition,
    )
    const server = createServerRecorder(events)
    const mongo = await createTypeFerryMongo({
      db: harness.db,
      server: server as never,
      collections: [BoardsCollection],
    })

    try {
      const Boards = mongo.collection(BoardsCollection)
      const author = new ObjectId()
      const board = { _id: new ObjectId(), name: 'Roadmap', author }

      await Boards.insertOne(board)
      await waitFor(() => events.length === 1)

      expect(server.addEvent).toHaveBeenCalledWith('boards.changed', {
        protected: true,
      })
      expect(events[0]!).toMatchObject({
        channel: author.toHexString(),
        event: 'boards.changed',
        payload: {
          _id: board._id,
          deleted: false,
          doc: expect.objectContaining({ name: 'Roadmap' }),
        },
      })

      await Boards.updateOne({ _id: board._id }, { $set: { analytics: 1 } })
      await new Promise(resolve => setTimeout(resolve, 250))
      expect(events).toHaveLength(1)

      await Boards.updateOne({ _id: board._id }, { $set: { name: 'Updated' } })
      await waitFor(() => events.length === 2)
      expect(events[1]?.payload.doc).toMatchObject({ name: 'Updated' })

      // Hard delete fails closed without pre-image or broadcastUnscopedDeletes opt-in.
      await Boards.deleteOne({ _id: board._id })
      await new Promise(resolve => setTimeout(resolve, 250))
      expect(events).toHaveLength(2)
    } finally {
      await mongo.close()
    }
  })

  it('watches collections with excluded dot-notation fields, updatedAt-only suppression, and soft deletes', async () => {
    if (!(await harness.supportsChangeStreams())) {
      console.warn(
        '[TypeFerry MongoDB] Skipping change-stream integration: local MongoDB is not a replica set.',
      )
      return
    }

    const collection = harness.db.collection<{
      _id?: ObjectId
      board: string
      title: string
      analytics?: { views: number }
      updatedAt?: Date
      deletedAt?: Date
    }>(harness.collectionName('watch_items'))
    await harness.db.createCollection(collection.collectionName)

    const emitted: Array<{
      readonly target: string
      readonly payload: Record<string, unknown>
    }> = []

    const fakeServer = {
      addEvent: vi.fn(),
      emit: vi.fn((_event: string, payload: unknown) => {
        emitted.push({
          target: 'server',
          payload: payload as Record<string, unknown>,
        })
        return true
      }),
      channel: vi.fn((channel: string) => ({
        emit: (_event: string, payload: unknown) => {
          emitted.push({
            target: channel,
            payload: payload as Record<string, unknown>,
          })
        },
      })),
    }

    const watcher = watchMongoCollection<{
      _id?: ObjectId
      board: string
      title: string
      analytics?: { views: number }
      updatedAt?: Date
      deletedAt?: Date
    }>({
      collection: collection as never,
      server: fakeServer as never,
      event: 'items.changed',
      getChannel: doc => `board:${doc.board}`,
      excludeFields: ['analytics'],
    })

    await new Promise(resolve => setTimeout(resolve, 150))

    try {
      const { insertedId } = await collection.insertOne({
        board: 'b-1',
        title: 'First',
        analytics: { views: 1 },
      })

      await waitFor(() => emitted.length === 1)
      expect(emitted[0]).toMatchObject({
        target: 'board:b-1',
        payload: {
          coll: collection.collectionName,
          _id: insertedId,
          deleted: false,
          doc: {
            board: 'b-1',
            title: 'First',
          },
        },
      })
      expect(
        (emitted[0]?.payload.doc as Record<string, unknown>).analytics,
      ).toBeUndefined()

      await collection.updateOne(
        { _id: insertedId },
        { $set: { 'analytics.views': 2, updatedAt: new Date() } },
      )
      await new Promise(resolve => setTimeout(resolve, 200))
      expect(emitted).toHaveLength(1)

      await collection.updateOne(
        { _id: insertedId },
        { $set: { deletedAt: new Date() } },
      )
      await waitFor(() => emitted.length === 2)
      expect(emitted[1]).toMatchObject({
        target: 'board:b-1',
        payload: {
          _id: insertedId,
          deleted: true,
        },
      })

      // Hard delete fails closed without broadcastUnscopedDeletes: true.
      await collection.deleteOne({ _id: insertedId })
      await new Promise(resolve => setTimeout(resolve, 250))
      expect(emitted).toHaveLength(2)
    } finally {
      await watcher.close()
    }

    // Opting into broadcastUnscopedDeletes delivers unscoped hard deletes to server.
    const optInWatcher = watchMongoCollection<{
      _id?: ObjectId
      board: string
      title: string
    }>({
      collection: collection as never,
      server: fakeServer as never,
      event: 'items.changed.optin',
      getChannel: doc => `board:${doc.board}`,
      broadcastUnscopedDeletes: true,
    })
    try {
      await new Promise(resolve => setTimeout(resolve, 150))
      const optInDoc = await collection.insertOne({ board: 'b-2', title: 'Tmp' })
      await waitFor(() => emitted.length === 3)
      await collection.deleteOne({ _id: optInDoc.insertedId })
      await waitFor(() => emitted.length === 4)
      expect(emitted[3]).toMatchObject({
        target: 'server',
        payload: {
          _id: optInDoc.insertedId,
          doc: null,
          deleted: true,
        },
      })
    } finally {
      await optInWatcher.close()
    }
  })

  it('resumes createResilientChangeStream after unexpected stream closure using resumeAfter', async () => {
    if (!(await harness.supportsChangeStreams())) {
      console.warn(
        '[TypeFerry MongoDB] Skipping change-stream integration: local MongoDB is not a replica set.',
      )
      return
    }

    const collection = harness.db.collection<{ title: string }>(
      harness.collectionName('resilient_items'),
    )
    await harness.db.createCollection(collection.collectionName)

    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const received: string[] = []
    let underlyingClose: (() => Promise<void>) | undefined
    let watchCount = 0

    const wrappedCollection = {
      collectionName: collection.collectionName,
      watch: (
        pipeline?: Record<string, unknown>[],
        options?: Record<string, unknown>,
      ) => {
        watchCount += 1
        const stream = collection.watch(pipeline, options)
        if (watchCount === 1) {
          underlyingClose = () => stream.close()
        }
        return stream
      },
    }

    const cs = createResilientChangeStream({
      collection: wrappedCollection,
      retryIntervalMs: 50,
    })

    cs.on('change', data => {
      if ('fullDocument' in data && data.fullDocument?.title) {
        received.push(String(data.fullDocument.title))
      }
    })

    await new Promise(resolve => setTimeout(resolve, 150))

    try {
      await collection.insertOne({ title: 'one' })
      await waitFor(() => received.length === 1)
      expect(received).toEqual(['one'])

      await underlyingClose?.()
      await collection.insertOne({ title: 'two' })

      await waitFor(() => received.length === 2)
      expect(received).toEqual(['one', 'two'])
    } finally {
      await cs.close()
      consoleWarn.mockRestore()
    }
  })
})
