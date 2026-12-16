---
status: proposed
project: typeferry
project-root: /Users/leonardo/Repositories/typeferry
created: 2026-12-16
updated: 2026-12-16
owner: typeferry-ts (src/sync, src/react)
decision:
supersedes:
superseded-by:
implementation:
  commits: []
  pull-request:
---

# Ordered Stream Reconciliation and Snapshot Activation (`typeferry/sync`)

This specification is an additive companion to [`specs/2026-12-13-local-first-sync-and-optimistic-ui.md`](2026-12-13-local-first-sync-and-optimistic-ui.md).

## Outcome

Applications using `typeferry/sync` gain first-class snapshot activation on accepted mutations and revision-ordered delta reconciliation for streaming read models. Authoritative snapshots committed after resource creation immediately activate live push, visibility, and reconnect recovery, while incremental delta feeds apply deterministically, rebase active optimistic overlays, fence stale reads, suppress unnecessary IndexedDB writes during hot token/byte streams, and trigger coalesced snapshot recovery whenever gaps or epoch changes occur.

## Problem and evidence

Inspection of [`typeferry-ts/src/sync/resource.ts`](../typeferry-ts/src/sync/resource.ts) and [`typeferry-ts/src/sync/contracts.ts`](../typeferry-ts/src/sync/contracts.ts) shows two gaps for streaming workloads built over `typeferry/sync`:

1. **Unactivated mutation-created snapshots (`resource.ts:346-450`):**
   - `options.activate?.()` runs inside `refresh()`, `queueRefresh()` (when idle), and `invalidate()`, **never** inside `setBaseData()` or `settleOptimistic(mutationId, authoritativeBase)`.
   - When an application creates a new record on demand via RPC (Remote Procedure Call) and commits its returned snapshot straight into `SyncedResource` without calling `ensure()` or `refresh()` first, consumer activation flags remain unset. Channel pushes, browser visibility changes, and WebSocket reconnects then skip that resource even though it holds active UI state.

2. **Hand-rolled delta ordering and cache throttling across streaming features:**
   - Streaming resources (such as token streams, build output tails, or live job logs) receive high-frequency incremental deltas tagged with monotonic revisions or observation epochs, punctuated by non-incremental `changed` or reset events.
   - `typeferry/sync` currently offers only full snapshot replacement (`setBaseData`). Every streaming caller must reimplement revision deduplication, contiguous `+1` verification, epoch fencing, gap-triggered `invalidate()`, server-generation read fencing, optimistic overlay rebasing, and persistence throttling (avoiding full-snapshot IndexedDB serialization on every 50 ms delta batch).

## Scope and non-goals

### In scope
- Additive extensions to `typeferry/sync` ([`typeferry-ts/src/sync/contracts.ts`](../typeferry-ts/src/sync/contracts.ts), [`typeferry-ts/src/sync/resource.ts`](../typeferry-ts/src/sync/resource.ts), and a new browser-safe helper module re-exported by [`typeferry-ts/src/sync/index.ts`](../typeferry-ts/src/sync/index.ts)):
  - `SyncedResource.activate(): void` and `SyncedResourceSnapshot.activated: boolean`.
  - Optional `activate?: boolean` on `setBaseData` and `SettleOptimisticOptions` on `settleOptimistic`.
  - `createOrderedDeltaReconciler<T, TEvent>(options)` with typed outcome reporting and persistence gating.
- Pass-through snapshot exposure in `typeferry/react` (`useSyncedResource` continues returning `SyncedResourceSnapshot<T>`, now including `activated`).
- Unit tests (`vitest`), browser integration tests, and documentation updates ([`docs/typescript/client.md`](../docs/typescript/client.md), [`typeferry-ts/README.md`](../typeferry-ts/README.md), and [`skills/typeferry/SKILL.md`](../skills/typeferry/SKILL.md)).

### Non-goals
- No wire format changes to [`PROTOCOL.md`](../PROTOCOL.md) and no changes to server runtimes (`typeferry-ts/src/server/`, `typeferry-py/`, `typeferry-go/`) or shared conformance fixtures.
- No LLM (Large Language Model) provider HTTP/SSE (Server-Sent Events) parsers, UI components, prompt templates, persistence schemas, or application-specific event formats.
- Zero consumer-specific identifiers, endpoints, accounts, or conventions anywhere in `typeferry`.
- No Node-only or optional dependency imports inside `src/sync/` (enforced by [`package-contract.unit.spec.ts`](../typeferry-ts/src/application/package-contract.unit.spec.ts)).

## Contracts

### 1. Explicit Resource Activation on Snapshot Commits

