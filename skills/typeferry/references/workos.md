# WorkOS organization access

Use `typeferry/workos/server` for `createWorkOSPlugin`, `@RequireOrg` and
`@RequirePermission`. Scope queries to the verified organization. Keep
sealed session material on the server. Treat `typeferry/workos/react`
permission checks as display logic.

Use `createFakeWorkOS` from `typeferry/workos/testing` for deterministic
tests. Cover wrong organization, missing permission and revocation.
