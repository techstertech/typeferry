import { useSyncExternalStore } from 'react'

import type { MutationOutbox, SyncOutboxSnapshot } from '../../sync'

/**
 * Subscribe reactively to a `MutationOutbox` summary snapshot.
 */
export function useSyncOutbox(outbox: MutationOutbox): SyncOutboxSnapshot {
  return useSyncExternalStore(
    outbox.subscribe,
    outbox.getSnapshot,
    outbox.getServerSnapshot,
  )
}
