import { readFile } from 'node:fs/promises'
import path from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import type { Client } from '../client'
import { ClientEvents } from '../utils'
import EventEmitter2 from '../utils/event-emitter'
import { createSqliteLiveView } from './client'
import {
  SQLITE_LIVE_EVENT,
  SQLITE_LIVE_ORDERED_WINDOW_CAPABILITY,
  SQLITE_LIVE_RESYNC_METHOD,
  SQLITE_LIVE_SUBSCRIBE_METHOD,
  SQLITE_LIVE_UNSUBSCRIBE_METHOD,
  sqliteLivePublication,
  type SqliteLiveRow,
  type SqliteLiveSnapshot,
} from './types'

interface NoteRow extends SqliteLiveRow {
  readonly id: string | number
  readonly folderId: string
  readonly body: string
}

const notesByFolder = sqliteLivePublication<{ readonly folderId: string }, NoteRow>()(
  'notes.by-folder',
)

interface MockClient extends EventEmitter2 {
  call: ReturnType<typeof vi.fn>
  clientSocket: { ready: boolean }
}

function createMockClient(): MockClient {
  const client = new EventEmitter2() as MockClient
  client.call = vi.fn()
  client.clientSocket = { ready: true }

  return client
}

function readSubscriptionId(client: MockClient): string {
  const subscribeCall = client.call.mock.calls.find(
    ([method]) => method === SQLITE_LIVE_SUBSCRIBE_METHOD,
  )
  const payload = subscribeCall?.[1] as { readonly subscriptionId?: string } | undefined

  if (!payload?.subscriptionId) {
    throw new Error('Expected subscribe call to record subscriptionId')
  }

  return payload.subscriptionId
}

function buildNote(index: number, folderId = 'inbox'): NoteRow {
  return {
    id: `note-${index}`,
    folderId,
    body: `Body ${index}`,
  }
}

async function waitForCondition(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }

  throw new Error('Timed out waiting for condition')
}

