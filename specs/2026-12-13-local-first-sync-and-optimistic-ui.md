---
status: implemented
project: typeferry
project-root: /Users/leonardo/Repositories/typeferry
created: 2026-12-13
updated: 2026-12-13
owner: typeferry-ts (src/sync, src/react)
decision:
supersedes:
superseded-by:
implementation:
  commits: []
  pull-request:
---

# Local-first read cache, rebase overlay, and mutation outbox (`typeferry/sync`)

## Outcome

TypeFerry exposes a consumer-agnostic local-first state and optimistic mutation layer under `typeferry/sync` (paired with thin hooks in `typeferry/react`) targeting release `v0.40.0`. Applications can hydrate read models from IndexedDB in under `10 ms` on cold start, apply instant `0 ms` optimistic overlays backed by a serializable mutation outbox, rebase pending overlays whenever server snapshots or push events arrive, and recover cleanly across high-RTT (Round-Trip Time) drops or browser reloads without losing or duplicating mutations.

## Problem and evidence

Today TypeFerry ships building blocks that leave optimistic reconciliation and durable caching to each consumer application:

1. `useMethod` (`typeferry-ts/src/react/hooks/use-method.tsx`) offers `optimistic(cb)`, which mutates only one hook's in-memory `result` without rollback on rejection, multi-query coordination, rebase when server events land, or persistent retry.
2. `typeferry/minimongo` (`LocalCollection`) provides an in-memory Mongo-style document cache and `typeferry/client` (`SyncResult<T>`) defines incremental sync types, while `typeferry/offline` (`OfflineAccessStore`) handles owner profiles and logout tombstones — yet no cohesive client engine connects persistent snapshot storage, optimistic overlay stacks, and a retry-safe mutation outbox.
3. Because each resource owner builds its own in-memory store, cold loads render empty states until RPCs (Remote Procedure Calls) complete, and slow networks feel blocking even when prior snapshots are safe to display immediately.

## Scope and non-goals

### In scope
- New browser-safe export subpath `typeferry/sync` (`typeferry-ts/src/sync/*`) exported via `typeferry-ts/package.json`.
- Thin React bindings exported from `typeferry/react` (`useSyncedResource`, `useSyncOutbox`, `useOptimisticMutation`).
- Browser IndexedDB and in-memory storage adapters serialized via `typeferry/ejson`, with owner isolation and `OfflineAccessStore.flushPendingCleanups` compatibility.
- Client-only resource state machine (`SyncedResource<T>`) separating `baseData` from stacked optimistic overlays with automatic rebase on every server commit.
- Client-only `MutationOutbox` with explicit `offlinePolicy`, `idempotencyKey` generation, per-lane FIFO ordering, backoff/jitter retry, and rollback on terminal failure.

### Non-goals
- No changes to `PROTOCOL.md`, server runtimes (`typeferry-ts/src/server`, `typeferry-py`, `typeferry-go`), or MongoDB/SQLite live-query wire protocols.
- No general CRDT (Conflict-free Replicated Data Type) merge engine; authority remains server-owned with client-side overlay rebase.
- No visual UI components, CSS, toasts, or product-specific workflows inside `typeferry`.
- Strictly isolated from any downstream consumer terminology, endpoints, or runtime conventions, and strictly free of `node:*`, `mongodb`, `zod`, `vite`, `esbuild`, or `NodeJS` imports (enforced by `typeferry-ts/src/application/package-contract.unit.spec.ts`).

## Contracts

### 1. Storage Layer (`typeferry/sync`)

- **`SyncStorageAdapter` interface:**
  - `readRecord<T>(namespace: string, key: string): Promise<StoredSyncRecord<T> | null>`
  - `writeRecord<T>(namespace: string, record: StoredSyncRecord<T>): Promise<void>`
  - `removeRecord(namespace: string, key: string): Promise<void>`
  - `readOutbox(namespace: string): Promise<readonly PersistedMutation[]>`
  - `writeOutbox(namespace: string, entries: readonly PersistedMutation[]): Promise<void>`
  - `purgeNamespace(namespace: string): Promise<void>`
- **`StoredSyncRecord<T>`:**
  - `{ version: 1; key: string; schemaVersion: number; updatedAt: number; payload: T; etag?: string | undefined }`
