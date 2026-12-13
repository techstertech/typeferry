/**
 * Incremental synchronization delta returned by server sync methods and
 * consumed by client query hooks.
 */
export interface SyncResult<T> {
  /** Documents created or updated since `lastUpdatedAt`. */
  data: T[]
  /** Identifiers evicted on the server that the client should remove. */
  documentIdsToRemove: string[]
}
