import type { ChangeStreamDocument, Collection } from 'mongodb'
import { EventEmitter } from 'node:events'
import { ObjectId } from 'mongodb'
import { describe, expect, it, vi } from 'vitest'

import {
  type ChangeStreamSource,
  createResilientChangeStream,
  filterChangeRemovedFields,
  filterChangeUpdatedFields,
  isExcludedChangeField,
  omitExcludedFields,
  shouldSkipMongoWatchChange,
  SOFT_DELETE_CHANGE_STREAM_FILTER,
  startMongoWatch,
  toMongoWatchPayload,
  type WatchableCollection,
  watchMongoCollection,
} from './change-streams'

interface Board {
  _id: ObjectId
  name: string
  author: ObjectId
  updatedAt?: Date
  analytics?: number
}

function insertChange(board: Board): ChangeStreamDocument<Board> {
  return {
    _id: { token: 'insert' },
    operationType: 'insert',
    documentKey: { _id: board._id },
    fullDocument: board,
    ns: { db: 'test', coll: 'boards' },
  } as unknown as ChangeStreamDocument<Board>
}

function updateChange(
  fields: Partial<Board>,
): ChangeStreamDocument<Board> {
  const board = {
    _id: new ObjectId(),
    name: 'Roadmap',
    author: new ObjectId(),
    ...fields,
  }

  return {
    _id: { token: 'update' },
    operationType: 'update',
    documentKey: { _id: board._id },
    fullDocument: board,
    updateDescription: { updatedFields: fields },
    ns: { db: 'test', coll: 'boards' },
  } as unknown as ChangeStreamDocument<Board>
}

describe('mongodb change stream bridge', () => {
  it('builds public watch payloads from native change documents', () => {
    const board = {
      _id: new ObjectId(),
      name: 'Roadmap',
      author: new ObjectId(),
    }

    expect(toMongoWatchPayload(insertChange(board))).toEqual({
      eventId: JSON.stringify({ token: 'insert' }),
      _id: board._id,
      doc: board,
      deleted: false,
    })

    expect(
      toMongoWatchPayload({
        _id: { token: 'delete' },
        operationType: 'delete',
        documentKey: { _id: board._id },
        ns: { db: 'test', coll: 'boards' },
      } as unknown as ChangeStreamDocument<Board>),
    ).toEqual({
      eventId: JSON.stringify({ token: 'delete' }),
      _id: board._id,
      doc: null,
      deleted: true,
    })
  })

  it('skips timestamp-only and excluded-field-only updates', () => {
    expect(
      shouldSkipMongoWatchChange(updateChange({ updatedAt: new Date() }), {
        event: 'boards.changed',
      }),
    ).toBe(true)

    expect(
      shouldSkipMongoWatchChange(updateChange({ analytics: 1 }), {
        event: 'boards.changed',
        excludeFields: ['analytics'],
      }),
    ).toBe(true)

    expect(
      shouldSkipMongoWatchChange(updateChange({ name: 'Updated' }), {
        event: 'boards.changed',
        excludeFields: ['analytics'],
      }),
    ).toBe(false)
  })

  it('uses delete pre-images to resolve channels while keeping delete payloads lean', async () => {
    const author = new ObjectId()
    const board = { _id: new ObjectId(), name: 'Roadmap', author }
    const events: Array<{ readonly channel: string; readonly payload: unknown }> =
      []
    const close = vi.fn().mockResolvedValue(undefined)
    const stream = {
      close,
      async *[Symbol.asyncIterator]() {
        yield {
          _id: { token: 'delete' },
          operationType: 'delete',
          documentKey: { _id: board._id },
          fullDocumentBeforeChange: board,
          ns: { db: 'test', coll: 'boards' },
        } as unknown as ChangeStreamDocument<Board>
      },
    }
    const collection = {
      watch: vi.fn().mockReturnValue(stream),
    } as unknown as Collection<Board>
    const server = {
      addEvent: vi.fn(),
      channel: (channel: string) => ({
        emit(_event: string, payload: unknown): void {
          events.push({ channel, payload })
        },
      }),
    }

    const handle = startMongoWatch({
      collection,
      definition: {
        Class: class BoardsCollectionDefinition {},
        name: 'boards',
        indexes: [],
        watches: [],
      },
      watch: {
        event: 'boards.changed',
        getChannel: doc => doc.author.toHexString(),
        fullDocumentBeforeChange: 'whenAvailable',
      },
      server: server as never,
      reconnectDelayMs: 1,
    })

    await new Promise(resolve => setTimeout(resolve, 0))
    await handle.close()

    expect(events).toEqual([
      {
        channel: author.toHexString(),
        payload: expect.objectContaining({
          _id: board._id,
          doc: null,
          deleted: true,
        }),
      },
    ])
  })

  it('registers events and closes the active stream', async () => {
    const close = vi.fn().mockResolvedValue(undefined)
    const stream = {
      close,
      async *[Symbol.asyncIterator]() {
        await new Promise(resolve => setTimeout(resolve, 10))
      },
    }
    const collection = {
      watch: vi.fn().mockReturnValue(stream),
    } as unknown as Collection<Board>
    const server = {
      addEvent: vi.fn(),
      channel: vi.fn(),
    }

    const handle = startMongoWatch({
      collection,
      definition: {
        Class: class BoardsCollectionDefinition {},
        name: 'boards',
        indexes: [],
        watches: [],
      },
      watch: { event: 'boards.changed', eventOptions: { protected: true } },
      server: server as never,
      reconnectDelayMs: 1,
    })

    await new Promise(resolve => setTimeout(resolve, 0))
    await handle.close()

    expect(server.addEvent).toHaveBeenCalledWith('boards.changed', {
      protected: true,
    })
    expect(collection.watch).toHaveBeenCalled()
    expect(close).toHaveBeenCalled()
  })
})

