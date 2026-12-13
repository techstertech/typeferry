# Offline access

Use `createOfflineAccessStore` from `typeferry/offline`. A cached profile
identifies local data. It cannot authorize server requests. Revoke the
profile on sign-out. Queue failed owner-specific cleanup with `queuePendingCleanup` and retry via
`flushPendingCleanups` (passing `storage.purgeOwner` when using `typeferry/sync`).
Test switching accounts after a failed purge.