- **`createIndexedDbSyncStorage(options)`:**
  - Stores snapshots and outbox queues per `ownerKey` namespace inside one IndexedDB database (`resources` and `outbox` object stores).
  - Serializes and deserializes payloads through `typeferry/ejson` (`EJSON.stringify` / `EJSON.parse`) so typed values (`Date`, `Uint8Array`) survive persistence cleanly.
  - Enforces optional `maxEntries` / `maxAgeMs` eviction; automatically deletes corrupt, undecodable, or mismatched `schemaVersion` records without throwing into UI callers.
  - Falls back automatically to `createMemorySyncStorage()` when IndexedDB is unavailable or throws quota/security errors.
  - Supports optional `BroadcastChannel` notifications (`broadcastChannelName`) so sibling tabs for the same `ownerKey` invalidate or refresh when cache/outbox state changes.
  - Exposes `purgeOwner(ownerKey: string): Promise<void>` directly compatible with `OfflineAccessStore.flushPendingCleanups(purgeOwner)`.

### 2. Rebaseable Resource Store (`SyncedResource<T>`)

- **`SyncedResourceSnapshot<T>`:**
  - `data: T | null` — derived view (`rebase(baseData, activeOverlays)`).
  - `baseData: T | null` — latest confirmed server or hydrated cache baseline.
  - `error: string | null`
  - `loading: boolean` — `true` only until either `hydrate()` populates non-null `baseData` or the first fetch finishes.
  - `refreshing: boolean` — `true` while a network fetch runs on top of existing `baseData`.
  - `hydrated: boolean` — `true` once initial `hydrate()` attempt completes.
  - `source: 'empty' | 'cache' | 'server'`
  - `updatedAt: number | null`
  - `pendingMutationIds: readonly string[]`
- **`createSyncedResource<T>(options)`:**
  - Options: `key`, `schemaVersion`, `loader(force: boolean): Promise<T>`, optional `storage`, `ownerKey`, `staleAfterMs`, `visibleOnly`, `activate?`, `onError?`.
  - `hydrate(): Promise<boolean>` — reads `storage`; publishes `source: 'cache'` **only** when `generation === 0` (`baseData` has not yet been filled by a newer server response), preventing stale IndexedDB reads from overwriting a fast initial network fetch.
  - `ensure(): Promise<void>` — skips network if server data is already fresh (`within staleAfterMs`); triggers `refresh()` when empty or stale.
  - `refresh(force?: boolean): Promise<void>` — joins in-flight ordinary reads or invalidates and queues a trailing read when `force = true`; honors `visibleOnly` while `document.visibilityState === 'hidden'` and flushes on return to foreground.
  - `setBaseData(data: T, source?: 'cache' | 'server'): void` — increments monotonic generation, updates `baseData`, persists `server` snapshots to `storage`, and **automatically replays every active overlay in insertion order** before publishing `snapshot`.
  - `applyOptimistic(mutationId: string, updater: OptimisticUpdater<T>): void` — attaches a non-destructive patch on top of `baseData` without mutating persisted `baseData`.
  - `settleOptimistic(mutationId: string, authoritativeBase?: T): void` — drops the overlay (and updates `baseData` if provided) in a single atomic publish.
  - `rollbackOptimistic(mutationId: string): void` — removes the overlay and recomputes `data` from `baseData` plus all remaining sibling overlays so concurrent mutations on the same resource do not corrupt each other.
  - `dispose(): void` — halts active timers, detaches listeners, and retires in-flight generation callbacks.

### 3. Durable / Policy-Aware `MutationOutbox`

- **`OfflineMutationPolicy`:**
  - `'queue-durable'` — safe to execute locally, persist to IndexedDB outbox, and replay automatically after reconnect or full page reload.
  - `'retry-in-memory'` — safe to execute locally and retry in memory during brief transport drops while the tab stays open (`maxAgeMs` bounded), never persisted across full reloads.
  - `'online-only'` — refuses execution immediately when `isOnline() === false`; executes optimistically while online and rolls back immediately if the request fails or times out without durable queuing.