```typescript
/** Extended snapshot metadata exposed to subscribers and React hooks. */
export interface SyncedResourceSnapshot<T> {
  readonly data: T | null
  readonly baseData: T | null
  readonly error: string | null
  readonly loading: boolean
  readonly refreshing: boolean
  readonly hydrated: boolean
  readonly activated: boolean
  readonly source: SyncResourceSource
  readonly updatedAt: number | null
  readonly pendingMutationIds: readonly string[]
}

/** Optional behavior flags when committing a settled mutation snapshot. */
export interface SettleOptimisticOptions {
  readonly activate?: boolean | undefined
  readonly persist?: boolean | undefined
  readonly updatedAt?: number | undefined
  readonly etag?: string | undefined
}
```

Extensions on `SyncedResource<T>`:
- `activate: () => void`
  - Invokes `options.activate?.()` at most once per active resource lifecycle and sets `snapshot.activated = true`.
  - Calling `activate()` when already activated or after `dispose()` is a no-op (and does not re-fire `options.activate`).
  - `reset()` and `setOwnerKey(next, { resetData: true })` reset activation state (`activated = false`) so the next subscription or load cleanly re-activates under the new session owner.
- `setBaseData(data, options?)` accepts `{ ..., readonly activate?: boolean | undefined }`. When `options.activate === true`, activates the resource before committing `baseData`.
- `settleOptimistic(mutationId, authoritativeBase?, options?: SettleOptimisticOptions)` activates the resource when `options?.activate === true` (with default `persist: true`, `source: 'server'`). Existing two-argument callers remain 100% source- and binary-compatible.

### 2. Ordered Delta Reconciler (`typeferry/sync`)

```typescript
/** Result returned by `OrderedDeltaReconciler.reconcile`. */
export type DeltaReconcileOutcome =
  | { readonly action: 'applied'; readonly revision: number; readonly persisted: boolean }
  | { readonly action: 'ignored-unloaded' }
  | { readonly action: 'ignored-mismatch' }
  | { readonly action: 'ignored-stale'; readonly revision: number }
  | { readonly action: 'invalidated-gap'; readonly expectedRevision: number; readonly receivedRevision: number }
  | { readonly action: 'invalidated-epoch' }
  | { readonly action: 'invalidated-non-incremental' }

/** Consumer-supplied projection and fencing hooks for ordered event streams. */
export interface OrderedDeltaReconcilerOptions<T, TEvent> {
  readonly resource: SyncedResource<T>
  readonly getSnapshotRevision: (snapshot: T) => number
  readonly getSnapshotEpoch?: ((snapshot: T) => string | number | null | undefined) | undefined
  readonly getEventRevision: (event: TEvent) => number
  readonly getEventEpoch?: ((event: TEvent) => string | number | null | undefined) | undefined
  readonly matchesSnapshot?: ((snapshot: T, event: TEvent) => boolean) | undefined
  /**
   * Apply a contiguous (`currentRevision + 1`) delta onto `baseData`.
   * Return `null` when the event requires an authoritative snapshot reload.
   */
  readonly applyDelta: (snapshot: T, event: TEvent) => T | null
  /**
   * Gate IndexedDB persistence per committed delta. Defaults to `false` so hot
   * streaming deltas update memory and UI while avoiding write amplification.
   */
  readonly shouldPersist?: ((nextSnapshot: T, event: TEvent) => boolean) | undefined
  /** Whether events arriving while `baseData === null` trigger `resource.invalidate()`. Default: `false`. */
  readonly invalidateOnUnloaded?: boolean | undefined
  readonly onGap?: ((expectedRevision: number, receivedRevision: number, event: TEvent) => void) | undefined
}

export interface OrderedDeltaReconciler<TEvent> {
  reconcile(event: TEvent): DeltaReconcileOutcome
}

export function createOrderedDeltaReconciler<T, TEvent>(
  options: OrderedDeltaReconcilerOptions<T, TEvent>,
): OrderedDeltaReconciler<TEvent>
```

### Ordering and Fencing Rules

1. Read `baseData` (authoritative baseline, **never** optimistic `data`) from `options.resource.getSnapshot().baseData`.
   - If `baseData === null`: if `invalidateOnUnloaded === true`, call `void options.resource.invalidate()`; return `{ action: 'ignored-unloaded' }`.
2. If `options.matchesSnapshot` returns `false`, return `{ action: 'ignored-mismatch' }`.
3. Epoch check (when both `getSnapshotEpoch` and `getEventEpoch` are supplied and non-nullish):
   - If `snapshotEpoch !== eventEpoch`, call `void options.resource.invalidate()` and return `{ action: 'invalidated-epoch' }`.
