import { useSyncExternalStore } from 'react'

import type { OfflineAccessProfile, OfflineAccessStore } from '../../offline'

/**
 * Subscribe to the currently active granted offline profile from an `OfflineAccessStore`.
 */
export function useOfflineAccessProfile(
  store: OfflineAccessStore,
): OfflineAccessProfile | null {
  return useSyncExternalStore(
    store.subscribe,
    store.readProfile,
    store.getServerSnapshot,
  )
}
