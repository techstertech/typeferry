# WorkOS Authentication, RBAC, and Revocation

TypeFerry ships an optional WorkOS BFF (Backend for Frontend) plugin across three subpaths:

- `typeferry/workos/server` — Hono sealed-cookie auth routes, WebSocket handshake auth, RBAC (Role-Based Access Control) decorators and middleware, organization channel/event guards, and signed webhook revocation.
- `typeferry/workos/react` — `<WorkOSProvider>`, `useWorkOSSession()`, and `useWorkOSPermissions()` (browser-safe, zero Node imports).
- `typeferry/workos/testing` — `createFakeWorkOS()` stateful in-process test double (zero `@workos-inc/node` dependency).

No JWT (JSON Web Token) enters browser JavaScript, `localStorage`, or WebSocket `?token=` URLs.

## Install

Install the optional WorkOS Node SDK alongside `typeferry`:

```sh
npm install @workos-inc/node
```

Applications that do not import `typeferry/workos/server` do not need `@workos-inc/node`.

## Configure the server

Create the plugin before constructing `Server` so `workos.wsOptions` disables query-string tokens and installs cookie-based handshake authentication. Always call `workos.attach(server)` **before** `server.static(..., true)` so the SPA catch-all does not intercept `/oauth/workos/*`.

```ts
import { WorkOS } from '@workos-inc/node'
import { Server } from 'typeferry/server'
import { createWorkOSPlugin } from 'typeferry/workos/server'

function requiredEnv(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`Missing ${name}`)
  return value
}

const clientId = requiredEnv('WORKOS_CLIENT_ID')
const workosSdk = new WorkOS(requiredEnv('WORKOS_API_KEY'), { clientId })

const workos = createWorkOSPlugin({
  workos: workosSdk,
  clientId,
  redirectUri: 'https://app.example.com/oauth/workos/callback',
  cookiePassword: requiredEnv('WORKOS_COOKIE_PASSWORD'), // >= 32 characters
  allowedOrigins: ['https://app.example.com'],
  orgChannelAuthorization: true,
  webhooks: {
    secret: requiredEnv('WORKOS_WEBHOOK_SECRET'),
    onRevocation: async event => {
      // Optional: publish to Redis in multi-instance deployments so peer
      // instances call workos.evictSession / workos.evictOrganizationMember.
    },
  },
})

const server = new Server({
  port: 8002,
  origins: ['https://app.example.com'],
  ws: workos.wsOptions,
})

workos.attach(server)
// Register RPC namespaces and events here.
// Mount SPA static catch-all AFTER workos.attach(server).
```

### Mounted BFF routes

By default, `workos.attach(server)` mounts routes under `/oauth/workos`, which `typeferry develop` proxies automatically to the backend:

| Route | Method | Purpose |
| --- | --- | --- |
| `/oauth/workos/login` | `GET` | Issues signed `HttpOnly` CSRF state cookie and redirects to WorkOS AuthKit. |
| `/oauth/workos/callback` | `GET` | Verifies state, exchanges authorization code, sets `wos-session` cookie, redirects to validated `returnTo`. |
| `/oauth/workos/session` | `GET` | Returns `{ authenticated, session }` (`WorkOSPublicSession`, never raw tokens) and rotates expired cookies. |
| `/oauth/workos/refresh` | `POST` | Origin-checked single-flight session refresh; emits rotated `Set-Cookie`. |
| `/oauth/workos/switch-organization` | `POST` | Origin-checked organization switch (`{ organizationId }`); emits rotated `Set-Cookie`. |
| `/oauth/workos/logout` | `POST` | Origin-checked logout; revokes session, evicts local WebSockets, clears `wos-session`, returns `{ logoutUrl }`. |
| `/oauth/workos/webhook` | `POST` | Signature-verified (`workos-signature`) webhook endpoint when `webhooks` is configured (no browser `Origin` required). |
| `/oauth/workos/native/login` | `GET` | PKCE (`S256`) authorization redirect for allowlisted native app schemes when `native` is configured. |
| `/oauth/workos/native/exchange` | `POST` | Originless-safe PKCE + API-key code exchange setting `wos-session` and returning `WorkOSSessionEnvelope`. |
| `/oauth/workos/ws-ticket` | `POST` | Issues a 30-second, single-use WebSocket handshake ticket bound to the `wos-session` cookie. |

