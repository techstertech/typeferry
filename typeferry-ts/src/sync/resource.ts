import type {
  BoundOptimisticPatch,
  OptimisticUpdater,
  SetBaseDataOptions,
  SettleOptimisticOptions,
  StoredSyncRecord,
  SyncedResource,
  SyncedResourceOptions,
  SyncedResourceSnapshot,
  SyncResourceSource,
} from './contracts'

interface OverlayEntry<T> {
  readonly id: string
  readonly updater: OptimisticUpdater<T>
}

function createEmptySnapshot<T>(hydrated = false): SyncedResourceSnapshot<T> {
  return {
    data: null,
    baseData: null,
    error: null,
    loading: true,
    refreshing: false,
    hydrated,
    activated: false,
    source: 'empty',
    updatedAt: null,
    pendingMutationIds: [],
  }
}

const SERVER_EMPTY_SNAPSHOT: SyncedResourceSnapshot<never> =
  Object.freeze(createEmptySnapshot<never>(false))

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message
  }
  return 'Could not load synchronized resource.'
}

/**
 * Bind an optimistic updater to its target `SyncedResource` for atomic
 * multi-resource mutation application and rollback inside `MutationOutbox`.
 */
export function optimisticPatch<T>(
  resource: SyncedResource<T>,
  updater: OptimisticUpdater<T>,
): BoundOptimisticPatch {
  return {
    apply(mutationId: string): void {
      resource.applyOptimistic(mutationId, updater)
    },
    settle(mutationId: string): void {
      resource.settleOptimistic(mutationId)
    },
    rollback(mutationId: string): void {
      resource.rollbackOptimistic(mutationId)
    },
  }
}

/**
 * Create a local-first reactive read model separating authoritative/cached
 * `baseData` from stacked optimistic overlays that automatically rebase
 * whenever fresh server or cache snapshots commit.
 */
