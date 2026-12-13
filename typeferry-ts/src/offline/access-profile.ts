export interface OfflineAccessProfile {
  version: 1
  userId: string
  name: string
  email: string
  grantedAt: number
  lastActiveAt: number
}

export interface OfflineCleanupTombstone {
  ownerKey: string
  createdAt: number
}

export interface OfflineStorageLike {
  getItem: (key: string) => string | null
  setItem: (key: string, value: string) => void
  removeItem: (key: string) => void
}

export interface OfflineAccessStoreOptions {
  profileKey?: string
  tombstoneKey?: string
  changedEventName?: string
  storage?: OfflineStorageLike | null
  now?: () => number
}

export interface OfflineAccessGrantInput {
  userId: string
  name?: string | null
  email?: string | null
  grantedAt?: number
  lastActiveAt?: number
}

export interface OfflineCleanupFlushResult {
  cleared: string[]
  failed: Array<{ ownerKey: string; error: unknown }>
}

export interface OfflineAccessStore {
  readonly profileKey: string
  readonly tombstoneKey: string
  readonly changedEventName: string
  readProfile: () => OfflineAccessProfile | null
  grantProfile: (input: OfflineAccessGrantInput) => OfflineAccessProfile
  revokeProfile: () => void
  subscribe: (callback: () => void) => () => void
  getServerSnapshot: () => OfflineAccessProfile | null
  readPendingCleanups: () => OfflineCleanupTombstone[]
  queuePendingCleanup: (ownerKey: string) => OfflineCleanupTombstone[]
  removePendingCleanup: (ownerKey: string) => OfflineCleanupTombstone[]
  flushPendingCleanups: (
    purgeOwner: (ownerKey: string) => Promise<void>,
  ) => Promise<OfflineCleanupFlushResult>
}

export const DEFAULT_OFFLINE_PROFILE_KEY = 'typeferry:offline-access-profile'
export const DEFAULT_OFFLINE_TOMBSTONE_KEY =
  'typeferry:offline-cleanup-tombstones'
export const DEFAULT_OFFLINE_CHANGED_EVENT =
  'typeferry:offline-access-changed'

function getDefaultStorage(): OfflineStorageLike | null {
  if (typeof window === 'undefined') {
    return null
  }

  try {
    return window.localStorage
  } catch {
    return null
  }
}

function parseOfflineAccessProfile(raw: string): OfflineAccessProfile | null {
  try {
    const parsed = JSON.parse(raw) as Partial<OfflineAccessProfile> | null

    if (
      !parsed ||
      parsed.version !== 1 ||
      typeof parsed.userId !== 'string' ||
      parsed.userId.length === 0 ||
      typeof parsed.name !== 'string' ||
      typeof parsed.email !== 'string' ||
      typeof parsed.grantedAt !== 'number' ||
      !Number.isFinite(parsed.grantedAt) ||
      typeof parsed.lastActiveAt !== 'number' ||
      !Number.isFinite(parsed.lastActiveAt)
    ) {
      return null
    }

    return parsed as OfflineAccessProfile
  } catch {
    return null
  }
}

function parseTombstones(raw: string | null): OfflineCleanupTombstone[] {
  if (!raw) {
    return []
  }

  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) {
      return []
    }

    const result: OfflineCleanupTombstone[] = []

    for (const item of parsed) {
      if (
        item &&
        typeof item === 'object' &&
        'ownerKey' in item &&
        'createdAt' in item &&
        typeof item.ownerKey === 'string' &&
        item.ownerKey.length > 0 &&
        typeof item.createdAt === 'number' &&
        Number.isFinite(item.createdAt)
      ) {
        result.push({
          ownerKey: item.ownerKey,
          createdAt: item.createdAt,
        })
      }
    }

    return result
  } catch {
    return []
  }
}

/**
 * Create a browser-local store for granted offline profiles and crash-resumable owner cleanup tombstones.
 */
