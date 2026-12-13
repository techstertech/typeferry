# Authentication

TypeFerry separates authentication from transport: the server resolves application identity, protected methods require it, and authorization remains application code.

## Configure the server

```ts
// server/auth.ts
import type { Server } from 'typeferry/server'

const DEVELOPMENT_TOKEN = 'replace-this-development-token'

export function configureAuth(server: Server): void {
  server.setAuth({
    auth(context) {
      if (context.token !== DEVELOPMENT_TOKEN) return null

      return { user: { _id: 'local-user' } }
    },
    async logIn(input: unknown) {
      if (
        typeof input !== 'object' ||
        input === null ||
        !('token' in input) ||
        input.token !== DEVELOPMENT_TOKEN
      ) {
        return null
      }

      return { token: DEVELOPMENT_TOKEN }
    },
  })
}
```

This fixed token is suitable only for a local example. In production, verify a short-lived credential using an application-owned identity provider, rotate signing keys, rate-limit login, and return no identity on malformed, expired, or unverifiable input. Authentication errors and timeouts must fail closed.

Add `token` to `allowedContextKeys` on the server and provide it through the client's `initialContext` only when this context-token model fits the application. Prefer secure, HTTP-only cookies where the deployment and auth helpers support them; never log secrets or place sensitive credentials in URLs.

## Protect and authorize

Use `@Protected()` to reject anonymous calls. Inside each protected method, verify tenant, role, and resource ownership using the authenticated `ClientNode`; being logged in does not imply access to every object.

The `typeferry/auth`, `typeferry/auth/client`, and `typeferry/auth/server` entry points provide JWT, session, cookie, device, native PKCE handoff (`registerNativeAuthRoutes`, `createNativeAuthRoutes`), Apple App Site Association (`registerAppleAppSiteAssociationRoute`, `createAppleAppSiteAssociationRoute`), WebSocket authentication/revocation (`createWebSocketAuthenticator`), RPC session admission (`createSessionDispatchGate`, `publishVerifiedSession`), coalesced socket recovery (`createCoalescingExecutor`, `reauthenticateSession`), and cookie restore eligibility (`createSessionRestoreHint`, `attemptSessionRestore`) primitives. Server WebAuthn Relying Party configuration and ceremony verification live under `typeferry/auth/server/webauthn` (`resolveWebAuthnConfig`, `createWebAuthnHandlers`, and credential Zod schemas backed by application-owned single-use challenge and credential stores). OAuth integrations are split into `typeferry/auth/server/oauth` and `typeferry/auth/client/oauth`. Treat OAuth state, redirect allowlists, PKCE, WebAuthn challenges/counters, cookie flags, and provider secrets as part of the application's security boundary.

For enterprise B2B authentication, organization-scoped RBAC, and webhook-driven WebSocket revocation backed by WorkOS AuthKit sealed cookies, use the optional WorkOS plugin documented in [WorkOS authentication and RBAC](workos.md).

The template shows the integration seam in [`server/index.ts`](../../template/server/index.ts), not a production identity system.