export function createSyncedResource<T>(
  options: SyncedResourceOptions<T>,
): SyncedResource<T> {
  const now = options.now ?? (() => Date.now())
  const visibleOnly = options.visibleOnly ?? false
  const storage = options.storage

  let ownerKey = options.ownerKey ?? 'default'
  let baseData: T | null = null
  let source: SyncResourceSource = 'empty'
  let updatedAt: number | null = null
  let error: string | null = null
  let loading = true
  let refreshing = false
  let hydrated = storage === undefined
  let activated = false
  let serverGeneration = 0
  let lifetime = 0
  let disposed = false
  let pendingRefresh = false
  let pendingForce = false
  let inFlight: Promise<void> | null = null

  const overlays: OverlayEntry<T>[] = []
  const listeners = new Set<() => void>()

  const computeDerivedData = (): T | null => {
    if (overlays.length === 0) return baseData
    let next: T | null = baseData
    for (const entry of overlays) {
      next = entry.updater(next)
    }
    return next
  }

  let snapshot: SyncedResourceSnapshot<T> = createEmptySnapshot<T>(hydrated)

  const publish = (): void => {
    const derived = computeDerivedData()
    const nextLoading = derived === null && loading
    snapshot = {
      data: derived,
      baseData,
      error,
      loading: nextLoading,
      refreshing,
      hydrated,
      activated,
      source,
      updatedAt,
      pendingMutationIds: overlays.map(entry => entry.id),
    }
    for (const listener of listeners) {
      listener()
    }
  }

  const activateOnce = (): boolean => {
    if (disposed || activated) return false
    activated = true
    options.activate?.()
    return true
  }

  const removeOverlayById = (mutationId: string): boolean => {
    const idx = overlays.findIndex(entry => entry.id === mutationId)
    if (idx === -1) return false
    overlays.splice(idx, 1)
    return true
  }

  const persistServerRecord = (
    targetOwner: string,
    payload: T,
    recordedAt: number,
    etag?: string,
  ): void => {
    if (!storage) return
    const record: StoredSyncRecord<T> = {
      version: 1,
      key: options.key,
      schemaVersion: options.schemaVersion,
      updatedAt: recordedAt,
      payload,
      ...(etag === undefined ? {} : { etag }),
    }
    void storage.writeRecord(targetOwner, record).catch(() => undefined)
  }

  const commitBase = (
    data: T,
    commitSource: 'cache' | 'server',
    committedAt: number,
    persist: boolean,
    etag?: string,
  ): void => {
    if (commitSource === 'server') {
      serverGeneration += 1
    }
    baseData = data
    source = commitSource
    updatedAt = committedAt
    error = null
    loading = false
    publish()
    if (persist && commitSource === 'server') {
      persistServerRecord(ownerKey, data, committedAt, etag)
    }
  }

  const executeRead = async (
    forced: boolean,
    readLifetime: number,
    readServerGeneration: number,
  ): Promise<void> => {
    try {
      const value = await options.loader(forced)
      if (disposed || readLifetime !== lifetime) return
      if (readServerGeneration !== serverGeneration) return
      if (!pendingRefresh) refreshing = false
      commitBase(value, 'server', now(), true)
    } catch (caught: unknown) {
      if (disposed || readLifetime !== lifetime) return
      if (readServerGeneration !== serverGeneration) return
      options.onError?.(caught)
      error = errorMessage(caught)
      loading = false
      if (!pendingRefresh) refreshing = false
      publish()
    }
  }

  const isVisible = (): boolean => {
    if (!visibleOnly) return true
    if (typeof document === 'undefined') return true
    return document.visibilityState !== 'hidden'
  }

  const stopBroadcast =
    storage?.subscribeChanges?.(event => {
      if (disposed || event.ownerKey !== ownerKey) return
      if (event.type === 'owner-purged') {
        resource.reset()
        return
      }
      if (event.type === 'record-removed' && event.key === options.key) {
        if (source === 'cache') {
          baseData = null
          source = 'empty'
          updatedAt = null
          loading = true
          publish()
        }
        return
      }
      if (event.type === 'record-written' && event.key === options.key) {
        const expectedOwner = ownerKey
        const expectedLifetime = lifetime
        void storage
          .readRecord<T>(expectedOwner, options.key)
          .then(record => {
            if (
              disposed ||
              expectedLifetime !== lifetime ||
              expectedOwner !== ownerKey ||
              !record ||
              record.schemaVersion !== options.schemaVersion
            ) {
              return
            }
            if (options.validateCache && !options.validateCache(record.payload)) {
              return
            }
            if (updatedAt !== null && record.updatedAt <= updatedAt) return
            commitBase(record.payload, 'cache', record.updatedAt, false, record.etag)
          })
          .catch(() => undefined)
      }
    }) ?? null

  const onVisibilityChange = (): void => {
    if (disposed || !pendingRefresh || !isVisible()) return
    const nextForce = pendingForce
    pendingRefresh = false
    pendingForce = false
    void resource.refresh(nextForce)
  }

  if (visibleOnly && typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange)
  }

  const resource: SyncedResource<T> = {
    get key() {
      return options.key
    },
    get ownerKey() {
      return ownerKey
    },

    getSnapshot: () => snapshot,

    getServerSnapshot: () =>
      SERVER_EMPTY_SNAPSHOT as SyncedResourceSnapshot<T>,

    subscribe(listener: () => void): () => void {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },

    async hydrate(): Promise<boolean> {
      if (disposed) return false
      if (!storage) {
        if (!hydrated) {
          hydrated = true
          publish()
        }
        return false
      }
      const targetOwner = ownerKey
      const startServerGeneration = serverGeneration
      const startLifetime = lifetime
      try {
        const record = await storage.readRecord<T>(targetOwner, options.key)
        if (
          disposed ||
          startLifetime !== lifetime ||
          targetOwner !== ownerKey
        ) {
          return false
        }
        hydrated = true
        if (record === null) {
          publish()
          return false
        }
        const schemaMatches = record.schemaVersion === options.schemaVersion
        const validPayload = options.validateCache
          ? options.validateCache(record.payload)
          : true
        if (!schemaMatches || !validPayload) {
          void storage.removeRecord(targetOwner, options.key).catch(() => undefined)
          publish()
          return false
        }
        // Fenced against fast initial network responses that already committed.
        if (serverGeneration !== startServerGeneration || baseData !== null) {
          publish()
          return false
        }
        commitBase(
          record.payload,
          'cache',
          record.updatedAt,
          false,
          record.etag,
        )
        return true
      } catch {
        if (
          !disposed &&
          startLifetime === lifetime &&
          targetOwner === ownerKey
        ) {
          hydrated = true
          publish()
        }
        return false
      }
    },

    activate(): void {
      if (activateOnce()) {
        publish()
      }
    },

    ensure(): Promise<void> {
      if (disposed) return Promise.resolve()
      if (source === 'server' && baseData !== null) {
        if (options.staleAfterMs === undefined) {
          return Promise.resolve()
        }
        if (
          updatedAt !== null &&
          now() - updatedAt <= options.staleAfterMs
        ) {
          return Promise.resolve()
        }
      }
      return resource.refresh(false)
    },

    refresh(force = false): Promise<void> {
      if (disposed) return Promise.resolve()
      const didActivate = activateOnce()
      if (!isVisible()) {
        pendingRefresh = true
        pendingForce = pendingForce || force
        if (didActivate) publish()
        return inFlight ?? Promise.resolve()
      }
      if (inFlight !== null) {
        if (force) return resource.invalidate(true)
        return inFlight
      }

      const activeLifetime = lifetime
      let initialForce = force

      const run = async (): Promise<void> => {
        do {
          const readServerGeneration = serverGeneration
          const runForce = initialForce || pendingForce
          initialForce = false
          pendingRefresh = false
          pendingForce = false
          const empty = baseData === null && overlays.length === 0
          loading = empty
          refreshing = !empty
          publish()
          await executeRead(runForce, activeLifetime, readServerGeneration)
        } while (
          !disposed &&
          activeLifetime === lifetime &&
          pendingRefresh &&
          isVisible()
        )
        if (activeLifetime === lifetime) {
          inFlight = null
          if (refreshing) {
            refreshing = false
            publish()
          }
        }
      }

      let resolve!: () => void
      let reject!: (reason?: unknown) => void
      const completion = new Promise<void>((accept, fail) => {
        resolve = accept
        reject = fail
      })
      inFlight = completion
      void run().then(resolve, (caught: unknown) => {
        if (activeLifetime === lifetime) {
          inFlight = null
          if (refreshing) {
            refreshing = false
            publish()
          }
        }
        reject(caught)
      })
      return completion
    },

    queueRefresh(force = false): Promise<void> {
      if (disposed) return Promise.resolve()
      pendingRefresh = true
      pendingForce = pendingForce || force
      return inFlight ?? resource.refresh(force)
    },

    invalidate(force = false): Promise<void> {
      if (disposed) return Promise.resolve()
      serverGeneration += 1
      return resource.queueRefresh(force)
    },

    setBaseData(data: T, commitOptions: SetBaseDataOptions = {}): void {
      if (disposed) return
      if (commitOptions.activate === true) {
        activateOnce()
      }
      const commitSource = commitOptions.source ?? 'server'
      const committedAt = commitOptions.updatedAt ?? now()
      const persist = commitOptions.persist ?? commitSource === 'server'
      commitBase(data, commitSource, committedAt, persist, commitOptions.etag)
    },

    applyOptimistic(mutationId: string, updater: OptimisticUpdater<T>): void {
      if (disposed) return
      const existing = overlays.findIndex(entry => entry.id === mutationId)
      if (existing !== -1) {
        overlays[existing] = { id: mutationId, updater }
      } else {
        overlays.push({ id: mutationId, updater })
      }
      publish()
    },

    settleOptimistic(
      mutationId: string,
      authoritativeBase?: T,
      settleOptions: SettleOptimisticOptions = {},
    ): void {
      if (disposed) return
      const didActivate = settleOptions.activate === true ? activateOnce() : false
      const removed = removeOverlayById(mutationId)
      if (authoritativeBase !== undefined) {
        const committedAt = settleOptions.updatedAt ?? now()
        const persist = settleOptions.persist ?? true
        commitBase(
          authoritativeBase,
          'server',
          committedAt,
          persist,
          settleOptions.etag,
        )
        return
      }
      if (removed || didActivate) publish()
    },

    rollbackOptimistic(mutationId: string): void {
      if (disposed) return
      if (removeOverlayById(mutationId)) {
        publish()
      }
    },

    setOwnerKey(
      nextOwnerKey: string,
      ownerOptions: { readonly resetData?: boolean | undefined } = {},
    ): void {
      if (disposed || nextOwnerKey === ownerKey) return
      ownerKey = nextOwnerKey
      if (ownerOptions.resetData ?? true) {
        resource.reset()
      }
    },

    reset(): void {
      if (disposed) return
      lifetime += 1
      serverGeneration = 0
      baseData = null
      source = 'empty'
      updatedAt = null
      error = null
      loading = true
      refreshing = false
      hydrated = storage === undefined
      activated = false
      pendingRefresh = false
      pendingForce = false
      inFlight = null
      overlays.length = 0
      publish()
    },

    dispose(): void {
      if (disposed) return
      disposed = true
      lifetime += 1
      inFlight = null
      pendingRefresh = false
      overlays.length = 0
      stopBroadcast?.()
      if (visibleOnly && typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
      listeners.clear()
    },
  }

  return resource
}