export function createOfflineAccessStore(
  options: OfflineAccessStoreOptions = {},
): OfflineAccessStore {
  const profileKey = options.profileKey ?? DEFAULT_OFFLINE_PROFILE_KEY
  const tombstoneKey = options.tombstoneKey ?? DEFAULT_OFFLINE_TOMBSTONE_KEY
  const changedEventName =
    options.changedEventName ?? DEFAULT_OFFLINE_CHANGED_EVENT
  const now = options.now ?? (() => Date.now())

  let cachedRaw: string | null = null
  let cachedProfile: OfflineAccessProfile | null = null

  function resolveStorage(): OfflineStorageLike | null {
    return options.storage !== undefined ? options.storage : getDefaultStorage()
  }

  function dispatchChanged(): void {
    if (typeof window === 'undefined') {
      return
    }

    window.dispatchEvent(new CustomEvent(changedEventName))
  }

  function readProfile(): OfflineAccessProfile | null {
    const storage = resolveStorage()
    if (!storage) {
      return null
    }

    let raw: string | null
    try {
      raw = storage.getItem(profileKey)
    } catch {
      return null
    }

    if (!raw) {
      cachedRaw = null
      cachedProfile = null
      return null
    }

    // Preserve referential identity between renders when localStorage has not changed.
    if (raw === cachedRaw) {
      return cachedProfile
    }

    cachedRaw = raw
    cachedProfile = parseOfflineAccessProfile(raw)
    return cachedProfile
  }

  function writeTombstones(tombstones: OfflineCleanupTombstone[]): void {
    const storage = resolveStorage()
    if (!storage) {
      return
    }

    if (tombstones.length === 0) {
      storage.removeItem(tombstoneKey)
      return
    }

    storage.setItem(tombstoneKey, JSON.stringify(tombstones))
  }

  function readPendingCleanups(): OfflineCleanupTombstone[] {
    const storage = resolveStorage()
    if (!storage) {
      return []
    }

    try {
      return parseTombstones(storage.getItem(tombstoneKey))
    } catch {
      return []
    }
  }

  function queuePendingCleanup(ownerKey: string): OfflineCleanupTombstone[] {
    const existing = readPendingCleanups()
    if (existing.some(entry => entry.ownerKey === ownerKey)) {
      return existing
    }

    const next = [...existing, { ownerKey, createdAt: now() }]
    writeTombstones(next)
    return next
  }

  function removePendingCleanup(ownerKey: string): OfflineCleanupTombstone[] {
    const next = readPendingCleanups().filter(
      entry => entry.ownerKey !== ownerKey,
    )
    writeTombstones(next)
    return next
  }

  function grantProfile(input: OfflineAccessGrantInput): OfflineAccessProfile {
    const timestamp = now()
    const profile: OfflineAccessProfile = {
      version: 1,
      userId: input.userId,
      name: input.name ?? '',
      email: input.email ?? '',
      grantedAt: input.grantedAt ?? timestamp,
      lastActiveAt: input.lastActiveAt ?? timestamp,
    }

    const storage = resolveStorage()
    const raw = JSON.stringify(profile)
    cachedRaw = raw
    cachedProfile = profile

    if (storage) {
      storage.setItem(profileKey, raw)
      dispatchChanged()
    }

    return profile
  }

  function revokeProfile(): void {
    cachedRaw = null
    cachedProfile = null

    const storage = resolveStorage()
    if (storage) {
      storage.removeItem(profileKey)
      dispatchChanged()
    }
  }

  function subscribe(callback: () => void): () => void {
    if (typeof window === 'undefined') {
      return () => {}
    }

    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === profileKey) {
        callback()
      }
    }

    window.addEventListener('storage', onStorage)
    window.addEventListener(changedEventName, callback)

    return () => {
      window.removeEventListener('storage', onStorage)
      window.removeEventListener(changedEventName, callback)
    }
  }

  async function flushPendingCleanups(
    purgeOwner: (ownerKey: string) => Promise<void>,
  ): Promise<OfflineCleanupFlushResult> {
    const pending = readPendingCleanups()
    const cleared: string[] = []
    const failed: Array<{ ownerKey: string; error: unknown }> = []

    for (const tombstone of pending) {
      try {
        await purgeOwner(tombstone.ownerKey)
        // Clear each tombstone only after the owner purge resolves cleanly.
        removePendingCleanup(tombstone.ownerKey)
        cleared.push(tombstone.ownerKey)
      } catch (error) {
        failed.push({ ownerKey: tombstone.ownerKey, error })
      }
    }

    return { cleared, failed }
  }

  return {
    profileKey,
    tombstoneKey,
    changedEventName,
    readProfile,
    grantProfile,
    revokeProfile,
    subscribe,
    getServerSnapshot: () => null,
    readPendingCleanups,
    queuePendingCleanup,
    removePendingCleanup,
    flushPendingCleanups,
  }
}
