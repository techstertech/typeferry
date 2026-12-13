# React components and hooks

Use `ClientProvider` from `typeferry/react` at a stable ancestor. Reuse the
existing provider. Inside a component, call `useClient<MessageApi>()` at the
top level and guard client availability before a call. For protected reads
also check `useAuth().authenticated`. Distinguish loading, empty and error states.

For `useRemoteEvent(options, callback, dependencies)`, keep dependencies
current. Scope the channel and set `active` only when ready. Ignore results
from a previous identity after sign-out. Verify in a real browser.

For local-first caches and optimistic UI backed by `typeferry/sync`, use
`useSyncedResource`, `useSyncOutbox`, and `useOptimisticMutation`, and pair them
with `purgeOwner(ownerKey)` cleanup on sign-out.
