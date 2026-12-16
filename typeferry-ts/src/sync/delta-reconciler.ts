import type {
  DeltaReconcileOutcome,
  OrderedDeltaReconciler,
  OrderedDeltaReconcilerOptions,
} from './contracts'

function isNonNegativeSafeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0
}

/**
 * Create a revision- and epoch-ordered stream reconciler layered over a
 * `SyncedResource`, suppressing stale replays, fencing in-flight fetches,
 * rebasing optimistic overlays, and triggering coalesced reloads on gaps.
 */
export function createOrderedDeltaReconciler<T, TEvent>(
  options: OrderedDeltaReconcilerOptions<T, TEvent>,
): OrderedDeltaReconciler<TEvent> {
  return {
    reconcile(event: TEvent): DeltaReconcileOutcome {
      const baseData = options.resource.getSnapshot().baseData
      if (baseData === null) {
        if (options.invalidateOnUnloaded === true) {
          void options.resource.invalidate()
        }
        return { action: 'ignored-unloaded' }
      }

      if (options.matchesSnapshot && !options.matchesSnapshot(baseData, event)) {
        return { action: 'ignored-mismatch' }
      }

      if (options.getSnapshotEpoch && options.getEventEpoch) {
        const snapshotEpoch = options.getSnapshotEpoch(baseData)
        const eventEpoch = options.getEventEpoch(event)
        if (
          snapshotEpoch !== null &&
          snapshotEpoch !== undefined &&
          eventEpoch !== null &&
          eventEpoch !== undefined &&
          snapshotEpoch !== eventEpoch
        ) {
          void options.resource.invalidate()
          return { action: 'invalidated-epoch' }
        }
      }

      const currentRevision = options.getSnapshotRevision(baseData)
      const eventRevision = options.getEventRevision(event)
      if (
        !isNonNegativeSafeInteger(currentRevision) ||
        !isNonNegativeSafeInteger(eventRevision)
      ) {
        void options.resource.invalidate()
        return { action: 'invalidated-non-incremental' }
      }

      if (eventRevision <= currentRevision) {
        return { action: 'ignored-stale', revision: eventRevision }
      }

      const expectedRevision = currentRevision + 1
      if (eventRevision > expectedRevision) {
        options.onGap?.(expectedRevision, eventRevision, event)
        void options.resource.invalidate()
        return {
          action: 'invalidated-gap',
          expectedRevision,
          receivedRevision: eventRevision,
        }
      }

      let nextSnapshot: T | null
      try {
        nextSnapshot = options.applyDelta(baseData, event)
      } catch (error: unknown) {
        options.onError?.(error, event)
        void options.resource.invalidate()
        return { action: 'invalidated-non-incremental' }
      }

      if (nextSnapshot === null) {
        void options.resource.invalidate()
        return { action: 'invalidated-non-incremental' }
      }

      const persisted = options.shouldPersist?.(nextSnapshot, event) ?? false
      options.resource.setBaseData(nextSnapshot, {
        source: 'server',
        persist: persisted,
      })
      return { action: 'applied', revision: eventRevision, persisted }
    },
  }
}
