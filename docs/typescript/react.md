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
render.

## Fetch method state

```tsx
import { useMethod } from 'typeferry/react'

function Greeting(): React.JSX.Element {
  const greeting = useMethod({
    method: 'greeting.hello',
    params: { name: 'Ada' },
    defaultValue: '' as string,
  })

  if (greeting.loading) return <p>Loading…</p>
  if (greeting.error) return <p role="alert">Request failed</p>

  return <p>{greeting.result}</p>
}
```

`useMethod` also supports lazy calls, debouncing, cache controls, HTTP calls, authentication gating, and event-driven refresh. Treat its result as server-authoritative state.

Use `useRemoteEvent` for an explicit event callback and `useSubscribe` when subscription lifecycle should follow component lifecycle. The template's [`messages` UI](../../template/client/) demonstrates mutation followed by private-channel invalidation and refetch.

Connection state includes reconnecting as well as online, offline, and connecting states; interfaces should avoid presenting a reconnect as a completed logout.
