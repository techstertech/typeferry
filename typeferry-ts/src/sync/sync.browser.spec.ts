import { describe, expect, it } from 'vitest'

import {
  createIndexedDbSyncStorage,
  createMutationOutbox,
  createSyncedResource,
  type MutationDefinition,
  optimisticPatch,
  SYNC_RECORD_VERSION,
} from './index'

describe('typeferry/sync in real Chromium IndexedDB', () => {
  it('persists EJSON records and durable outbox mutations across IndexedDB reopen, broadcasts cross-tab updates, and purges owner data', async () => {
    const dbName = `typeferry-sync-browser-${Date.now()}`
    const channelName = `typeferry-sync-ch-${Date.now()}`
    const storageA = createIndexedDbSyncStorage({
      dbName,
      broadcastChannelName: channelName,
      senderId: 'tab-a',
    })
    const storageB = createIndexedDbSyncStorage({
      dbName,
      broadcastChannelName: channelName,
      senderId: 'tab-b',
    })

    const receivedEvents: string[] = []
    const unsubscribeB = storageB.subscribeChanges?.(event => {
      receivedEvents.push(`${event.type}:${event.ownerKey}`)
    })

    const ts = new Date('2026-12-13T16:00:00.000Z')
    const bin = new Uint8Array([10, 20, 30])
    await storageA.writeRecord('owner-alpha', {
      version: SYNC_RECORD_VERSION,
      key: 'state',
      schemaVersion: 1,
      updatedAt: Date.now(),
      payload: { ts, bin, label: 'initial' },
    })

    await expect
      .poll(() => receivedEvents.includes('record-written:owner-alpha'))
      .toBe(true)

    const resourceA = createSyncedResource<{
      ts: Date
      bin: Uint8Array
      label: string
    }>({
      key: 'state',
      schemaVersion: 1,
      storage: storageA,
      ownerKey: 'owner-alpha',
      loader: async () => ({ ts, bin, label: 'initial' }),
    })
    expect(await resourceA.hydrate()).toBe(true)
    expect(resourceA.getSnapshot().data?.ts).toBeInstanceOf(Date)
    expect(Array.from(resourceA.getSnapshot().data?.bin ?? [])).toEqual([
      10, 20, 30,
    ])

    let online = false
    const saveDef: MutationDefinition<string, { ts: Date; bin: Uint8Array; label: string }> =
      {
        kind: 'state.rename',
        offlinePolicy: 'queue-durable',
        queueKey: () => 'state',
        buildOptimistic: label => [
          optimisticPatch(resourceA, current =>
            current ? { ...current, label } : { ts, bin, label },
          ),
        ],
        execute: async label => ({ ts, bin, label }),
      }

    const outboxA = createMutationOutbox({
      storage: storageA,
      ownerKey: 'owner-alpha',
      isOnline: () => online,
      definitions: [saveDef],
    })
    const enqueued = outboxA.enqueue(saveDef, 'updated-offline')
    await expect
      .poll(() =>
        storageA
          .readOutbox('owner-alpha')
          .then(items => items.length === 1),
      )
      .toBe(true)

    // Close tab-a instances and reopen from IndexedDB in a fresh storage instance.
    outboxA.dispose()
    resourceA.dispose()
    await expect(enqueued.completion).rejects.toThrow(/disposed/i)

    const storageReopened = createIndexedDbSyncStorage({
      dbName,
      broadcastChannelName: channelName,
      senderId: 'tab-reopened',
    })
    const resourceReopened = createSyncedResource<{
      ts: Date
      bin: Uint8Array
      label: string
    }>({
      key: 'state',
      schemaVersion: 1,
      storage: storageReopened,
      ownerKey: 'owner-alpha',
      loader: async () => ({ ts, bin, label: 'server' }),
    })
    await resourceReopened.hydrate()

    let committed = false
    const saveDefReopened: MutationDefinition<
      string,
      { ts: Date; bin: Uint8Array; label: string }
    > = {
      kind: 'state.rename',
      offlinePolicy: 'queue-durable',
      queueKey: () => 'state',
      buildOptimistic: label => [
        optimisticPatch(resourceReopened, current =>
          current ? { ...current, label } : { ts, bin, label },
        ),
      ],
      execute: async label => ({ ts, bin, label }),
      onCommit: value => {
        committed = true
        resourceReopened.setBaseData(value)
      },
    }
    const outboxReopened = createMutationOutbox({
      storage: storageReopened,
      ownerKey: 'owner-alpha',
      isOnline: () => online,
      definitions: [saveDefReopened],
    })
    await outboxReopened.hydrate()
    expect(resourceReopened.getSnapshot().data?.label).toBe('updated-offline')

    online = true
    outboxReopened.setOnline(true)
    await expect.poll(() => committed).toBe(true)
    expect(resourceReopened.getSnapshot().data?.label).toBe('updated-offline')

    await outboxReopened.purgeOwner('owner-alpha')
    expect(await storageReopened.readRecord('owner-alpha', 'state')).toBeNull()
    expect(await storageReopened.readOutbox('owner-alpha')).toEqual([])

    unsubscribeB?.()
    outboxReopened.dispose()
    resourceReopened.dispose()
    storageA.dispose?.()
    storageB.dispose?.()
    storageReopened.dispose?.()
  })
})