WebSocket upgrades run `session.authenticate()` (or single-use `?ticket=` validation) only and never call `session.refresh()` so single-use refresh tokens cannot be lost during upgrades.

## Local principal resolution (`resolveLocalUser`)

Applications that key database collections by their own internal user ID (such as MongoDB `ObjectId`s) can map the WorkOS user onto `ClientNode.userId` via `resolveLocalUser`:

```ts
const workos = createWorkOSPlugin({
  // ...
  async resolveLocalUser(ctx) {
    const user = await findLocalUserByWorkOSId(ctx.workosUserId)
    return user ? { _id: String(user._id), plan: user.plan } : false
  },
})
```

- `client.userId` and `client.context.user` hold the resolved local principal, while `ctx.workosUser` and `ctx.workosUserId` stay immutable for RBAC decorators and webhook eviction.
- `WorkOSPublicSession` exposes only `localUserId` alongside `user` (`WorkOSUser`) so server-only fields are never leaked to browser JavaScript.

## Native Capacitor / iOS BFF authentication

Enable `native` on `createWorkOSPlugin(...)` and `<WorkOSProvider>`:

```ts
const workos = createWorkOSPlugin({
  // ...
  native: {
    redirectUris: ['com.example.app://auth/callback'],
    wsTicketTtlMs: 30_000,
    wsTicketStore: new RedisWorkOSWebSocketTicketStore(redisClient),
  },
})
```

```tsx
<WorkOSProvider
  native={{
    redirectUri: 'com.example.app://auth/callback',
    authenticate: opts => TypeFerryNative.authenticate(opts),
    clearNativeSession: () => TypeFerryNative.clearSession(),
  }}
>
  {children}
</WorkOSProvider>
```

`<WorkOSProvider>` automatically reuses `ClientOptions.backend.httpOrigin` and `ClientOptions.httpFetch`, drives `ASWebAuthenticationSession` via PKCE S256, and fetches a fresh single-use `?ticket=` before opening or reconnecting WebSockets.

## HTTP route helpers (`resolveRequestSession`, `isSessionRevoked`)

Custom non-RPC Hono endpoints can resolve `wos-session` cookies and check revocation status through the plugin handle:

```ts
const resolved = await workos.resolveRequestSession(c.req.raw, resWriter, {
  allowRefresh: true,
})
if (!resolved.authenticated || !resolved.context) {
  return c.text('Unauthorized', 401)
}
const revoked = await workos.isSessionRevoked(resolved.context.sessionId)
```

## Three-layer enterprise authorization

WorkOS RBAC covers organization membership (Layer 1) and coarse role/permission claims (Layer 2). Stack your own `@Use(...)` middleware beneath `@RequirePermission(...)` for resource ownership such as property, building, or unit access (Layer 3):

```ts
import { z } from 'zod'
import type { ClientNode } from 'typeferry/server'
import { Method, Namespace, Schema, Use } from 'typeferry/server/decorators'
import {
  RequireOrg,
  RequirePermission,
  getCurrentWorkOSContext,
} from 'typeferry/workos/server'

@Namespace('leases')
export class LeaseMethods {
  @Method()
  @RequireOrg()
  @Schema(z.object({ propertyId: z.string().min(1), leaseId: z.string().min(1) }))
  @RequirePermission('leases:write')
  @Use(requirePropertyAccess())
  async update(
    _client: ClientNode,
    params: { propertyId: string; leaseId: string },
  ) {
    const auth = getCurrentWorkOSContext()
    return { updatedBy: auth?.user.id, orgId: auth?.organizationId, ...params }
  }
}
```