describe('SqliteLiveView', () => {
  it('contains zero node:* or server runtime imports across browser-safe files', async () => {
    const clientSourceFiles = [
      'types.ts',
      'identity.ts',
      'window.ts',
      'client.ts',
      'index.ts',
    ]

    for (const fileName of clientSourceFiles) {
      const content = await readFile(
        path.join(import.meta.dirname, fileName),
        'utf8',
      )

      expect(content).not.toMatch(/from\s+['"]node:/u)
      expect(content).not.toMatch(/from\s+['"](?:\.\.\/)+server/u)
    }
  })

  it('replays early buffered deltas onto the initial snapshot and applies atomic batches', async () => {
    const client = createMockClient()
    let resolveSnapshot: ((snapshot: SqliteLiveSnapshot<NoteRow>) => void) | undefined

    client.call.mockImplementation((method: string) => {
      if (method === SQLITE_LIVE_SUBSCRIBE_METHOD) {
        return new Promise<SqliteLiveSnapshot<NoteRow>>(resolve => {
          resolveSnapshot = resolve
        })
      }

      return Promise.resolve(true)
    })

    const view = createSqliteLiveView({
      client: client as unknown as Client,
      publication: notesByFolder,
      args: { folderId: 'inbox' },
    })

    const starting = view.start()
    const subscriptionId = readSubscriptionId(client)

    client.emit(SQLITE_LIVE_EVENT, {
      type: 'delta',
      subscriptionId,
      generation: 'gen-1',
      sequence: 1,
      operations: [
        { type: 'added', row: buildNote(2) },
        { type: 'changed', row: { ...buildNote(1), body: 'Edited 1' } },
      ],
    })

    resolveSnapshot?.({
      subscriptionId,
      generation: 'gen-1',
      sequence: 0,
      ordered: false,
      rows: [buildNote(1)],
    })

    await starting

    expect(view.getSnapshot().status).toBe('ready')
    expect(client.call).toHaveBeenCalledWith(
      SQLITE_LIVE_SUBSCRIBE_METHOD,
      expect.objectContaining({
        publication: 'notes.by-folder',
        args: { folderId: 'inbox' },
        capabilities: [SQLITE_LIVE_ORDERED_WINDOW_CAPABILITY],
      }),
      expect.objectContaining({ http: false, httpFallback: false }),
    )
    expect(view.getSnapshot().rows).toEqual([
      { id: 'note-1', folderId: 'inbox', body: 'Edited 1' },
      buildNote(2),
    ])

    client.emit(SQLITE_LIVE_EVENT, {
      type: 'delta',
      subscriptionId,
      generation: 'gen-1',
      sequence: 2,
      operations: [{ type: 'removed', id: 'note-1' }],
    })

    expect(view.getSnapshot().rows).toEqual([buildNote(2)])

    await view.stop()

    expect(view.getSnapshot().status).toBe('stopped')
    expect(client.call).toHaveBeenCalledWith(
      SQLITE_LIVE_UNSUBSCRIBE_METHOD,
      { subscriptionId },
      expect.objectContaining({ http: false, httpFallback: false, ignoreInit: true }),
    )
  })

  it('applies ordered window-splice deltas and rejects mismatched operation kinds via resync', async () => {
    const client = createMockClient()
    const initialRows = [buildNote(1), buildNote(2), buildNote(3)]
    const recoveredRows = [buildNote(10), buildNote(20)]

    client.call.mockImplementation((method: string) => {
      if (method === SQLITE_LIVE_SUBSCRIBE_METHOD) {
        return Promise.resolve({
          subscriptionId: readSubscriptionId(client),
          generation: 'gen-ordered-1',
          sequence: 0,
          ordered: true,
          rows: initialRows,
        })
      }

      if (method === SQLITE_LIVE_RESYNC_METHOD) {
        return Promise.resolve({
          subscriptionId: readSubscriptionId(client),
          generation: 'gen-ordered-2',
          sequence: 0,
          ordered: true,
          rows: recoveredRows,
        })
      }

      return Promise.resolve(true)
    })

    const view = createSqliteLiveView({
      client: client as unknown as Client,
      publication: notesByFolder,
      args: { folderId: 'inbox' },
    })

    await view.start()
    const subscriptionId = readSubscriptionId(client)

    client.emit(SQLITE_LIVE_EVENT, {
      type: 'delta',
      subscriptionId,
      generation: 'gen-ordered-1',
      sequence: 1,
      operations: [
        {
          type: 'window-splice',
          index: 1,
          deleteCount: 1,
          rows: [buildNote(99)],
        },
      ],
    })

    expect(view.getSnapshot().rows).toEqual([
      buildNote(1),
      buildNote(99),
      buildNote(3),
    ])

    // Sending an unordered operation to an ordered view must trigger authoritative resync.
    client.emit(SQLITE_LIVE_EVENT, {
      type: 'delta',
      subscriptionId,
      generation: 'gen-ordered-1',
      sequence: 2,
      operations: [{ type: 'added', row: buildNote(4) }],
    })

    await waitForCondition(
      () =>
        view.getSnapshot().status === 'ready' &&
        view.getSnapshot().rows.length === 2,
    )

    expect(view.getSnapshot().rows).toEqual(recoveredRows)
  })

  it('coalesces sequence-gap and resync-required recovery, and re-subscribes after socket reconnect', async () => {
    const client = createMockClient()
    let subscribeCount = 0

    client.call.mockImplementation((method: string) => {
      if (method === SQLITE_LIVE_SUBSCRIBE_METHOD) {
        subscribeCount += 1

        return Promise.resolve({
          subscriptionId: readSubscriptionId(client),
          generation: `gen-sub-${subscribeCount}`,
          sequence: 0,
          ordered: false,
          rows: [buildNote(subscribeCount)],
        })
      }

      if (method === SQLITE_LIVE_RESYNC_METHOD) {
        return Promise.resolve({
          subscriptionId: readSubscriptionId(client),
          generation: 'gen-resynced',
          sequence: 0,
          ordered: false,
          rows: [buildNote(50)],
        })
      }

      return Promise.resolve(true)
    })

    const view = createSqliteLiveView({
      client: client as unknown as Client,
      publication: notesByFolder,
      args: { folderId: 'inbox' },
    })

    await view.start()
    const subscriptionId = readSubscriptionId(client)

    // Sequence gap (jumping from 0 to 2) must trigger exactly one in-flight resync.
    client.emit(SQLITE_LIVE_EVENT, {
      type: 'delta',
      subscriptionId,
      generation: 'gen-sub-1',
      sequence: 2,
      operations: [{ type: 'added', row: buildNote(9) }],
    })
    client.emit(SQLITE_LIVE_EVENT, {
      type: 'resync-required',
      subscriptionId,
      staleGeneration: 'gen-sub-1',
    })

    await waitForCondition(
      () =>
        view.getSnapshot().status === 'ready' &&
        view.getSnapshot().rows[0]?.id === 'note-50',
    )

    expect(
      client.call.mock.calls.filter(
        ([method]) => method === SQLITE_LIVE_RESYNC_METHOD,
      ),
    ).toHaveLength(1)

    // Disconnect moves view back to connecting; INITIALIZED re-runs subscribe.
    client.emit(ClientEvents.WEBSOCKET_CLOSED)
    expect(view.getSnapshot().status).toBe('connecting')

    client.emit(ClientEvents.INITIALIZED)
    await waitForCondition(
      () =>
        view.getSnapshot().status === 'ready' &&
        view.getSnapshot().rows[0]?.id === 'note-2',
    )

    expect(subscribeCount).toBe(2)
    await view.stop()
  })

  it('attaches zero client listeners before start(), and restarts cleanly with a rotated subscriptionId after stop()', async () => {
    const client = createMockClient()
    const observedSubIds: string[] = []
    const observedUnsubIds: string[] = []

    client.call.mockImplementation((method: string, payload: { subscriptionId: string }) => {
      if (method === SQLITE_LIVE_SUBSCRIBE_METHOD) {
        observedSubIds.push(payload.subscriptionId)

        return Promise.resolve({
          subscriptionId: payload.subscriptionId,
          generation: `gen-${observedSubIds.length}`,
          sequence: 0,
          ordered: false,
          rows: [buildNote(observedSubIds.length)],
        })
      }

      if (method === SQLITE_LIVE_UNSUBSCRIBE_METHOD) {
        observedUnsubIds.push(payload.subscriptionId)
      }

      return Promise.resolve(true)
    })

    const view = createSqliteLiveView({
      client: client as unknown as Client,
      publication: notesByFolder,
      args: { folderId: 'inbox' },
    })

    // Before start(), INITIALIZED must not trigger an unrequested subscription.
    client.emit(ClientEvents.INITIALIZED)
    expect(client.call).not.toHaveBeenCalled()
    expect(client._events[SQLITE_LIVE_EVENT]).toBeUndefined()

    // Simulate React StrictMode: start() -> stop() -> start() on the same view instance.
    await view.start()
    expect(view.getSnapshot().status).toBe('ready')
    expect(view.getSnapshot().rows).toEqual([buildNote(1)])

    const stopping = view.stop()
    const restarting = view.start()
    await Promise.all([stopping, restarting])

    expect(observedSubIds).toHaveLength(2)
    expect(observedSubIds[0]).not.toBe(observedSubIds[1])
    expect(observedUnsubIds).toEqual([observedSubIds[0]])
    expect(view.getSnapshot().status).toBe('ready')
    expect(view.getSnapshot().rows).toEqual([buildNote(2)])

    await view.stop()
    expect(client._events[SQLITE_LIVE_EVENT]).toBeUndefined()
  })

  it('keeps prior rows intact when a multi-operation delta batch fails mid-way', async () => {
    const client = createMockClient()
    let resolveResync: ((snapshot: SqliteLiveSnapshot<NoteRow>) => void) | undefined

    client.call.mockImplementation((method: string, payload: { subscriptionId: string }) => {
      if (method === SQLITE_LIVE_SUBSCRIBE_METHOD) {
        return Promise.resolve({
          subscriptionId: payload.subscriptionId,
          generation: 'gen-atomic-1',
          sequence: 0,
          ordered: false,
          rows: [buildNote(1), buildNote(2)],
        })
      }

      if (method === SQLITE_LIVE_RESYNC_METHOD) {
        return new Promise<SqliteLiveSnapshot<NoteRow>>(resolve => {
          resolveResync = resolve
        })
      }

      return Promise.resolve(true)
    })

    const view = createSqliteLiveView({
      client: client as unknown as Client,
      publication: notesByFolder,
      args: { folderId: 'inbox' },
    })

    await view.start()
    const subscriptionId = readSubscriptionId(client)

    // Operation 0 deletes note-1, Operation 1 has an invalid empty ID and must roll back Operation 0.
    client.emit(SQLITE_LIVE_EVENT, {
      type: 'delta',
      subscriptionId,
      generation: 'gen-atomic-1',
      sequence: 1,
      operations: [
        { type: 'removed', id: 'note-1' },
        { type: 'added', row: { id: '', folderId: 'inbox', body: 'Corrupt' } },
      ],
    })

    expect(view.getSnapshot().status).toBe('resyncing')
    expect(view.getSnapshot().rows).toEqual([buildNote(1), buildNote(2)])

    resolveResync?.({
      subscriptionId,
      generation: 'gen-atomic-2',
      sequence: 0,
      ordered: false,
      rows: [buildNote(3)],
    })

    await waitForCondition(() => view.getSnapshot().status === 'ready')
    expect(view.getSnapshot().rows).toEqual([buildNote(3)])
    await view.stop()
  })

  it('clears cached live rows immediately on ClientEvents.LOGOUT', async () => {
    const client = createMockClient()
    client.call.mockResolvedValue({
      subscriptionId: 'sub-logout',
      generation: 'gen-logout',
      sequence: 0,
      ordered: false,
      rows: [buildNote(1)],
    })

    const view = createSqliteLiveView({
      client: client as unknown as Client,
      publication: notesByFolder,
      args: { folderId: 'inbox' },
    })

    await view.start()
    expect(view.getSnapshot().rows).toHaveLength(1)

    client.emit(ClientEvents.LOGOUT)
    expect(view.getSnapshot().status).toBe('connecting')
    expect(view.getSnapshot().rows).toEqual([])
    await view.stop()
  })
})
