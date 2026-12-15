import { ObjectId } from 'mongodb'

import type { SyncResult } from '../client/sync-types'

export type { SyncResult }

export type SyncFilter = Record<string, unknown>

export interface SyncOptions {
  /** IDs currently cached on the client; omit on cold initial load. */
  readonly clientDocumentIds?: readonly string[] | undefined
  /** Fetch only documents with `updatedAt > lastUpdatedAt`. */
  readonly lastUpdatedAt?: Date | undefined
  /** Scope filter applied to every query (for example `{ board: boardId }`). */
  readonly baseFilter: SyncFilter
}

const HEX_24_PATTERN = /^[0-9a-f]{24}$/iu

/**
 * Converts a 24-hex string to a native MongoDB `ObjectId`, returning non-hex
 * identifiers unchanged for collections using custom string IDs.
 */
export function tryToObjectId(id: string): ObjectId | string {
  if (!HEX_24_PATTERN.test(id)) {
    return id
  }
  return new ObjectId(id)
}

/**
 * Builds the `$or` filter combining incremental `updatedAt` fetches and newly
 * discovered `_id` additions.
 */
export function buildSyncFilter(
  baseFilter: SyncFilter,
  lastUpdatedAt: Date | undefined,
  idsToAdd: readonly string[],
): SyncFilter {
  const conditions: SyncFilter[] = [
    { updatedAt: { $gt: lastUpdatedAt ?? new Date(0) } },
  ]

  if (idsToAdd.length > 0) {
    conditions.push({
      _id: { $in: idsToAdd.map(tryToObjectId) },
    })
  }

  if (Object.keys(baseFilter).length === 0) {
    return { $or: conditions }
  }

  return {
    $and: [baseFilter, { $or: conditions }],
  }
}

/**
 * Synchronizes a document set with a client cache.
 *
 * When `clientDocumentIds` is omitted, fetches all matching documents directly.
 * Otherwise diffs server IDs against cached IDs and fetches only additions
 * plus updates newer than `lastUpdatedAt`.
 */
export async function synchronizeDocuments<T>(
  options: SyncOptions,
  getExistingIds: () => Promise<readonly string[]>,
  findDocuments: (filter: SyncFilter) => Promise<T[]>,
): Promise<SyncResult<T>> {
  const { clientDocumentIds, lastUpdatedAt, baseFilter } = options

  if (!clientDocumentIds) {
    return {
      data: await findDocuments(baseFilter),
      documentIdsToRemove: [],
    }
  }

  const existingIds = await getExistingIds()
  const clientSet = new Set(clientDocumentIds)
  const serverSet = new Set(existingIds)

  const idsToAdd = existingIds.filter(id => !clientSet.has(id))
  const documentIdsToRemove = clientDocumentIds.filter(
    id => !serverSet.has(id),
  )

  const filter = buildSyncFilter(baseFilter, lastUpdatedAt, idsToAdd)

  return {
    data: await findDocuments(filter),
    documentIdsToRemove,
  }
}
