# React Integration

The React adapter provides a client context plus hooks for RPC state, subscriptions, remote events, and connection status.

## Provide one client

```tsx
// client/app.tsx
import { ClientProvider } from 'typeferry/react'

export function App(): React.JSX.Element {
  return (
    <ClientProvider>
      <Greeting />
    </ClientProvider>
  )
}
```

In a browser, omitting `backend`, `host`, `port`, and `secure` connects
automatically to `window.location.origin` (both in `typeferry develop` via the
built-in dev proxy and in production single-origin deployments such as Render).
Pass `clientOptions={{ backend: 'https://api.example.com' }}` when the backend
is hosted on a different origin. You can pass `clientInstance` instead when the
application owns client construction. Do not create a new instance on every
render. `ClientProvider` defers socket teardown via microtask across synchronous
React `<StrictMode>` remounts so StrictMode trees keep a single active client
and close cleanly on real unmounts.

Use `useTokenRefresh()` inside `<ClientProvider>` to keep token-expiry refresh,
visibility wake refresh, and fresh-token socket reauthentication active across
transient unauthenticated reconnect windows (pass `{ client, enabled: false }`
when explicit gating is needed).

For WebAuthn and native iOS passkeys, `typeferry/react` also exports
`usePasskeySupport()`, `usePasskeyAuthentication()`, and
`usePasskeyRegistration()`, which delegate ceremonies to `typeferry/native`
(lazily loading web or Capacitor bridges per target) and reset state cleanly on
user cancellation.

## Fetch method state

Use the [server example](server-rpc.md#define-a-public-method) and add this component to the same file as `App`. Pass your server API type and method path to `useMethod<Api, Path>` to infer `params`, `defaultValue`, `parse`, and `result`:

```tsx
import { useMethod } from 'typeferry/react'
import type { GreetingApi } from '../server/methods/greeting'

function Greeting(): React.JSX.Element {
  const greeting = useMethod<GreetingApi, 'greeting.hello'>({
    method: 'greeting.hello',
    params: { name: 'Ada' },
    defaultValue: '',
  })

  if (greeting.loading) return <p>Loading…</p>
  if (greeting.error) return <p role="alert">Request failed</p>

  return <p>{greeting.result}</p>
}
```

Use `useRpc<Api>()` when a component only needs to call RPC methods (`rpc.greeting.hello(...)`) without accessing lower-level client lifecycle controls (`useClient<Api>()`). Untyped `useMethod({ method: 'greeting.hello', ... })` and `useMethod<TParams, TResult>({ ... })` calls continue to work without an API schema type.

`useMethod` also supports lazy calls, debouncing, cache controls, HTTP calls, authentication gating, and event-driven refresh. Treat its result as server-authoritative state.

Use `useRemoteEvent` for an explicit event callback and `useSubscribe` when subscription lifecycle should follow component lifecycle. The template's [`messages` UI](../../template/client/) demonstrates mutation followed by private-channel invalidation and refetch.

Connection state includes reconnecting as well as online, offline, and connecting states; interfaces should avoid presenting a reconnect as a completed logout.

## Local-first resources and optimistic mutations

For instant cached rendering and optimistic mutations backed by `typeferry/sync`, use:

- `useSyncedResource(resource, { hydrate, ensure })` — hydrates cached data via `useSyncExternalStore` before running background `ensure()` revalidation.
- `useSyncOutbox(outbox)` — observes pending, in-flight, and failed mutation counts alongside online reachability.
- `useOptimisticMutation(outbox, definition)` — exposes `{ mutate, pending, error, reset }` for invoking policy-aware optimistic mutations.