4. Revision validation:
   - `currentRevision = options.getSnapshotRevision(baseData)` and `eventRevision = options.getEventRevision(event)`.
   - Both revisions must be non-negative safe integers (`Number.isSafeInteger(r) && r >= 0`). Invalid event revisions trigger `void options.resource.invalidate()` and return `{ action: 'invalidated-non-incremental' }`.
   - If `eventRevision <= currentRevision`, ignore idempotently and return `{ action: 'ignored-stale', revision: eventRevision }`.
   - If `eventRevision > currentRevision + 1`, invoke `options.onGap?.(currentRevision + 1, eventRevision, event)`, call `void options.resource.invalidate()`, and return `{ action: 'invalidated-gap', expectedRevision: currentRevision + 1, receivedRevision: eventRevision }`.
5. Contiguous application (`eventRevision === currentRevision + 1`):
   - Call `options.applyDelta(baseData, event)`.
   - If `applyDelta` returns `null`, call `void options.resource.invalidate()` and return `{ action: 'invalidated-non-incremental' }`.
   - Determine `persist = options.shouldPersist?.(nextSnapshot, event) ?? false`.
   - Commit via `options.resource.setBaseData(nextSnapshot, { source: 'server', persist })` and return `{ action: 'applied', revision: eventRevision, persisted: persist }`.
   - Active optimistic overlays attached to `options.resource` automatically rebase on top of `nextSnapshot`, and `serverGeneration` advances inside `commitBase`, fencing any slower in-flight `refresh()` from overwriting `nextSnapshot`.

## Design

```text
  Mutation RPC ack / initial snapshot
                 |
                 v  settleOptimistic(id, snap, { activate: true })
                 v  OR setBaseData(snap, { activate: true })
  +-----------------------------+
  | SyncedResource (activated)  | <--- baseData (rev N) + stacked overlays
  +-----------------------------+
                 |
                 |  reconcile(event)
                 v
        matchesSnapshot? --(false)--> ignored-mismatch
                 | (true)
                 v
          epoch matches? --(false)--> resource.invalidate() [invalidated-epoch]
                 | (true)
                 v
      eventRev <= baseRev ----------> ignored-stale (idempotent no-op)
      eventRev >  baseRev + 1 ------> resource.invalidate() [invalidated-gap]
      eventRev == baseRev + 1 ------> applyDelta(baseData, event)
                                         |
                          +--------------+--------------+
                          | (null)                      | (nextBase)
                          v                             v
                resource.invalidate()       setBaseData(nextBase, { persist: shouldPersist(...) })
             [invalidated-non-incremental]              |
                                                        v
                                            rebase active overlays & increment serverGeneration
```

### Invariants Preserved
- **Clean read/overlay separation:** `applyDelta` receives `baseData`, never overlay-mutated `data`, so optimistic pending entries are never accidentally baked into durable snapshots.
- **In-flight fetch safety:** Because `setBaseData` increments `serverGeneration`, an older `refresh()` HTTP call that resolves after a push delta arrived discards its stale payload cleanly instead of rolling the stream backward.
- **Coalesced gap recovery:** Multiple out-of-order frames trigger `resource.invalidate()`, which already fences `serverGeneration` and coalesces overlapping reloads into one trailing fetch.

## Security and data

- Authentication, authorization, cookies, origin validation, wire framing (`PROTOCOL.md`), and server state storage do not change.
- Persistence honors existing `ownerKey` namespacing and `purgeOwner(ownerKey)` cleanup on session termination.
- Untrusted push inputs cannot bypass revision checks: non-integer, negative, or `> Number.MAX_SAFE_INTEGER` revisions are rejected before mutating `baseData`.
- Setting `shouldPersist` default to `false` avoids writing sensitive or high-churn transient partial stream chunks repeatedly to IndexedDB until the stream settles or checkpoints.

## Acceptance criteria