- `@RequireOrg()`, `@RequireRole(...)`, and `@RequirePermission(...)` automatically mark the method `protected: true` and still verify `client.authenticated` at runtime even if accidentally paired with `@Public()`.
- Internal `server.call(...)` calls (`node.isServer === true`) fail closed by default unless `{ allowServerCalls: true }` is set explicitly.
- Keep WorkOS permissions coarse-grained so `wos-session` stays well within browser cookie size limits (~4 KiB).

## Multi-tenant channels, events, and webhook revocation

- Pass `orgChannelAuthorization: true` (or configure `createOrgChannelAuthorizer(...)`) to enforce `org:<organizationId>` channel isolation.
- Guard sensitive realtime events with `requireEventOrg()`, `requireEventRole(...)`, or `requireEventPermission(...)`, and enable `revalidateOnDelivery: true` on sensitive events.
- When `session.revoked`, `organization_membership.deleted`, or `organization_membership.updated` arrives at `/oauth/workos/webhook`, the plugin updates `WorkOSRevocationStore` **before** closing active WebSockets so `ClientSocket`'s automatic reconnect cannot reuse an unexpired JWT.
- For multi-instance deployments, pass `RedisWorkOSRevocationStore`, `RedisWorkOSWebSocketTicketStore` (both compatible with `normalizeWorkOSRedisUrl` for `valkey://`/`valkeys://`), and `clusterRevocation: { pub, sub, signingSecret }` so webhook and logout evictions propagate across all Node instances over Redis pub/sub automatically.

## React integration

Mount `<WorkOSProvider>` inside `<ClientProvider>`:

```tsx
import { ClientProvider } from 'typeferry/react'
import {
  WorkOSProvider,
  useWorkOSPermissions,
  useWorkOSSession,
} from 'typeferry/workos/react'

export function AppRoot({ children }: { children: React.ReactNode }) {
  return (
    <ClientProvider clientOptions={{ host: window.location.hostname }}>
      <WorkOSProvider>{children}</WorkOSProvider>
    </ClientProvider>
  )
}
```

- Always sign out with `useWorkOSSession().logout()`, not `client.logout()`. TypeFerry's WebSocket `rpc:logout` cannot clear `HttpOnly` cookies.
- `switchOrganization(orgId)` rotates the cookie over HTTP, reconnects the WebSocket via `client.setContextAndReInit({})`, and syncs across browser tabs.
- `useWorkOSPermissions()` is a UI helper only; the TypeFerry server enforces every RPC and subscription check.

## Testing

### Fast deterministic tests (`typeferry/workos/testing`)

Use `createFakeWorkOS()` to test RBAC, organization switching, single-flight refresh, and signed webhook revocation over real TypeFerry HTTP and WebSocket transports without reaching WorkOS and no `@workos-inc/node` dependency:

```ts
import { createWorkOSPlugin } from 'typeferry/workos/server'
import { createFakeWorkOS } from 'typeferry/workos/testing'

const fake = createFakeWorkOS()
fake.seedUser({ id: 'user_1', email: 'pm@acme.example' })
fake.setMembership({
  userId: 'user_1',
  organizationId: 'org_acme',
  role: 'property_manager',
  permissions: ['leases:write'],
})
```

### Local development and E2E testing (`@workos/emulate`)

For full local AuthKit sign-in screens and Playwright E2E suites without a cloud WorkOS environment, run WorkOS's official open-source emulator (`@workos/emulate`):

```sh
npx @workos/emulate --port 4100 --interactive
```

Point your `WorkOS` SDK at the local emulator:

```ts
import { WorkOS } from '@workos-inc/node'

const workosSdk = new WorkOS('sk_test_default', {
  apiHostname: '127.0.0.1',
  port: 4100,
  https: false,
  clientId: 'client_local_dev',
})
```