- **`MutationDefinition<TInput, TResult>`:**
  - `kind: string` — stable registry identifier required for `'queue-durable'` replay.
  - `offlinePolicy: OfflineMutationPolicy`
  - `queueKey?: (input: TInput) => string` — mutations sharing a `queueKey` drain strictly FIFO; distinct keys run concurrently.
  - `maxAttempts?: number` (default `4` for retryable errors), `baseRetryDelayMs?: number` (default `500`), `maxRetryDelayMs?: number` (default `15_000`), `maxAgeMs?: number`.
  - `buildOptimistic?(input: TInput, context: OptimisticContext): readonly OptimisticTarget[]` — declares `(resource, updater)` pairs applied atomically on enqueue.
  - `execute(input: TInput, meta: { idempotencyKey: string; attempt: number }): Promise<TResult>`
  - `onCommit?(result: TResult, input: TInput, context: OptimisticContext): void` — optional authoritative `setBaseData` settlement before removing overlays.
  - `isRetryableError?(error: unknown): boolean` — defaults to retrying transport/timeout errors while treating explicit validation, authorization, conflict, and capacity rejections as terminal.
- **`createMutationOutbox(options)`:**
  - Generates a CSPRNG (Cryptographically Secure Pseudo-Random Number Generator) 128-bit hex or UUID `idempotencyKey` per enqueued mutation via `crypto.randomUUID()` / `crypto.getRandomValues()`.
  - Enforces bounded queue limits (`maxPendingEntries`, `maxEntryBytes`).
  - Integrates a pluggable reachability source (`isOnline: () => boolean`, `subscribeOnline: (cb) => () => void`) so apps with WebSocket-backed server probes can drive outbox drains accurately even when `navigator.onLine` stays `true`.
  - Exposes `getSnapshot()` (`pendingCount`, `inFlightCount`, `failedCount`, `lastError`, `online`), `subscribe()`, `enqueue()`, `retry(id)`, `discard(id)`, `hydrate()`, `flush()`, and `purgeOwner(ownerKey)`.

### 4. React Bindings (`typeferry/react`)

- `useSyncedResource<T>(resource: SyncedResource<T>): SyncedResourceSnapshot<T>` — wraps `useSyncExternalStore`; zero extra wrappers or re-render amplification.
- `useSyncOutbox(outbox: MutationOutbox): SyncOutboxSnapshot` — subscribes to outbox counts and connectivity status.
- `useOptimisticMutation<TInput, TResult>(outbox: MutationOutbox, definition: MutationDefinition<TInput, TResult>)` — returns `{ mutate, pending, error, reset }`.

## Design

### Overlay Stack and Base Rebase Lifecycle

```text
Base Cache (IndexedDB) ---> baseData (v1)
                                |
Server Push Event ----------> baseData (v2)
                                |
                    +-----------+-----------+
                    | Rebase Active Overlays|
                    | 1. patch[m1]          |
                    | 2. patch[m2]          |
                    +-----------+-----------+
                                |
                                v
                     snapshot.data (visible UI)
```

1. **Mutation `m1` enqueued (`0 ms`):** `m1` attaches `patch[m1]` to target `SyncedResource` instances, renders immediately in React via `useSyncExternalStore`, and writes to IndexedDB only if `offlinePolicy === 'queue-durable'`.
2. **Concurrent server update arrives while `m1` and `m2` are in flight:** `setBaseData(v2)` updates `baseData` to `v2`, persists `v2` to IndexedDB, and recomputes `snapshot.data = apply(m2, apply(m1, v2))` cleanly.
3. **`m1` confirms:** `onCommit` settles authoritative server state into `baseData` (if returned) and drops `patch[m1]`; `patch[m2]` remains stacked until `m2` settles.
4. **`m2` rejects terminally:** `rollbackOptimistic(m2)` deletes `patch[m2]`, recomputes `data` without flickering committed state, and surfaces the error to the caller.

## Security and data

- All persisted cache and outbox records are keyed strictly by `ownerKey` (authenticated account/session partition) so multi-user or post-logout browsers never cross-read stale snapshots.
- No secrets, raw authentication tokens, or unbounded binary blobs are serialized automatically; consumers define explicit `SyncedResource` adapters for safe operational metadata only, and `purgeOwner(ownerKey)` wipes both cache and outbox stores on sign-out or tombstone processing.
- TypeScript source strictly forbids `node:*`, `mongodb`, `zod`, and ambient server types, keeping the entire `src/sync/` module browser-safe.

## Acceptance criteria

