# TypeScript Client

The core client works independently of React and can use WebSocket or HTTP calls against a TypeFerry server.

```ts
// client/typeferry.ts
import { Client } from 'typeferry/client'

// In a browser served from the same origin (including `typeferry develop` and
// single-service deployments like Render), omit host/port/backend to connect
// automatically to `window.location.origin` (HTTPS -> WSS, HTTP -> WS).
export const client = new Client()
```

For a separately hosted API origin, pass `backend` as an HTTP(S) origin string
(TypeFerry infers the matching `ws://` or `wss://` origin automatically) or as
`{ httpOrigin, webSocketOrigin? }` when HTTP and WebSocket live on different
hosts:

```ts
export const crossOriginClient = new Client({
  backend: 'https://api.example.com',
})
```

In Node.js or SSR where `window` is unavailable, pass `backend` or explicit
`host`, `port`, and `secure` options. Only context keys allowed by the server
are accepted. Never place long-lived credentials in source code or a WebSocket
URL.

## Call a method

Start with the [server example](server-rpc.md#define-a-public-method). Pass your inferred server API type (from `InferNamespace<...>`) to `Client<Api>` to get typed property access on `client.rpc` as well as compile-time path, parameter, and return-type inference on `client.call(...)` and `client.void(...)`:

```ts
import { Client } from 'typeferry/client'
import type { GreetingApi } from '../server/methods/greeting'

const typedClient = new Client<GreetingApi>()

const greeting = await typedClient.rpc.greeting.hello({ name: 'Ada' })
//    ^? string

const sameGreeting = await typedClient.call('greeting.hello', { name: 'Ada' })
//    ^? string

await typedClient.void('greeting.hello', { name: 'Ada' })
```

`client.m` remains available as a deprecated alias for `client.rpc`.

Untyped `Client` instances (`new Client()`) fall back to explicit generic parameters or raw string method names:

```ts
interface GreetingInput {
  name: string
}

const result = await client.call<GreetingInput, string>(
  'greeting.hello',
  { name: 'Ada' },
)
```

Use `client.void(...)` when no result is needed. Call options can select HTTP behavior, caching, and other per-call controls; keep transport selection at the application boundary instead of duplicating method names.

## Optional request admission

`ClientOptions.beforeDispatch` lets the application await its existing recovery
operation before an RPC captures credentials or chooses a transport. The hook
receives `{ client, method, kind, deadline, signal }`; `kind` is `call` or `void`,
`deadline` is an absolute `Date.now()` timestamp, and `signal` is cancelled by the
request timeout, caller cancellation, or client close. Return
`{ signal: sessionSignal }` to bind dispatch and result delivery to the captured
application session. Reject pending admission when that session ends.

Admit public and recovery control methods immediately so they cannot wait on
recovery that needs those same methods. TypeFerry does not infer application auth
policy. Admission may run again if credentials change while it waits, or before
an explicitly configured transport retry. Rechecks keep the original deadline
and session cancellation boundaries; they do not send or replay requests.

With the hook configured, admission, initialization, HTTP fallback, and response
waiting share the caller's `timeout` budget (20 seconds by default). The optional
`CallOptions.signal` also enables bounded cancellation for an individual call
without configuring a hook. Aborted unsent work never dispatches later. Cancelling
a sent request only rejects local completion; it cannot undo server effects.
Default RPC retries remain zero; request retries only when the method is safe to
repeat. Arbitrary `Client.fetch()` and direct application HTTP calls are outside
this RPC admission boundary.

Admission and native HTTP cancellation use abort events and tolerate older
WebViews without `AbortSignal.reason` or `throwIfAborted`; newer static
`AbortSignal.any` and `AbortSignal.timeout` helpers are not required.

Clients without admission or a caller signal retain their existing lifecycle.
Token refresh also refuses to publish credentials or clear a newer session when
the client context changes while its refresh response is outstanding.

## Lifecycle

Create one client per browser application unless isolation is intentional. Observe its connection state, handle rejected promises, and close application-owned clients during teardown. In-flight RPC calls rejected because the socket closes or is retired throw `ConnectionLostError`; check `isTransportError(error)` from `typeferry/client` or `typeferry/utils` to distinguish transport disconnections from application errors. For React UI state, prefer the [React hooks](react.md), which reuse this client rather than replacing it. Other UI frameworks can integrate directly with the framework-agnostic client lifecycle.

## Local-first sync and optimistic mutations

Import `typeferry/sync` for browser-safe local-first read caching and optimistic mutations:

- `createIndexedDbSyncStorage()` (with automatic fallback to `createMemorySyncStorage()`) persists owner-partitioned snapshots and durable outbox entries via `typeferry/ejson`, evicts stale or schema-mismatched records, emits optional cross-tab `BroadcastChannel` updates, and integrates with `OfflineAccessStore.flushPendingCleanups` through `purgeOwner(ownerKey)`.
- `createSyncedResource()` separates authoritative `baseData` from stacked optimistic patches (`optimisticPatch`), rebases pending patches when fresh server snapshots arrive, distinguishes fencing `invalidate()` from trailing `queueRefresh()`, fences slow cache hydration against newer server reads, and supports explicit lifecycle activation (`resource.activate()` or `{ activate: true }` on `setBaseData` and `settleOptimistic`) when committing snapshots created via mutations.
- `createOrderedDeltaReconciler()` reconciles ordered streaming push events over a `SyncedResource`: suppresses duplicate or stale revisions, applies contiguous (`+1`) deltas while rebasing pending optimistic patches, gates IndexedDB persistence per delta via `shouldPersist` (defaulting to `false` during hot streams), and calls `resource.invalidate()` whenever sequence gaps, epoch changes, or non-incremental updates occur.
- `createMutationOutbox()` enforces explicit per-mutation `offlinePolicy` (`'queue-durable'`, `'retry-in-memory'`, or `'online-only'`), generates CSPRNG `idempotencyKey` values, drains per-`queueKey` lanes FIFO, and rolls back overlays automatically on terminal failure.

For live updates, see [events and channels](events-and-channels.md). For identity context and reconnection behavior, see [authentication](authentication.md).