1. **Snapshot-commit activation:** Committing an authoritative snapshot to a fresh `SyncedResource` via `setBaseData(data, { activate: true })` or `settleOptimistic(id, data, { activate: true })` invokes `options.activate` exactly once, flips `snapshot.activated` to `true`, and allows subsequent `invalidate()` / `refresh()` calls without prior `ensure()`, while resetting cleanly on `reset()` or owner change.
2. **Idempotent replay suppression:** Delivering duplicate or older events (`eventRevision <= currentRevision`) returns `'ignored-stale'`, makes zero state changes, triggers zero listener notifications, and makes zero storage writes.
3. **Contiguous streaming + overlay rebase:** Delivering contiguous deltas (`currentRevision + 1`) updates `baseData` sequentially while preserving any stacked optimistic overlays on `snapshot.data`.
4. **In-flight read fencing:** When a slow `refresh()` starts at `revision = N` and a contiguous delta (`N + 1`) commits before `refresh()` resolves, the stale `refresh()` result is discarded so the stream does not regress to `N`.
5. **Gap, epoch, and non-incremental recovery:** Delivering `eventRevision > currentRevision + 1`, an epoch mismatch, or an `applyDelta` returning `null` invokes `resource.invalidate()` once per gap/transition and returns the corresponding invalidation outcome.
6. **Storage write gating:** When `shouldPersist` returns `false` on intermediate stream deltas and `true` on completion, IndexedDB / `SyncStorageAdapter.writeRecord` is written only when `shouldPersist` returns `true` (or on authoritative reload), with zero writes on intermediate chunks.
7. **Consumer isolation & browser safety:** `src/sync/` compiles cleanly with strict TypeScript under browser-only lib rules (`package-contract.unit.spec.ts` passes with zero forbidden imports or consumer references).

## Risks and recovery

- **Repeated gap invalidations on noisy networks:** `SyncedResource.invalidate()` coalesces queued refreshes while a read is active, bounding network requests to at most one in-flight + one trailing reload regardless of gap burst size.
- **Exception thrown by consumer `applyDelta`:** Reconciler implementation should catch synchronous errors from `applyDelta`, forward them to `options.onError` if provided or allow caller handling after safely calling `resource.invalidate()`, preventing half-applied base mutations.
- **Backward compatibility:** All new fields (`activated`, options parameters, `activate()`) are additive or optional; existing callers of `createSyncedResource`, `setBaseData`, and `settleOptimistic` retain identical behavior when options are omitted.

## Execution checklist

- [ ] Extend `SyncedResourceSnapshot`, `SyncedResource`, `SettleOptimisticOptions`, and delta reconciler contracts in [`typeferry-ts/src/sync/contracts.ts`](../typeferry-ts/src/sync/contracts.ts).
- [ ] Implement `activate()`, `activated`, and `{ activate }` options on `setBaseData` / `settleOptimistic` in [`typeferry-ts/src/sync/resource.ts`](../typeferry-ts/src/sync/resource.ts).
- [ ] Implement `createOrderedDeltaReconciler` in `typeferry-ts/src/sync/delta-reconciler.ts` and export it from [`typeferry-ts/src/sync/index.ts`](../typeferry-ts/src/sync/index.ts).
- [ ] Add unit tests in `typeferry-ts/src/sync/resource.unit.spec.ts`, `typeferry-ts/src/sync/delta-reconciler.unit.spec.ts`, and `typeferry-ts/src/react/hooks/use-synced-resource.unit.spec.tsx`.
- [ ] Add browser integration test coverage in `typeferry-ts/src/sync/sync.browser.spec.ts` covering IndexedDB persistence gating and overlay rebase under streaming.
- [ ] Update [`docs/typescript/client.md`](../docs/typescript/client.md), [`typeferry-ts/README.md`](../typeferry-ts/README.md), and [`skills/typeferry/SKILL.md`](../skills/typeferry/SKILL.md) with ordered-stream reconciliation examples.
- [ ] Run full verification gates (`npm run typecheck`, ESLint, `npm run test:unit`, `npm run test:browser`, `package-contract.unit.spec.ts`, and `npm run build`).

## Verification results

- **Executed during spec authoring:**
  - Read [`typeferry-ts/src/sync/contracts.ts`](../typeferry-ts/src/sync/contracts.ts), [`typeferry-ts/src/sync/resource.ts`](../typeferry-ts/src/sync/resource.ts), [`typeferry-ts/src/sync/index.ts`](../typeferry-ts/src/sync/index.ts), and Companion [`specs/2026-12-13-local-first-sync-and-optimistic-ui.md`](2026-12-13-local-first-sync-and-optimistic-ui.md) to verify existing types, `activate` call sites, and naming conventions.
  - Verified all relative document and test links resolve within `/Users/leonardo/Repositories/typeferry`.
- **Planned (pending spec approval and implementation):**
  - `npm --prefix typeferry-ts run typecheck`
  - `npm --prefix typeferry-ts run lint`
  - `npm --prefix typeferry-ts run test:unit` (including `package-contract.unit.spec.ts`)
  - `npm --prefix typeferry-ts run test:browser`
  - `npm --prefix typeferry-ts run build`