1. `SyncedResource.hydrate()` populates `snapshot.data` with `source: 'cache'` in memory/IndexedDB without setting `loading: true` once hydrated, and ignores delayed hydration results when a server fetch has already committed a newer `baseData`.
2. Concurrent optimistic mutations `[m1, m2]` on one `SyncedResource` preserve both overlays when `setBaseData(serverSnapshot)` arrives, drop only `m1` when `m1` settles, and restore `serverSnapshot` + `m1` (or `serverSnapshot` alone) without losing `m2` if `m2` fails and rolls back.
3. `MutationOutbox` generates unique `idempotencyKey` values, serializes entries sharing a `queueKey`, runs distinct `queueKey` lanes concurrently, persists and replays only `'queue-durable'` mutations after simulated reload hydration, drops `'retry-in-memory'` cleanly across reload, and rejects `'online-only'` immediately when `isOnline()` returns `false`.
4. `IndexedDbSyncStorage` round-trips `Date` and `Uint8Array` values via `EJSON`, evicts corrupt JSON and schema-version mismatches safely, clears all data for an owner via `purgeOwner(ownerKey)`, and falls back cleanly to `MemorySyncStorage` when `indexedDB` is absent or throws.
5. `typeferry/sync` passes `package-contract.unit.spec.ts` (browser-safe export and leak isolation), strict `tsc --noEmit`, ESLint, `npm run test`, `npm run build`, and `just verify-release` with zero consumer-specific references anywhere in `typeferry`.

## Risks and recovery

- **Stale handler mismatch on durable reload replay:** Upgrading an app build with an old `'queue-durable'` entry in IndexedDB whose `kind` is no longer registered safely moves that entry to a dead-letter/discarded state and logs a warning rather than throwing an unhandled loop.
- **IndexedDB unavailability in locked-down browsers / tests:** Automatic fallback to `MemorySyncStorage` preserves `0 ms` in-session optimism with no crash.
- **Recovery / rollback:** Consumers opt in per resource via `createSyncedResource` and `createMutationOutbox`; existing `client.call` and `useMethod` hooks remain 100% backward-compatible.

## Execution checklist

- [x] Implement `typeferry-ts/src/sync/` (`contracts.ts`, `storage.ts`, `indexeddb.ts`, `resource.ts`, `outbox.ts`, `index.ts`) with full multiline TSDoc contracts.
- [x] Implement React hooks in `typeferry-ts/src/react/hooks/` (`use-synced-resource.ts`, `use-sync-outbox.ts`, `use-optimistic-mutation.ts`) and export via `src/react/hooks/index.ts` (`typeferry/react`).
- [x] Export `./sync` in `typeferry-ts/package.json` and update `package-contract.unit.spec.ts`.
- [x] Add unit and Playwright real-browser (real IndexedDB + EJSON + `BroadcastChannel` + `purgeOwner`) specs under `typeferry-ts/src/sync/` and `typeferry-ts/src/react/hooks/`.
- [x] Update `typeferry-ts/README.md`, `docs/README.md`, `docs/typescript/client.md`, `docs/typescript/react.md`, `llms.txt`, and `skills/typeferry/` documentation.
- [x] Run `just verify-release` cleanly inside `/Users/leonardo/Repositories/typeferry` before tagging release `v0.40.0`.

## Verification results

Observed after final Step 1 + `SyncedResource` hardening edits and `v0.40.0` version bump (`just verify-release`, pinned Node `24.19.0`, npm `11.17.0`):

- `npm ci --no-audit --no-fund`: passed (`426` packages).
- `npm run lint` (`eslint src/`): passed (exit `0`).
- `npm run typecheck` (`tsc --noEmit`): passed (exit `0`).
- `npm run test:unit`: `222 passed (222)` test files, `2445 passed (2445)` tests (`131.33s`), including `src/sync/storage.unit.spec.ts` (`3` tests), `src/sync/resource.unit.spec.ts` (`4` tests), `src/sync/outbox.unit.spec.ts` (`4` tests), `src/react/hooks/use-synced-resource.unit.spec.tsx` (`1` test), and `src/application/package-contract.unit.spec.ts` (`5` tests).
- `npm run test:integration` (Docker-backed MongoDB + Redis): `20 passed (20)` test files, `133 passed (133)` tests (`22.27s`).
- `npm run test:browser` (Playwright Chromium): `11 passed (11)` test files, `38 passed (38)` tests (`3.82s`), including `src/sync/sync.browser.spec.ts` (`1` test).
- `npm run build`, `npm run verify:consumer`, and `verify-release-package.mjs`: passed (`Verified typeferry@0.40.0: 925 allowed package files (708413 bytes packed)`).
- Isolation & type-safety scans: zero `any` matches in `src/sync` and new React hooks; zero downstream consumer references.
