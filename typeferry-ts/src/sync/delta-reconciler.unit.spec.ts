// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'

import {
  createMemorySyncStorage,
  createOrderedDeltaReconciler,
  createSyncedResource,
} from './index'

interface StreamSnapshot {
  readonly id: string
  readonly epoch: string
  readonly revision: number
  readonly content: string
  readonly status: 'streaming' | 'complete'
}

type StreamEvent =
  | {
      readonly type: 'delta'
      readonly id: string
      readonly epoch: string
      readonly revision: number
      readonly chunk: string
      readonly final?: boolean | undefined
    }
  | {
      readonly type: 'changed'
      readonly id: string
      readonly epoch: string
      readonly revision: number
    }

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((accept, fail) => {
    resolve = accept
    reject = fail
  })
  return { promise, resolve, reject }
}

describe('createOrderedDeltaReconciler', () => {
  it('suppresses unloaded, mismatched, stale, and invalid revisions while applying contiguous deltas and rebasing overlays', async () => {
    const storage = createMemorySyncStorage({ broadcastChannelName: null })
    const writeSpy = vi.spyOn(storage, 'writeRecord')
    const loader = vi.fn(
      async (): Promise<StreamSnapshot> => ({
        id: 'stream-1',
        epoch: 'e1',
        revision: 1,
        content: 'loaded',
        status: 'streaming',
      }),
    )

    const resource = createSyncedResource<StreamSnapshot>({
      key: 'stream:1',
      schemaVersion: 1,
      storage,
      ownerKey: 'owner-1',
      loader,
    })

    const onGap = vi.fn()
    const onError = vi.fn()
    const reconciler = createOrderedDeltaReconciler<StreamSnapshot, StreamEvent>({
      resource,
      getSnapshotRevision: snap => snap.revision,
      getSnapshotEpoch: snap => snap.epoch,
      getEventRevision: event => event.revision,
      getEventEpoch: event => event.epoch,
      matchesSnapshot: (snap, event) => snap.id === event.id,
      applyDelta: (snap, event) => {
        if (event.type !== 'delta') return null
        return {
          ...snap,
          revision: event.revision,
          content: snap.content + event.chunk,
          status: event.final ? 'complete' : 'streaming',
        }
      },
      shouldPersist: next => next.status === 'complete',
      onGap,
      onError,
    })

    // Before initial baseline exists, events ignore safely without invalidating.
    expect(
      reconciler.reconcile({
        type: 'delta',
        id: 'stream-1',
        epoch: 'e1',
        revision: 1,
        chunk: 'a',
      }),
    ).toEqual({ action: 'ignored-unloaded' })
    expect(loader).not.toHaveBeenCalled()

    // Seed revision 1 via explicit commit + attach a pending optimistic overlay.
    resource.setBaseData(
      {
        id: 'stream-1',
        epoch: 'e1',
        revision: 1,
        content: 'hello',
        status: 'streaming',
      },
      { activate: true, persist: false },
    )
    resource.applyOptimistic('draft-tag', current =>
      current ? { ...current, content: `${current.content} [pending]` } : null,
    )

    // Wrong resource ID returns ignored-mismatch.
    expect(
      reconciler.reconcile({
        type: 'delta',
        id: 'stream-other',
        epoch: 'e1',
        revision: 2,
        chunk: ' world',
      }),
    ).toEqual({ action: 'ignored-mismatch' })

    // Duplicate/stale revision is a quiet no-op with zero notifications or writes.
    const listener = vi.fn()
    resource.subscribe(listener)
    expect(
      reconciler.reconcile({
        type: 'delta',
        id: 'stream-1',
        epoch: 'e1',
        revision: 1,
        chunk: 'dup',
      }),
    ).toEqual({ action: 'ignored-stale', revision: 1 })
    expect(listener).not.toHaveBeenCalled()

    // Contiguous intermediate delta updates baseData, rebases overlay, and skips storage write.
    expect(
      reconciler.reconcile({
        type: 'delta',
        id: 'stream-1',
        epoch: 'e1',
        revision: 2,
        chunk: ' world',
      }),
    ).toEqual({ action: 'applied', revision: 2, persisted: false })
    expect(resource.getSnapshot().baseData?.content).toBe('hello world')
    expect(resource.getSnapshot().data?.content).toBe('hello world [pending]')
    expect(writeSpy).not.toHaveBeenCalled()

    // Terminal delta with shouldPersist === true commits and writes to storage.
    expect(
      reconciler.reconcile({
        type: 'delta',
        id: 'stream-1',
        epoch: 'e1',
        revision: 3,
        chunk: '!',
        final: true,
      }),
    ).toEqual({ action: 'applied', revision: 3, persisted: true })
    expect(resource.getSnapshot().baseData?.status).toBe('complete')
    expect(resource.getSnapshot().data?.content).toBe('hello world! [pending]')
    expect(writeSpy).toHaveBeenCalledTimes(1)

    resource.dispose()
    storage.dispose?.()
  })

  it('triggers invalidation on gaps, epoch changes, non-incremental events, invalid revisions, and fenced slow reads', async () => {
    const slowRefresh = deferred<StreamSnapshot>()
    const recoveredRefresh = deferred<StreamSnapshot>()
    const loader = vi
      .fn<() => Promise<StreamSnapshot>>()
      .mockImplementationOnce(() => slowRefresh.promise)
      .mockImplementation(() => recoveredRefresh.promise)

    const resource = createSyncedResource<StreamSnapshot>({
      key: 'stream:2',
      schemaVersion: 1,
      loader,
    })

    const gaps: Array<{ expected: number; received: number }> = []
    const errors: unknown[] = []
    const reconciler = createOrderedDeltaReconciler<StreamSnapshot, StreamEvent>({
      resource,
      getSnapshotRevision: snap => snap.revision,
      getSnapshotEpoch: snap => snap.epoch,
      getEventRevision: event => event.revision,
      getEventEpoch: event => event.epoch,
      applyDelta: (snap, event) => {
        if (event.type === 'delta' && event.chunk === 'THROW') {
          throw new Error('bad delta chunk')
        }
        if (event.type !== 'delta') return null
        return {
          ...snap,
          revision: event.revision,
          content: snap.content + event.chunk,
        }
      },
      onGap: (expected, received) => gaps.push({ expected, received }),
      onError: err => errors.push(err),
    })

    resource.setBaseData(
      {
        id: 'stream-2',
        epoch: 'e1',
        revision: 1,
        content: 'v1',
        status: 'streaming',
      },
      { activate: true },
    )

    // Slow in-flight refresh starts at revision 1, then a contiguous delta (rev 2) lands first.
    const slowPromise = resource.refresh()
    expect(
      reconciler.reconcile({
        type: 'delta',
        id: 'stream-2',
        epoch: 'e1',
        revision: 2,
        chunk: '+v2',
      }),
    ).toEqual({ action: 'applied', revision: 2, persisted: false })

    // Resolving the older in-flight read must NOT overwrite revision 2.
    slowRefresh.resolve({
      id: 'stream-2',
      epoch: 'e1',
      revision: 1,
      content: 'stale-v1',
      status: 'streaming',
    })
    await slowPromise
    expect(resource.getSnapshot().baseData?.revision).toBe(2)
    expect(resource.getSnapshot().baseData?.content).toBe('v1+v2')

    // Gap (> currentRevision + 1) triggers onGap + coalesced invalidate().
    expect(
      reconciler.reconcile({
        type: 'delta',
        id: 'stream-2',
        epoch: 'e1',
        revision: 5,
        chunk: 'skip',
      }),
    ).toEqual({ action: 'invalidated-gap', expectedRevision: 3, receivedRevision: 5 })
    expect(gaps).toEqual([{ expected: 3, received: 5 }])

    // Epoch mismatch triggers invalidation.
    expect(
      reconciler.reconcile({
        type: 'delta',
        id: 'stream-2',
        epoch: 'e2',
        revision: 3,
        chunk: 'new-epoch',
      }),
    ).toEqual({ action: 'invalidated-epoch' })

    // Returning null from applyDelta triggers invalidation.
    expect(
      reconciler.reconcile({
        type: 'changed',
        id: 'stream-2',
        epoch: 'e1',
        revision: 3,
      }),
    ).toEqual({ action: 'invalidated-non-incremental' })

    // Invalid (negative/float) event revision triggers invalidation.
    expect(
      reconciler.reconcile({
        type: 'delta',
        id: 'stream-2',
        epoch: 'e1',
        revision: -1,
        chunk: 'neg',
      }),
    ).toEqual({ action: 'invalidated-non-incremental' })

    // Thrown applyDelta error triggers onError + invalidation.
    expect(
      reconciler.reconcile({
        type: 'delta',
        id: 'stream-2',
        epoch: 'e1',
        revision: 3,
        chunk: 'THROW',
      }),
    ).toEqual({ action: 'invalidated-non-incremental' })
    expect(errors).toHaveLength(1)

    recoveredRefresh.resolve({
      id: 'stream-2',
      epoch: 'e2',
      revision: 7,
      content: 'recovered',
      status: 'complete',
    })
    await vi.waitFor(() =>
      expect(resource.getSnapshot().baseData?.revision).toBe(7),
    )

    resource.dispose()
  })
})
