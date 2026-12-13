import { useEffect, useSyncExternalStore } from 'react'

import type { SyncedResource, SyncedResourceSnapshot } from '../../sync'

/** Options controlling automatic mount hydration and background revalidation. */
export interface UseSyncedResourceOptions {
  readonly hydrate?: boolean | undefined
  readonly ensure?: boolean | undefined
}

/**
 * Subscribe cleanly to a `SyncedResource<T>` using `useSyncExternalStore`
 * and optionally hydrate cached snapshots before background revalidation.
 */
export function useSyncedResource<T>(
  resource: SyncedResource<T>,
  options: UseSyncedResourceOptions = {},
): SyncedResourceSnapshot<T> {
  const { hydrate = true, ensure = true } = options
  const snapshot = useSyncExternalStore(
    resource.subscribe,
    resource.getSnapshot,
    resource.getServerSnapshot,
  )

  useEffect(() => {
    let cancelled = false
    if (hydrate) {
      void resource.hydrate().then(() => {
        if (!cancelled && ensure) {
          void resource.ensure()
        }
      })
    } else if (ensure) {
      void resource.ensure()
    }
    return () => {
      cancelled = true
    }
  }, [ensure, hydrate, resource])

  return snapshot
}