type TestChange = {
  _id: unknown
  operationType: 'insert' | 'update' | 'replace' | 'delete'
  documentKey?: { _id: ObjectId }
  fullDocument?: Record<string, unknown>
  updateDescription?: {
    updatedFields?: Record<string, unknown>
    removedFields?: string[]
  }
}

function createFakeStream() {
  const listeners = new Map<string, Array<(arg?: any) => void>>()
  const close = vi.fn().mockResolvedValue(undefined)
  const removeAllListeners = vi.fn(() => {
    listeners.clear()
  })

  const stream: ChangeStreamSource<TestChange> = {
    on(event: 'change' | 'error' | 'close', handler: (arg?: any) => void) {
      const existing = listeners.get(event) ?? []
      existing.push(handler)
      listeners.set(event, existing)
      return stream
    },
    removeAllListeners,
    close,
  }

  return {
    stream,
    close,
    emit(event: 'change' | 'error' | 'close', arg?: unknown) {
      for (const handler of [...(listeners.get(event) ?? [])]) {
        handler(arg)
      }
    },
  }
}

describe('resilient change stream and watchMongoCollection', () => {
  it('filters dot-notation updatedFields, removedFields, and nested document omissions', () => {
    expect(isExcludedChangeField('analytics', ['analytics'])).toBe(true)
    expect(isExcludedChangeField('analytics.views', ['analytics'])).toBe(true)
    expect(isExcludedChangeField('analyticsCount', ['analytics'])).toBe(false)

    expect(
      filterChangeUpdatedFields(
        { name: 'Ada', 'analytics.views': 5, analytics: { views: 5 } },
        ['analytics'],
      ),
    ).toEqual({ name: 'Ada' })

    expect(
      filterChangeRemovedFields(['legacy', 'analytics.views'], ['analytics']),
    ).toEqual(['legacy'])

    const doc = {
      _id: 'doc-1',
      name: 'Ada',
      analytics: { views: 10 },
      nested: { secret: 'hide', visible: 'keep' },
    }
    expect(
      omitExcludedFields(doc, ['analytics', 'nested.secret']),
    ).toEqual({
      _id: 'doc-1',
      name: 'Ada',
      nested: { visible: 'keep' },
    })
    expect(doc.analytics).toEqual({ views: 10 })
    expect(doc.nested.secret).toBe('hide')
  })

  it('reconnects single-flight with resumeAfter on error or unexpected close and cancels timer on close()', async () => {
    vi.useFakeTimers()
    try {
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
      const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const s1 = createFakeStream()
      const s2 = createFakeStream()
      const s3 = createFakeStream()
      const watchMock = vi
        .fn()
        .mockReturnValueOnce(s1.stream)
        .mockReturnValueOnce(s2.stream)
        .mockReturnValueOnce(s3.stream)
      const collection: WatchableCollection<TestChange> = {
        modelName: 'Boards',
        watch: watchMock,
      }
      const onError = vi.fn()

      const cs = createResilientChangeStream({
        collection,
        retryIntervalMs: 5_000,
        onError,
      })

      const changes: TestChange[] = []
      cs.on('change', change => changes.push(change))

      s1.emit('change', { _id: 'tok-1', operationType: 'insert' })
      expect(changes).toHaveLength(1)

      s1.emit('error', new Error('network reset'))
      s1.emit('close')
      expect(onError).toHaveBeenCalledWith(expect.any(Error), 'Boards')

      await vi.advanceTimersByTimeAsync(5_000)
      expect(watchMock).toHaveBeenCalledTimes(2)
      expect(watchMock).toHaveBeenLastCalledWith([], {
        fullDocument: 'updateLookup',
        resumeAfter: 'tok-1',
      })

      s2.emit('close')
      await cs.close()
      await vi.advanceTimersByTimeAsync(10_000)
      expect(watchMock).toHaveBeenCalledTimes(2)
      expect(s2.close).toHaveBeenCalledOnce()

      consoleError.mockRestore()
      consoleWarn.mockRestore()
    } finally {
      vi.useRealTimers()
    }
  })

  it('emits channel-scoped updates, suppresses updatedAt/excluded updates, and retains filtered soft-delete docs', async () => {
    const fakeStream = createFakeStream()
    const watchMock = vi.fn().mockReturnValue(fakeStream.stream)
    const emittedServer: Array<{ event: string; payload: unknown }> = []
    const emittedChannels: Array<{
      channel: string
      event: string
      payload: unknown
    }> = []

    const fakeServer = {
      addEvent: vi.fn(),
      emit: vi.fn((event: string, payload: unknown) => {
        emittedServer.push({ event, payload })
        return true
      }),
      channel: vi.fn((channel: string) => ({
        emit: (event: string, payload: unknown) => {
          emittedChannels.push({ channel, event, payload })
        },
      })),
    }

    const id = new ObjectId()
    const boardId = new ObjectId()
    const cs = watchMongoCollection<{
      _id: ObjectId
      board: ObjectId
      title: string
      analytics?: { views: number }
      deletedAt?: Date
    }>({
      collection: {
        modelName: 'BoardNode',
        watch: watchMock,
      },
      server: fakeServer as never,
      event: 'board:node.changed',
      eventOptions: { cluster: true },
      getChannel: doc => [doc.board, `extra:${doc.title}`],
      excludeFields: ['analytics'],
    })

    expect(fakeServer.addEvent).toHaveBeenCalledWith('board:node.changed', {
      cluster: true,
    })
    expect(watchMock).toHaveBeenCalledWith(
      [SOFT_DELETE_CHANGE_STREAM_FILTER],
      { fullDocument: 'updateLookup' },
    )

    // Excluded-only + updatedAt-only updates are suppressed.
    fakeStream.emit('change', {
      _id: { _data: 't-skip-1' },
      operationType: 'update',
      documentKey: { _id: id },
      fullDocument: { _id: id, board: boardId, title: 'N1' },
      updateDescription: {
        updatedFields: { 'analytics.views': 9, updatedAt: new Date() },
        removedFields: [],
      },
    })
    expect(emittedChannels).toHaveLength(0)

    // Soft-delete transition preserves filtered document with deleted: true.
    const deletedAt = new Date('2026-12-13T00:00:00.000Z')
    fakeStream.emit('change', {
      _id: { _data: 't-soft-del' },
      operationType: 'update',
      documentKey: { _id: id },
      fullDocument: {
        _id: id,
        board: boardId,
        title: 'N1',
        analytics: { views: 9 },
        deletedAt,
      },
      updateDescription: {
        updatedFields: { deletedAt, 'analytics.views': 10 },
        removedFields: [],
      },
    })

    expect(emittedChannels).toHaveLength(2)
    expect(emittedChannels[0]).toEqual({
      channel: boardId.toHexString(),
      event: 'board:node.changed',
      payload: {
        coll: 'BoardNode',
        eventId: 't-soft-del',
        _id: id,
        deleted: true,
        updatedFields: { deletedAt },
        removedFields: [],
        doc: { _id: id, board: boardId, title: 'N1', deletedAt },
      },
    })

    // Hard delete fails closed (does not leak globally) when getChannel is set.
    fakeStream.emit('change', {
      _id: { _data: 't-hard-del' },
      operationType: 'delete',
      documentKey: { _id: id },
    })
    expect(emittedServer).toEqual([])

    await cs.close()

    // Explicit opt-in restores legacy unscoped hard-delete broadcast.
    const optInServer: Array<{ event: string; payload: unknown }> = []
    const optInStream = Object.assign(new EventEmitter(), {
      close: async () => undefined,
    })
    const optInCs = watchMongoCollection<any>({
      collection: {
        modelName: 'BoardNodeOptIn',
        watch: () => optInStream as any,
      },
      server: {
        addEvent: () => undefined as any,
        emit: (event, payload) => {
          optInServer.push({ event, payload })
          return true
        },
        channel: () => ({ emit: () => undefined }) as any,
      },
      event: 'board:node.changed',
      getChannel: doc => doc.board,
      broadcastUnscopedDeletes: true,
    })
    optInStream.emit('change', {
      _id: { _data: 't-hard-del-opt-in' },
      operationType: 'delete',
      documentKey: { _id: id },
    })
    expect(optInServer).toEqual([
      {
        event: 'board:node.changed',
        payload: {
          coll: 'BoardNodeOptIn',
          eventId: 't-hard-del-opt-in',
          _id: id,
          doc: null,
          deleted: true,
        },
      },
    ])
    await optInCs.close()
  })
})
