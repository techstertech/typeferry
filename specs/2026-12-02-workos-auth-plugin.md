---
status: shipped
project: typeferry
project-root: /Users/leonardo/Repositories/typeferry
created: 2026-12-02
updated: 2026-12-02
owner: typescript-runtime
decision:
supersedes:
superseded-by:
implementation:
  commits:
    - 793b8b3
    - afdcdf4
    - 8d095ed
    - 79a98ab
    - 7bba851
    - 753cecd
    - 935c758
    - 1ee9171
    - 9b3e45f
  pull-request:
---

# Optional WorkOS BFF Authentication, RBAC, and Revocation Plugin

## Outcome

TypeScript TypeFerry applications can opt into WorkOS AuthKit authentication,
organization-scoped RBAC (Role-Based Access Control), multi-tenant channel and
event guards, and immediate webhook-driven WebSocket revocation by importing
`typeferry/workos/server` and `typeferry/workos/react`, with deterministic
in-process testing via `typeferry/workos/testing` (`createFakeWorkOS()`). No JWT
(JSON Web Token) enters browser JavaScript, `localStorage`, or WebSocket
`?token=` query strings. Applications that do not import these subpaths incur
zero WorkOS runtime dependencies and zero wire or behavioral changes.

## Problem and evidence

TypeFerry separates transport mechanics from identity policy. The current
TypeScript runtime already exposes every low-level seam needed for enterprise
authentication:

- `server.setAuth({ auth, logIn })` and `server.app` (Hono) in
  `typeferry-ts/src/server/server.ts`.
- `WebSocketTransportOptions.allowQueryToken` and `handshakeAuthenticator` in
  `typeferry-ts/src/server/transports/websocket-transport.ts` and
  `typeferry-ts/src/server/transports/ws-shared.ts`.
- `ClientHttp` sending `credentials: 'include'` on `/__h` in
  `typeferry-ts/src/client/client-http.ts`.
- Composable `@Protected()` and `@Use(...)` decorators in
  `typeferry-ts/src/server/decorators/protected.ts` and
  `typeferry-ts/src/server/decorators/use.ts`, with ambient execution context in
  `typeferry-ts/src/server/typeferry-async-local-storage.ts`.
- `server.setChannelAuthorization(...)`, `EventOptions.shouldSubscribe`, and
  `EventOptions.revalidateOnDelivery` in `typeferry-ts/src/server/server.ts` and
  `typeferry-ts/src/server/event.ts`.
- `server.getClientsByUserId(...)` and `server.disconnectUser(...)` in
  `typeferry-ts/src/server/server.ts`.
- Automatic `/oauth` dev-server proxying in `typeferry develop`
  (`typeferry-ts/src/application/config.ts`).

However, wiring WorkOS into an enterprise application (such as a multi-tenant
Property Management System) by hand is error-prone across four recurring
failure modes:

1. **WebSocket single-use refresh rotation**: WorkOS refresh tokens rotate on
   use. Calling `session.refresh()` inside a WebSocket upgrade handshake cannot
   persist a rotated `Set-Cookie` header and permanently invalidates the
   browser's `wos-session` cookie.
2. **Stale RBAC claims on long-lived sockets**: TypeFerry authenticates a
   WebSocket once at upgrade and retains `ClientNode.context` until disconnect.
   Admin role downgrades, organization removals, or SCIM offboarding in WorkOS
   must evict or revalidate open sockets immediately.
3. **Auth route hardening**: Custom login, callback, refresh, org-switch, and
   logout routes require signed CSRF state, strict `returnTo` open-redirect
   validation, Origin enforcement on state-changing `POST` endpoints, `no-store`
   caching, and symmetric cookie clearing (`decisions/2026-08-22-application-readiness-and-cookie-policy.md`).
4. **Duplicated tenant and RBAC boilerplate**: Every application otherwise
   re-implements org channel prefixing, permission decorators, and signed
   webhook eviction.

### Material uncertainty to verify before implementation

- `@workos-inc/node` is currently at major version `12.x` (`12.4.1` observed).
  Before coding, inspect the exact installed `@workos-inc/node` TypeScript
  declarations for `userManagement.getAuthorizationUrl`,
  `userManagement.authenticateWithCode`, `userManagement.loadSealedSession`,
  `session.authenticate`, `session.refresh`, `session.getLogoutUrl`, and
  `webhooks.constructEvent` (specifically whether `constructEvent` accepts a
  raw payload string or a parsed JSON object in v12).
- Also verify how JWT `iat` (issued-at timestamp) is obtained from
  `session.authenticate()` (either directly from the result or decoded from its
  verified `accessToken`) for organization-membership staleness comparison.

## Scope and non-goals

### In scope

- Optional package subpaths in `typeferry-ts/package.json`:
  - `typeferry/workos/server`
  - `typeferry/workos/react`
  - `typeferry/workos/testing`
- Optional peer dependency `@workos-inc/node` in `typeferry-ts/package.json`
  (`peerDependenciesMeta["@workos-inc/node"].optional = true`), plus matching
  `devDependency` for typechecking and tests.
- Hono BFF (Backend for Frontend) sealed-cookie (`wos-session`) authentication
  for HTTP RPC (`/__h`) and WebSocket upgrade (`allowQueryToken: false` +
  `handshakeAuthenticator`).
- Mounted Hono routes under configurable `routePrefix` (default
  `/oauth/workos`):
  - `GET /login`
  - `GET /callback`
  - `GET /session`
  - `POST /refresh`
  - `POST /switch-organization`
  - `POST /logout`
  - `POST /webhook` (optional, enabled when `webhooks` is configured)
- Typed `WorkOSAuthContext` installed on `ClientNode.context`, plus
  `getWorkOSContext(client)` and `getCurrentWorkOSContext()`.
- RBAC method decorators and middleware: `@RequireOrg()`, `@RequireRole(...)`,
  `@RequirePermission(...)`, `requireOrg()`, `requireRole(...)`,
  `requirePermission(...)`.
- Multi-tenant channel and event authorization helpers:
  `createOrgChannelAuthorizer(...)`, `requireEventOrg(...)`,
  `requireEventRole(...)`, `requireEventPermission(...)`.
- Signed WorkOS webhook handler supporting `session.revoked`,
  `organization_membership.deleted`, and `organization_membership.updated`,
  with local socket eviction, idempotency hook, and multi-instance cluster
  fan-out hook.
- Thin React integration (`typeferry/workos/react`): `<WorkOSProvider>`,
  `useWorkOSSession()`, `useWorkOSPermissions()`, pre-reconnect cookie refresh
  via `client.visibilityManager.onBeforeReconnect`, org-switch socket
  re-initialization via `client.setContextAndReInit({})`, and cross-tab sync.
- Three-tier verification architecture:
  - Tier 1: Vitest unit and jsdom React tests.
  - Tier 2: Real TypeFerry `Server` + `Client` integration tests using
    `createFakeWorkOS()` from `typeferry/workos/testing`.
  - Tier 3: Real `@workos-inc/node` SDK integration tests against an ephemeral
    local `RS256` HTTP WorkOS harness (zero extra npm dependencies, zero
    external network).
- Consumer documentation at `docs/typescript/workos.md` (including `@workos/emulate`
  guidance for consumer local development and Playwright E2E suites), linked
  from `docs/typescript/authentication.md` and `docs/README.md`.

### Non-goals

- Client-managed SPA (Single-Page Application) bearer-token / JWKS mode
  (`@workos-inc/authkit-react` and `?token=` query transport).
- `WorkOSOAuthProvider` bridging into TypeFerry's `HS256` `SessionManager`.
- Native iOS / Capacitor PKCE handoff (`NativeAuthHandoff` integration).
- Resource-level or property/building ownership models (WorkOS FGA or
  domain-specific entity ACLs); applications stack domain `@Use(...)` checks
  below `@RequirePermission(...)`.
- Wire protocol changes in `PROTOCOL.md` or cross-language server parity in
  `typeferry-py`, `typeferry-rs`, or `typeferry-go`.
- Breaking changes to `Server`, `Client`, `ClientNode`, or `NodeHonoTransport`.

## Contracts

### 1. Packaging and module boundaries

Add to `typeferry-ts/package.json`:

- `exports["./workos/server"]`:
  - `types`: `./dist/workos/server/index.d.ts`
  - `import`: `./dist/workos/server/index.js`
- `exports["./workos/react"]`:
  - `types`: `./dist/workos/react/index.d.ts`
  - `import`: `./dist/workos/react/index.js`
- `exports["./workos/testing"]`:
  - `types`: `./dist/workos/testing/index.d.ts`
  - `import`: `./dist/workos/testing/index.js`
- `peerDependencies["@workos-inc/node"]`: compatible range verified against the
  installed v12 SDK (for example `>=12 <13`), marked `"optional": true` in
  `peerDependenciesMeta`.

Module isolation invariants:

- `typeferry/workos/react` MUST NOT import `@workos-inc/node` or any Node
  built-in (`node:crypto`, `async_hooks`, etc.). It depends only on `react`,
  `typeferry/client`, and `typeferry/react`.
- `typeferry/workos/testing` MUST have zero dependency on `@workos-inc/node` and
  MUST work cleanly in consumer test suites without network access.
- `typeferry/workos/server` MUST interact with WorkOS through a narrow
  structural interface (`WorkOSClientLike`) satisfied by `WorkOS` from
  `@workos-inc/node`, enabling deterministic unit and integration tests without
  live network calls.
- Core entry points (`typeferry/server`, `typeferry/client`, `typeferry/react`,
  `typeferry/auth`) MUST NOT import `src/workos/*`.

### 2. Identity and session data contracts

```ts
export interface WorkOSUser {
  /** Mirrors WorkOS `user.id` so `ClientNode.userId` and `clientsByUserId` work natively. */
  readonly _id: string
  readonly id: string
  readonly email: string
  readonly emailVerified: boolean
  readonly firstName: string | null
  readonly lastName: string | null
  readonly profilePictureUrl: string | null
}

export interface WorkOSImpersonator {
  readonly email: string
  readonly reason: string | null
}

export interface WorkOSAuthContext extends ClientNodeContext {
  readonly provider: 'workos'
  readonly user: WorkOSUser
  readonly sessionId: string
  readonly organizationId: string | null
  readonly role: string | null
  readonly roles: readonly string[]
  readonly permissions: readonly string[]
  readonly impersonator?: WorkOSImpersonator
}

/** Browser-safe subset returned by `/session`, `/refresh`, and `/switch-organization`. */
export interface WorkOSPublicSession {
  readonly user: WorkOSUser
  readonly sessionId: string
  readonly organizationId: string | null
  readonly role: string | null
  readonly roles: readonly string[]
  readonly permissions: readonly string[]
  readonly impersonator?: WorkOSImpersonator
}
```

Invariants:

- `user._id` MUST equal `user.id` so TypeFerry automatically indexes the socket
  in `server.clientsByUserId` (`typeferry-ts/src/server/client-node.ts`).
- `WorkOSPublicSession` MUST NEVER contain `accessToken`, `refreshToken`,
  `sealedSession`, or `cookiePassword`.
- `roles` MUST normalize single-role and multi-role WorkOS responses into a
  deduplicated `readonly string[]` (including `role` when present).
- `permissions` MUST default to an empty `readonly string[]` when absent.

### 3. Server plugin configuration and lifecycle

```ts
export interface WorkOSCookieOptions {
  /** Sealed session cookie name. Default: `'wos-session'`. */
  readonly name?: string
  /** Login CSRF state cookie name. Default: `'wos-auth-state'`. */
  readonly stateCookieName?: string
  /** Session cookie Max-Age in seconds. Default: 14 * 24 * 60 * 60 (14 days). */
  readonly maxAgeSeconds?: number
  /** SameSite policy applied symmetrically on set and clear. Default: `'Lax'`. */
  readonly sameSite?: 'Lax' | 'Strict'
  /** Secure flag. Default: `process.env.NODE_ENV === 'production'`. */
  readonly secure?: boolean
  /** Cookie Path. Default: `'/'`. */
  readonly path?: string
  /** Optional Cookie Domain for subdomain deployments. */
  readonly domain?: string
}

export interface WorkOSRevocationStore {
  /** Records a revoked session ID until its sealed cookie JWT can no longer authenticate. */
  markSessionRevoked(sessionId: string, ttlMs: number): void | Promise<void>
  isSessionRevoked(sessionId: string): boolean | Promise<boolean>
  /** Records an organization membership change timestamp (ms) for staleness comparison against JWT `iat`. */
  markOrgMemberInvalidated(
    userId: string,
    organizationId: string,
    invalidatedAtMs: number,
    ttlMs: number,
  ): void | Promise<void>
  getOrgMemberInvalidatedAt(
    userId: string,
    organizationId: string,
  ): number | null | Promise<number | null>
}

export interface WorkOSRevocationEvent {
  readonly type:
    | 'session.revoked'
    | 'organization_membership.deleted'
    | 'organization_membership.updated'
    | 'logout'
  readonly eventId?: string
  readonly userId?: string
  readonly sessionId?: string
  readonly organizationId?: string
}

export interface WorkOSWebhookOptions {
  /** WorkOS webhook signing secret. Required to enable `POST <routePrefix>/webhook`. */
  readonly secret: string
  /** Optional idempotency check; return true if eventId was already processed. */
  readonly hasProcessedEvent?: (eventId: string) => boolean | Promise<boolean>
  /** Optional idempotency recorder called after successful handling. */
  readonly markEventProcessed?: (eventId: string) => void | Promise<void>
  /**
   * Optional multi-instance fan-out or external revocation store update.
   * Called after local revocation store update and socket eviction on webhook revocation and logout.
   */
  readonly onRevocation?: (event: WorkOSRevocationEvent) => void | Promise<void>
  /** Optional observer for any signature-verified WorkOS webhook event. */
  readonly onEvent?: (event: WorkOSWebhookEvent) => void | Promise<void>
}

export interface WorkOSPluginOptions {
  /** WorkOS SDK instance (or compatible test adapter). */
  readonly workos: WorkOSClientLike
  readonly clientId: string
  /** Absolute callback URL registered in WorkOS Dashboard (e.g. `https://app.example.com/oauth/workos/callback`). */
  readonly redirectUri: string
  /** At least 32 characters; validated eagerly at plugin construction. */
  readonly cookiePassword: string
  /** Hono route prefix. Default: `'/oauth/workos'` (auto-proxied by `typeferry develop`). */
  readonly routePrefix?: string
  /** Default relative redirect path after login/logout. Default: `'/'`. */
  readonly defaultReturnTo?: string
  /**
   * Allowed browser origins for state-changing POST routes (`/logout`, `/refresh`,
   * `/switch-organization`). When omitted, falls back to the origin of `redirectUri`.
   */
  readonly allowedOrigins?: readonly string[]
  readonly cookie?: WorkOSCookieOptions
  /** Allow single-flight refresh on HTTP RPC (`/__h`) when JWT expired. Default: `true`. */
  readonly autoRefreshOnHttpRpc?: boolean
  /**
   * Optional organization channel authorization setup. When `true`, installs
   * `createOrgChannelAuthorizer()` during `attach(server)`.
   */
  readonly orgChannelAuthorization?: boolean | OrgChannelAuthorizerOptions
  /**
   * Bounded TTL store tracking revoked sessions and invalidated org memberships.
   * Defaults to a built-in bounded in-memory TTL store for single-instance servers.
   * Provide a shared store (e.g. Redis) for multi-instance deployments.
   */
  readonly revocationStore?: WorkOSRevocationStore
  /** TTL (ms) for entries written to `revocationStore`. Default: `15 * 60 * 1000` (15 minutes). */
  readonly revocationTtlMs?: number
  /** Optional live revocation check invoked during HTTP auth and WS handshake. */
  readonly isSessionRevoked?: (
    context: WorkOSAuthContext,
  ) => boolean | Promise<boolean>
  /**
   * Optional hook to validate or reject login after code exchange (e.g. local user upsert).
   * Returning `false` or throwing rejects login; context enrichment belongs exclusively in `enrichContext`.
   */
  readonly onLogin?: (
    context: WorkOSAuthContext,
  ) => void | false | Promise<void | false>
  /** Optional hook to enrich `ClientNode.context` on every authenticated request/handshake. */
  readonly enrichContext?: (
    context: WorkOSAuthContext,
  ) => Record<string, unknown> | false | Promise<Record<string, unknown> | false>
  /** Optional policy controlling query parameters forwarded to `getAuthorizationUrl`. */
  readonly resolveLoginOptions?: (
    request: { readonly organizationId?: string; readonly screenHint?: 'sign-in' | 'sign-up' },
  ) => {
    readonly organizationId?: string
    readonly connectionId?: string
    readonly provider?: string
    readonly screenHint?: 'sign-in' | 'sign-up'
  }
  readonly webhooks?: WorkOSWebhookOptions
}

export interface WorkOSPlugin {
  /** Pass directly to `new Server({ ws: workos.wsOptions })`. */
  readonly wsOptions: Pick<
    WebSocketTransportOptions,
    'allowQueryToken' | 'handshakeAuthenticator'
  >
  /** Registers `server.setAuth`, Hono auth routes, optional org channel auth, and optional webhook route. */
  attach(server: Server): void
  /** Local WebSocket eviction helpers (safe to invoke from Redis cluster listeners). */
  evictSession(sessionId: string, userId?: string): number
  evictUser(userId: string): number
  evictOrganizationMember(userId: string, organizationId: string): number
}

export function createWorkOSPlugin(options: WorkOSPluginOptions): WorkOSPlugin
```

Startup validation invariants:

- `createWorkOSPlugin` MUST throw synchronously when:
  - `cookiePassword.length < 32`
  - `clientId` is empty
  - `redirectUri` is not a valid `http:` or `https:` URL
  - `routePrefix` does not start with `/` or ends with `/`
  - `defaultReturnTo` fails relative-path validation
  - `revocationTtlMs` is provided and is not a positive finite number
  - `webhooks` is provided with an empty `secret`
- `wsOptions.allowQueryToken` MUST always be `false`.
- `attach(server)` MUST reject being called more than once for the same plugin
  instance.
- Applications MUST call `workos.attach(server)` before
  `server.static(..., true)` so Hono's `GET *` SPA catch-all does not
  intercept `<routePrefix>/*`.

### 4. HTTP BFF route contracts

All BFF responses MUST include `Cache-Control: no-store` and `Pragma: no-cache`.

| Route | Method | Auth / CSRF checks | Behavior |
|---|---|---|---|
| `<prefix>/login` | `GET` | Validates `returnTo` as safe relative path | Generates 256-bit CSPRNG `state`, stores HMAC-signed `{ state, returnTo, exp }` in `stateCookieName` (`HttpOnly`, `SameSite=Lax`, `Path=<prefix>`, `Max-Age=600`), redirects `302` to WorkOS authorization URL. |
| `<prefix>/callback` | `GET` | Verifies HMAC signature, expiry, and constant-time `state` match; clears state cookie immediately | Rejects missing `code` or `error` query (`400`, no secret reflection). Exchanges `code` via `authenticateWithCode({ ..., session: { sealSession: true, cookiePassword } })`. Runs `onLogin` if configured (failing closed with `403` and no cookie if `false` or throws). Sets `wos-session` cookie and redirects `302` to verified `returnTo`. |
| `<prefix>/session` | `GET` | Cookie-only read | Unseals `wos-session`. Calls `session.authenticate()`. Checks `revocationStore` (if session revoked, clears cookie and returns unauthenticated; if org membership was invalidated at or after JWT `iat`, runs single-flight `session.refresh()`). If JWT expired, runs single-flight `session.refresh()` and emits rotated `Set-Cookie`. Checks `isSessionRevoked`. Returns `200` `{ authenticated: true, session }` or `200` `{ authenticated: false, session: null }` (clearing invalid/revoked cookie). |
| `<prefix>/refresh` | `POST` | Strict `Origin` check against `allowedOrigins` | Runs single-flight `session.refresh()`. On success, emits rotated `Set-Cookie` and returns `200` `{ authenticated: true, session }`. On failure or missing cookie, clears cookie and returns `401` `{ authenticated: false, session: null }`. |
| `<prefix>/switch-organization` | `POST` | Strict `Origin` check; Zod body `{ organizationId: z.string().min(1) }` | Runs single-flight `session.refresh({ organizationId })`. On success, emits rotated `Set-Cookie` and returns `200` `{ authenticated: true, session }`. On failure, does NOT clear an otherwise valid session unless WorkOS reports invalid/revoked refresh token; returns `403` or `401`. |
| `<prefix>/logout` | `POST` | Strict `Origin` check; optional JSON `{ returnTo?: string }` (validated relative path) | Unseals cookie if present, records `markSessionRevoked(sessionId, revocationTtlMs)` in `revocationStore`, calls `session.getLogoutUrl(...)`, evicts local WebSocket(s) for that `sessionId` (and triggers `onRevocation`), clears `wos-session` cookie symmetrically, returns `200` `{ logoutUrl: string \| null }`. Never fails with `500` when cookie is already missing/expired. |
| `<prefix>/webhook` | `POST` | Signature check on `workos-signature` header via `workos.webhooks.constructEvent`; does **not** require an `Origin` header (server-to-server) | Mounted only when `webhooks` is configured. Reads raw body once before parsing. Rejects missing/invalid signature with `400`. Checks `hasProcessedEvent(event.id)`. Updates `revocationStore` before evicting local sockets, invokes `onRevocation` and `onEvent`, calls `markEventProcessed(event.id)`, returns `200` `{ received: true }`. |

`returnTo` validation invariant:

- MUST start with a single `/` (reject `//`, `/\`, `http://`, `https://`,
  `javascript:`, newlines, null bytes, or whitespace-padded strings).
- Invalid `returnTo` values fall back to `defaultReturnTo` on `/login` and are
  rejected with `400` on `/logout`.

### 5. HTTP RPC and WebSocket authentication contracts

- **HTTP RPC (`/__h`)**:
  - `attach(server)` calls `server.setAuth({ auth, logIn })`.
  - `logIn` rejects with `PublicError('Use the WorkOS login route')` (login
    occurs exclusively via `<prefix>/login` → `<prefix>/callback`).
  - `auth` extracts `wos-session` from `this.req?.headers?.cookie` using
    `getRefreshTokenFromRequest`-equivalent parsing.
  - Calls `session.authenticate()`.
  - Checks `revocationStore.isSessionRevoked(sessionId)`; if revoked, clears the
    cookie (when `this.res` is present) and returns `false`.
  - Checks `revocationStore.getOrgMemberInvalidatedAt(userId, organizationId)`:
    if `jwtIatMs <= invalidatedAtMs`, treats the JWT claims as stale and
    triggers the single-flight refresh path below (even if the JWT `exp` has not
    elapsed).
  - If unauthenticated due to expired JWT (or stale org claims) and
    `autoRefreshOnHttpRpc` is `true` and `this.res` is present: runs
    single-flight `session.refresh()` keyed by `SHA-256(sealedCookie)`. On
    success, emits rotated `Set-Cookie` via `this.res.setHeader('Set-Cookie', ...)`
    and re-checks `revocationStore`. On terminal refresh failure, clears the
    cookie and returns `false`.
  - Runs `isSessionRevoked` and `enrichContext` (any `false` or thrown error
    fails closed and returns `false`).
  - Returns `WorkOSAuthContext` (with any `enrichContext` fields merged without
    allowing overwrite of `provider`, `user._id`, `sessionId`, `organizationId`,
    `roles`, or `permissions`).

- **WebSocket handshake (`/typeferry-ws`)**:
  - `wsOptions.allowQueryToken` is `false`.
  - `wsOptions.handshakeAuthenticator(node, handshake)` reads `wos-session` from
    `handshake.headers.cookie`.
  - Calls `session.authenticate()` ONLY. **MUST NEVER call `session.refresh()`**
    during WebSocket upgrade because the upgrade path cannot persist rotated
    `Set-Cookie` headers safely.
  - Checks `revocationStore.isSessionRevoked(sessionId)` and
    `revocationStore.getOrgMemberInvalidatedAt(userId, organizationId)`. If
    revoked OR stale (`jwtIatMs <= invalidatedAtMs`), fails closed (`return false`)
    without calling `session.refresh()`, forcing the React client to refresh via
    HTTP and reconnect cleanly.
  - Runs `isSessionRevoked` and `enrichContext`; returns `WorkOSAuthContext` or
    `false`.

### 6. RBAC method decorators, middleware, and context helpers

```ts
export interface OrgMatchOptions {
  /** Error message thrown via `PublicError`. Default: `Errors.METHOD_FORBIDDEN`. */
  readonly errorMessage?: string
  /** Permit internal `server.call(...)` invocations (`node.isServer === true`). Default: `false`. */
  readonly allowServerCalls?: boolean
}

export interface RoleMatchOptions {
  /** Default: `'any'`. */
  readonly match?: 'any' | 'all'
  /** Error message thrown via `PublicError`. Default: `Errors.METHOD_FORBIDDEN`. */
  readonly errorMessage?: string
  /** Permit internal `server.call(...)` invocations (`node.isServer === true`). Default: `false`. */
  readonly allowServerCalls?: boolean
}

export interface PermissionMatchOptions {
  /** Default: `'all'`. */
  readonly match?: 'any' | 'all'
  /** Error message thrown via `PublicError`. Default: `Errors.METHOD_FORBIDDEN`. */
  readonly errorMessage?: string
  /** Permit internal `server.call(...)` invocations (`node.isServer === true`). Default: `false`. */
  readonly allowServerCalls?: boolean
}

export function getWorkOSContext(client: ClientNode): WorkOSAuthContext | null
export function getCurrentWorkOSContext(): WorkOSAuthContext | null

export function requireOrg(options?: OrgMatchOptions): MethodMiddleware
export function requireRole(
  roles: string | readonly string[],
  options?: RoleMatchOptions,
): MethodMiddleware
export function requirePermission(
  permissions: string | readonly string[],
  options?: PermissionMatchOptions,
): MethodMiddleware

export function RequireOrg(options?: OrgMatchOptions): MethodDecorator
export function RequireRole(
  roles: string | readonly string[],
  options?: RoleMatchOptions,
): MethodDecorator
export function RequirePermission(
  permissions: string | readonly string[],
  options?: PermissionMatchOptions,
): MethodDecorator
```

Invariants:

- `RequireOrg`, `RequireRole`, and `RequirePermission` MUST mark the decorated
  method `protected: true` in decorator metadata AND attach their middleware via
  the same metadata queue used by `@Use(...)` so an omitted `@Protected()` can
  never expose a guarded method anonymously.
- RBAC middleware MUST check `client.authenticated` at runtime regardless of
  `meta.protected`, so accidentally combining `@Public()` with `@RequireOrg`,
  `@RequireRole`, or `@RequirePermission` still fails closed.
- Internal `server.call(...)` invocations (`node.isServer === true`,
  `node.authenticated === false`) MUST fail closed by default unless
  `allowServerCalls: true` is explicitly set.
- Empty role/permission arrays MUST throw at registration time (fail fast; never
  silently allow everything).
- Default error is `new PublicError(Errors.METHOD_FORBIDDEN)` so the server does
  not enumerate required roles or permissions to unauthorized callers.
- Middleware returns `params` unchanged so stacked `@Use(...)` middleware
  (such as application-owned property/resource scope checks) executes in
  top-to-bottom visual order after `@Schema(...)` validation.
- `getCurrentWorkOSContext()` reads `TypeFerryAsyncLocalStorage.getStore()` and
  returns `null` when outside RPC execution or when the context is not a
  `WorkOSAuthContext`.

### 7. Multi-tenant channel and event authorization contracts

```ts
export interface OrgChannelAuthorizerOptions {
  /** Prefix for organization channels. Default: `'org:'`. */
  readonly prefix?: string
  /** Allow users to subscribe to their own userId channel (`channel === client.userId`). Default: `true`. */
  readonly allowUserChannel?: boolean
  /** Optional live check for `revalidateOnDelivery: true` or custom channels. */
  readonly authorizeAdditionalChannel?: (
    client: ClientNode,
    channel: string,
    context: WorkOSAuthContext,
  ) => boolean | Promise<boolean>
  /** Optional live membership check run on every channel check. */
  readonly validateLiveAccess?: (
    context: WorkOSAuthContext,
    channel: string,
  ) => boolean | Promise<boolean>
}

export function createOrgChannelAuthorizer(
  options?: OrgChannelAuthorizerOptions,
): ChannelChecker

export function requireEventOrg(options?: {
  readonly channelPrefix?: string
  readonly validateLiveAccess?: (
    context: WorkOSAuthContext,
    eventName: string,
    channel: string,
  ) => boolean | Promise<boolean>
}): NonNullable<EventOptions['shouldSubscribe']>

export function requireEventRole(
  roles: string | readonly string[],
  options?: RoleMatchOptions & {
    readonly validateLiveAccess?: (
      context: WorkOSAuthContext,
      eventName: string,
      channel: string,
    ) => boolean | Promise<boolean>
  },
): NonNullable<EventOptions['shouldSubscribe']>

export function requireEventPermission(
  permissions: string | readonly string[],
  options?: PermissionMatchOptions & {
    readonly validateLiveAccess?: (
      context: WorkOSAuthContext,
      eventName: string,
      channel: string,
    ) => boolean | Promise<boolean>
  },
): NonNullable<EventOptions['shouldSubscribe']>
```

Invariants:

- `createOrgChannelAuthorizer` MUST reject unauthenticated clients, clients
  without `organizationId` (for org-prefixed channels), and mismatched org IDs
  (`org:<other>`).
- `NO_CHANNEL` is NOT implicitly granted org access unless explicitly permitted
  by `authorizeAdditionalChannel`.
- Any thrown error inside `validateLiveAccess` or `authorizeAdditionalChannel`
  MUST fail closed (`return false`).
- All event predicates MUST work unchanged with `revalidateOnDelivery: true`.

### 8. Webhook revocation contract

Handled WorkOS events:

| WorkOS event | Trigger condition | Revocation store & local eviction action |
|---|---|---|
| `session.revoked` | Always | Record `markSessionRevoked(data.id, revocationTtlMs)` (when `data.id` is present), then close active sockets where `node.context.sessionId === data.id` (falling back to `evictUser(data.user_id)` only if `data.id` is absent). |
| `organization_membership.deleted` | Always | Record `markOrgMemberInvalidated(data.user_id, data.organization_id, nowMs, revocationTtlMs)`, then call `evictOrganizationMember(data.user_id, data.organization_id)` — closes sockets for `user_id` currently scoped to `organization_id`. |
| `organization_membership.updated` | `data.status !== 'active'` OR role/permission change (always record staleness and evict org-scoped sockets so reconnect refreshes RBAC claims) | Record `markOrgMemberInvalidated(data.user_id, data.organization_id, nowMs, revocationTtlMs)`, then call `evictOrganizationMember(data.user_id, data.organization_id)`. |

Invariants:

- Webhook handling MUST update `revocationStore` **before** calling
  `evictSession` / `evictOrganizationMember` so `ClientSocket`'s 500 ms
  auto-reconnect cannot re-authenticate with a still-unexpired sealed cookie JWT.
- `evictSession`, `evictUser`, and `evictOrganizationMember` MUST snapshot node
  sets before calling `node.close()` (matching `server.disconnectUser` in
  `typeferry-ts/src/server/server.ts`) and return the count of closed sockets.
- Multi-instance deployments wire `webhooks.onRevocation` to publish a compact
  revocation message over Redis (and share a Redis-backed `revocationStore` plus
  optional `isSessionRevoked` / `validateLiveAccess`), and each peer updates its
  local sockets via `workos.evictSession` / `workos.evictOrganizationMember`
  upon receipt.

### 9. React client contract (`typeferry/workos/react`)

```ts
export interface WorkOSProviderProps {
  readonly routePrefix?: string // Default: '/oauth/workos'
  /** Cross-tab BroadcastChannel name. Default: `'typeferry-workos-sync'`. Set `false` to disable. */
  readonly broadcastChannelName?: string | false
  /** Fetch implementation override for tests/custom origins. Default: `globalThis.fetch`. */
  readonly fetchImpl?: typeof fetch
  readonly children: React.ReactNode
}

export interface UseWorkOSSessionResult {
  readonly loading: boolean
  readonly authenticated: boolean
  readonly session: WorkOSPublicSession | null
  readonly error: Error | null
  readonly login: (options?: {
    readonly returnTo?: string
    readonly organizationId?: string
    readonly screenHint?: 'sign-in' | 'sign-up'
  }) => void
  readonly logout: (options?: { readonly returnTo?: string }) => Promise<void>
  readonly switchOrganization: (organizationId: string) => Promise<WorkOSPublicSession>
  readonly refreshSession: () => Promise<WorkOSPublicSession | null>
}

export interface UseWorkOSPermissionsResult {
  readonly organizationId: string | null
  readonly role: string | null
  readonly roles: readonly string[]
  readonly permissions: readonly string[]
  readonly hasRole: (role: string) => boolean
  readonly hasAnyRole: (roles: readonly string[]) => boolean
  readonly hasPermission: (permission: string) => boolean
  readonly hasAnyPermission: (permissions: readonly string[]) => boolean
  readonly hasAllPermissions: (permissions: readonly string[]) => boolean
}
```

Behavioral invariants:

- `<WorkOSProvider>` MUST be mounted inside `<ClientProvider>`.
- On mount, it fetches `GET <routePrefix>/session` (`credentials: 'include'`).
  If the HTTP session is authenticated while the WebSocket connected
  unauthenticated (for example because the cookie JWT expired before page load
  and `/session` just rotated it), `<WorkOSProvider>` calls
  `client.setContextAndReInit({})` once so the WebSocket upgrades with the fresh
  cookie.
- `<WorkOSProvider>` subscribes to `ClientEvents.INITIALIZED`. When the
  WebSocket finishes initialization unauthenticated (`authenticated === false`)
  while React session state was authenticated (for example after a webhook
  evicted the socket for role updates or revocation and `ClientSocket`
  auto-reconnected), it runs one bounded, cooldown-guarded `refreshSession()`
  call: on `200`, it updates React session state and calls
  `client.setContextAndReInit({})`; on `401`, it clears React session state
  immediately.
- `<WorkOSProvider>` registers `client.visibilityManager.onBeforeReconnect` to
  call `refreshSession()` serialized under `navigator.locks` (when available) so
  waking tabs rotate expired cookies before opening the WebSocket.
  `onBeforeReconnect` MUST catch terminal `401` responses, clear local React
  session state, and resolve cleanly (rejecting only on transient network
  errors so `VisibilityManager`'s 3-attempt wake retry does not retry revoked
  sessions). When `POST /refresh` succeeds on wake and `organizationId`, `roles`,
  or `permissions` changed, it MUST call `client.setContextAndReInit({})` so a
  surviving socket does not keep stale claims.
- `switchOrganization(organizationId)` calls `POST <routePrefix>/switch-organization`,
  updates React session state, calls `await client.setContextAndReInit({})` (so
  the WebSocket reconnects with the new org cookie and re-authorizes all channel
  subscriptions), and broadcasts the change across tabs via `BroadcastChannel`.
- `logout()` calls `POST <routePrefix>/logout`, broadcasts logout across tabs,
  and clears local React session state. When `logoutUrl` is non-null, it calls
  `await client.close()` and navigates directly to `logoutUrl` without opening
  a fresh anonymous socket; only when `logoutUrl` is `null` does it call
  `client.setContextAndReInit({})`.
- Applications MUST use `useWorkOSSession().logout()` rather than TypeFerry's
  built-in `client.logout()` (`rpc:logout`), because WebSocket RPC cannot clear
  the `HttpOnly` `wos-session` cookie.
- `useWorkOSPermissions()` is a UI convenience only; the TypeFerry server
  remains the sole authorization authority.

### 10. Testing subpath and 3-tier verification contract

#### `typeferry/workos/testing` (`createFakeWorkOS`)

```ts
export interface FakeWorkOSOptions {
  /** Initial simulated clock in ms. Default: `Date.now()`. */
  readonly nowMs?: number
  /** Access token lifetime in ms. Default: `5 * 60 * 1000`. */
  readonly accessTokenTtlMs?: number
}

export interface DeferredRefreshHandle {
  /** Resolves when a `session.refresh()` call has entered the paused gate. */
  readonly entered: Promise<void>
  /** Resumes the paused refresh attempt (optionally failing with an error). */
  resume(error?: Error): void
}

export interface FakeWorkOSController {
  /** Pass directly into `createWorkOSPlugin({ workos: fake.workos, ... })`. */
  readonly workos: WorkOSClientLike
  seedUser(input: Partial<WorkOSUser> & { readonly id: string; readonly email: string }): WorkOSUser
  seedOrganization(input: { readonly id: string; readonly name?: string }): void
  setMembership(input: {
    readonly userId: string
    readonly organizationId: string
    readonly role: string
    readonly roles?: readonly string[]
    readonly permissions?: readonly string[]
    readonly status?: 'active' | 'inactive' | 'pending'
  }): void
  issueAuthCode(input: { readonly userId: string; readonly organizationId?: string }): string
  expireAccessToken(sessionId: string): void
  revokeSession(sessionId: string): void
  /** Pauses the next `session.refresh()` call to deterministically verify single-flight deduplication. */
  pauseNextRefresh(): DeferredRefreshHandle
  /** Generates a raw JSON body and valid `workos-signature` header for webhook tests. */
  signWebhookPayload(
    event: { readonly id?: string; readonly event: string; readonly data: Record<string, unknown> },
    secret: string,
  ): { readonly body: string; readonly signature: string }
  advanceTime(ms: number): void
  setNow(ms: number): void
  reset(): void
}

export function createFakeWorkOS(options?: FakeWorkOSOptions): FakeWorkOSController
```

Invariants:

- `createFakeWorkOS` MUST enforce single-use authorization codes and single-use
  refresh tokens so tests catch accidental double-refresh bugs (such as refresh
  inside WebSocket upgrade).
- `typeferry/workos/testing` MUST NOT import `@workos-inc/node` and MUST NOT
  perform network I/O.

#### Tier 3: Real `@workos-inc/node` SDK local HTTP harness (`typeferry-ts` integration tests)

- `typeferry-ts/src/workos/server/workos-sdk.integration.spec.ts` MUST exercise
  an unmodified `new WorkOS('sk_test_default', { apiHostname: '127.0.0.1', port, https: false, clientId })`
  instance against an ephemeral Node `http.createServer` bound to `127.0.0.1:0`
  with a runtime-generated `RS256` keypair (`node:crypto`).
- The local harness MUST serve JWKS (`/sso/jwks/:clientId`) and token exchange /
  refresh endpoints so the test verifies:
  - real `authenticateWithCode({ ..., session: { sealSession: true, cookiePassword } })`
    (`iron-webcrypto` cookie sealing),
  - real `loadSealedSession(...).authenticate()` (JWKS `RS256` signature
    verification and `iat` extraction),
  - real `session.refresh()` (single-use rotation and `organizationId` switch),
  - real `session.getLogoutUrl()`, and
  - real `webhooks.constructEvent(...)` (`workos-signature` HMAC-SHA256 verification).

#### Consumer local dev and E2E guidance

- `docs/typescript/workos.md` documents `@workos/emulate` as the recommended
  local WorkOS emulator for consumer application development and Playwright
  end-to-end suites (`--interactive`).
- `@workos/emulate` is NOT added as a dependency or `devDependency` of
  `typeferry-ts`.

## Design

### End-to-end BFF authentication, refresh, and WebSocket flow

```text
Browser (React + TypeFerry Client)             TypeFerry Server (Hono + WS)            WorkOS API
  |                                              |                                       |
  |-- GET /oauth/workos/login?returnTo=/app ---->|                                       |
  |<-- 302 WorkOS AuthKit + Set-Cookie(state) ---|                                       |
  |                                              |                                       |
  |-- GET /oauth/workos/callback?code&state ---->|                                       |
  |                                              |-- authenticateWithCode(sealSession) ->|
  |                                              |<-- { user, sealedSession } -----------|
  |<-- 302 /app + Set-Cookie(wos-session) -------|                                       |
  |                                              |                                       |
  |-- WS /typeferry-ws (Cookie: wos-session) --->|                                       |
  |   (allowQueryToken: false)                   | handshakeAuthenticator:               |
  |                                              |   session.authenticate() [read-only]  |
  |<-- AUTH_RESULT(true) ------------------------|                                       |
  |                                              |                                       |
  | [Tab sleeps > JWT TTL, then wakes]           |                                       |
  | visibilityManager.onBeforeReconnect:         |                                       |
  |-- POST /oauth/workos/refresh (Web Lock) ---->| single-flight session.refresh() ----->|
  |<-- 200 + Set-Cookie(rotated wos-session) ----|<-- { sealedSession, claims } ---------|
  |-- WS /typeferry-ws (rotated cookie) -------->| session.authenticate() [read-only]    |
```

### Three-layer enterprise authorization stack

```text
RPC call: leases.update({ propertyId, leaseId, ... })
  1. @Protected() / @RequireOrg()            -> authenticated + non-null WorkOS organizationId
  2. @Schema(UpdateLeaseSchema)              -> Zod validation (TypeFerry core)
  3. @RequirePermission('leases:write')      -> WorkOS RBAC claim check (plugin)
  4. @Use(requirePropertyAccess())           -> Property/building scope check (app DB)
  5. Handler executes                        -> TypeFerryAsyncLocalStorage exposes WorkOSAuthContext
```

### Webhook-driven revocation flow

```text
WorkOS (SCIM / Admin Portal)
  |-- POST /oauth/workos/webhook (WorkOS-Signature) ---> Hono route (raw body)
  |                                                       |-- webhooks.constructEvent()
  |                                                       |-- idempotency check
  |                                                       |-- revocationStore.markSessionRevoked / markOrgMemberInvalidated
  |                                                       |-- evictSession / evictOrganizationMember
  |                                                       |     `-> server.getClientsByUserId -> node.close()
  |                                                       `-- webhooks.onRevocation(event)
  |                                                             `-> Redis fan-out to peer instances
```

### Proposed file layout inside `typeferry-ts/`

```text
typeferry-ts/src/workos/
  shared/
    types.ts                  # WorkOSUser, WorkOSPublicSession, shared constants
  server/
    index.ts                  # Public exports for `typeferry/workos/server`
    types.ts                  # WorkOSPluginOptions, WorkOSClientLike, WorkOSAuthContext
    cookies.ts                # Session & signed HMAC state cookie helpers, returnTo validator
    revocation-store.ts       # WorkOSRevocationStore + bounded in-memory TTL store
    plugin.ts                 # createWorkOSPlugin(), single-flight refresh, WS & HTTP auth
    routes.ts                 # Hono BFF routes (/login, /callback, /session, /refresh, /switch-organization, /logout)
    webhooks.ts               # Signed webhook route + revocation store + eviction dispatch
    rbac.ts                   # @RequireOrg, @RequireRole, @RequirePermission, middleware, context getters
    channels.ts               # createOrgChannelAuthorizer, requireEventOrg/Role/Permission
    *.unit.spec.ts                # Unit tests for cookies, revocation store, RBAC, channels, webhooks, single-flight refresh
    workos.integration.spec.ts    # Tier 2: real Hono + WS + TypeFerry Client tests via `createFakeWorkOS()`
    workos-sdk.integration.spec.ts# Tier 3: real `@workos-inc/node` SDK + local RS256 HTTP harness tests
  react/
    index.ts                      # Public exports for `typeferry/workos/react`
    workos-provider.tsx           # <WorkOSProvider>, useWorkOSSession, visibility & cross-tab sync
    use-workos-permissions.ts     # useWorkOSPermissions()
    workos-react.unit.spec.tsx    # jsdom React hook and provider tests
  testing/
    index.ts                      # Public exports for `typeferry/workos/testing`
    fake-workos.ts                # createFakeWorkOS() stateful test double & webhook signer
    fake-workos.unit.spec.ts      # Unit tests for single-use code/refresh, clock control, and webhook signing
```

## Security and data

- **Trust boundaries**:
  - Browser ↔ Hono BFF: untrusted input (`returnTo`, `state`, `code`, `Origin`,
    JSON payloads, cookies). All `wos-session` cookies are sealed/authenticated
    cryptographically by WorkOS using `cookiePassword`.
  - WorkOS Webhook ↔ Hono BFF: untrusted until `workos-signature` passes
    `workos.webhooks.constructEvent` with `webhooks.secret`.
  - Multi-instance Redis revocation (application-wired via `onRevocation`):
    applications using TypeFerry's `RedisTransport` should enable
    `signingSecret` on Redis transport or equivalent authenticated pub/sub.
- **Cookie & CSRF invariants**:
  - `cookiePassword` MUST be at least 32 characters (enforced eagerly).
  - Login CSRF state cookie uses a 256-bit CSPRNG value and HMAC-SHA256
    signature derived from `cookiePassword`, verified with `timingSafeEqual`,
    and cleared immediately on callback regardless of outcome.
  - All state-changing `POST` endpoints (`/refresh`, `/switch-organization`,
    `/logout`) validate the `Origin` header against `allowedOrigins` using
    exact-origin matching and reject missing or duplicate `Origin` headers with
    `403`.
  - Session cookie deletion emits identical `HttpOnly`, `Path`, `SameSite`,
    `Secure`, and `Domain` attributes with `Max-Age=0`.
- **Sensitive data handling**:
  - Never log `cookiePassword`, `wos-session` values, OAuth `code`, WorkOS API
    keys, or raw webhook signatures.
  - All BFF routes return `Cache-Control: no-store` and `Pragma: no-cache`.
  - No token or sealed session ever appears in `WorkOSPublicSession`,
    `client.context`, `localStorage`, or WebSocket URLs.
- **Persisted data & migration impact**:
  - No database schema or persisted TypeFerry data format changes.
  - Existing TypeFerry auth (`typeferry/auth`) and `PROTOCOL.md` remain
    unchanged.

## Acceptance criteria

| ID | Observable behavior | Verification method |
| --- | --- | --- |
| A1 | Optional subpaths `typeferry/workos/server`, `typeferry/workos/react`, and `typeferry/workos/testing` build, emit strict `.d.ts` declarations, and bundle cleanly without requiring `@workos-inc/node` for apps that do not import `typeferry/workos/server`. | `npm run typecheck`, `npm run build`, `npm pack --dry-run`, and packed consumer import test without `@workos-inc/node` installed. |
| A2 | `typeferry/workos/react` contains zero Node or `@workos-inc/node` imports and bundles in a browser environment. | Unit/import boundary check and Vite client build check. |
| A3 | `GET /login` → `GET /callback` sets an `HttpOnly` sealed `wos-session` cookie, rejects forged/expired/replayed `state`, rejects open-redirect `returnTo` values, and sets `Cache-Control: no-store`. | Unit tests on cookie/state/redirect helpers + real Hono integration tests with `createFakeWorkOS()`. |
| A4 | Authenticated HTTP RPC (`/__h`) and WebSocket upgrade (`/typeferry-ws` with `allowQueryToken: false`) both resolve `WorkOSAuthContext` (`user._id === user.id`) from `wos-session` and reject `?token=` query auth. | Real `Server` + `Client` WebSocket/HTTP integration tests. |
| A5 | WebSocket upgrade NEVER invokes `session.refresh()`, while concurrent HTTP RPCs or `/refresh` calls with an expired JWT serialize into a single `session.refresh()` call and deliver the rotated `Set-Cookie` to callers. | Concurrency unit + integration tests using `pauseNextRefresh()` asserting exact refresh invocation count `=== 1` and cookie rotation. |
| A6 | `POST /logout`, `POST /refresh`, and `POST /switch-organization` reject missing/disallowed `Origin` headers (`403`), enforce Zod input validation, clear cookies symmetrically on logout, and re-authenticate WebSocket connections under the new `organizationId` after org switch. | Real `Server` + `Client` integration tests including org-switch channel re-authorization. |
| A7 | `@RequireOrg()`, `@RequireRole()`, and `@RequirePermission()` automatically enforce `protected: true`, compose cleanly with `@Schema(...)` and stacked `@Use(...)` middleware, check `client.authenticated` at runtime (failing closed even if paired with `@Public()`), fail closed on `node.isServer` by default unless `allowServerCalls: true` is set, return `METHOD_FORBIDDEN`, and expose `getWorkOSContext` / `getCurrentWorkOSContext`. | Focused decorator, middleware, and `TypeFerryAsyncLocalStorage` unit + integration tests. |
| A8 | `createOrgChannelAuthorizer` and `requireEventOrg` / `requireEventRole` / `requireEventPermission` prevent cross-tenant subscriptions, fail closed on predicate errors, and stop live delivery when paired with `revalidateOnDelivery: true`. | Real multi-client WebSocket channel/event integration tests. |
| A9 | `POST /webhook` rejects invalid `workos-signature` headers (`400`), accepts server-to-server requests without `Origin`, honors idempotency hooks, updates `revocationStore` before disconnecting local WebSocket sockets on `session.revoked`, `organization_membership.deleted`, and `organization_membership.updated` (blocking 500 ms `ClientSocket` auto-reconnect bypass while the JWT `exp` is unexpired and forcing refresh to updated roles), and invokes `onRevocation` for cluster fan-out. | Real `Server` + WebSocket integration tests asserting immediate socket closure and auto-reconnect rejection/refresh for affected sessions while leaving unaffected peers connected. |
| A10 | `<WorkOSProvider>`, `useWorkOSSession()`, and `useWorkOSPermissions()` hydrate session state without exposing tokens, resolve cleanly without wake-retrying terminal `401` errors in `onBeforeReconnect` (while re-initializing the socket when wake refresh changes claims), recover mid-session evictions on `ClientEvents.INITIALIZED`, reconnect on `switchOrganization`, close without re-opening an anonymous socket when `logout()` redirects to `logoutUrl`, and sync logout/org-switch across tabs. | jsdom React unit tests with mocked `fetch`, `BroadcastChannel`, `navigator.locks`, and TypeFerry `Client`. |
| A11 | Existing TypeFerry test suites (`test:unit`, `test:integration`, `test:browser`), lint, and typecheck remain green with zero regressions. | `npm run lint`, `npm run typecheck`, `npm test`, `npm run build`, `npm pack --dry-run`. |
| A12 | Consumer documentation (`docs/typescript/workos.md`, `docs/typescript/authentication.md`, `docs/README.md`) accurately reflects all exports (including `typeferry/workos/testing`), options, security requirements, `@workos/emulate` E2E guidance, and the 3-layer enterprise RBAC pattern. | Manual doc link and API symbol audit against emitted `.d.ts` files. |
| A13 | `typeferry/workos/testing` (`createFakeWorkOS()`) provides deterministic user/org/RBAC seeding, single-use code/refresh enforcement, token expiry, `pauseNextRefresh()` gating, session revocation, and signed webhook generation without `@workos-inc/node` or external network calls. | Unit tests in `fake-workos.unit.spec.ts` and packed consumer test without `@workos-inc/node`. |
| A14 | Tier 3 real `@workos-inc/node` integration suite passes against the ephemeral local `RS256` HTTP WorkOS harness, exercising real cookie sealing/unsealing, real JWKS verification, real refresh rotation, and real webhook HMAC verification. | `workos-sdk.integration.spec.ts` in `npm run test:integration`. |

## Risks and recovery

- **Multi-instance concurrent refresh race**: Server-side single-flight
  deduplication protects one Node instance, while browser `navigator.locks`
  serializes tabs in one browser profile. Two independent devices cannot share
  a browser cookie, so the remaining edge case is two non-browser clients or
  disabled Web Locks hitting different instances simultaneously during the same
  millisecond. Document sticky-session or `POST /refresh` retry recovery.
- **Large permission arrays in cookies**: HTTP cookies have a ~4 KiB browser
  limit. WorkOS sealed sessions include the access and refresh JWTs; very large
  RBAC permission sets (hundreds of permission strings) can approach cookie size
  limits. Document keeping WorkOS permissions coarse-grained (Layer 2) and
  storing per-property/entity grants in the application database (Layer 3).
- **Webhook delivery lag or out-of-order delivery**: WorkOS webhooks are
  asynchronous. High-sensitivity mutations (for example wire transfers or
  deleting an organization) should additionally verify live membership via
  `validateLiveAccess` or a direct WorkOS/DB check.
- **Rollback / fix-forward**: Because the plugin is purely additive under
  optional subpaths, reverting or disabling it affects only consumers importing
  `typeferry/workos/*` and requires zero data migrations.

## Execution checklist

- [x] Verify exact installed `@workos-inc/node` v12 API and TypeScript types (`loadSealedSession`, `authenticate`, `refresh`, `getLogoutUrl`, `webhooks.constructEvent`, and JWT `iat` extraction).
- [x] Add optional `peerDependencies`, `peerDependenciesMeta`, `devDependencies`, and subpath `exports` (`./workos/server`, `./workos/react`, `./workos/testing`) in `typeferry-ts/package.json` via npm.
- [x] Write unit tests first for `createFakeWorkOS()`, cookies, signed state, `returnTo` validation, bounded `revocation-store.ts`, RBAC decorators/middleware (including `@Public()` and `node.isServer` fail-closed behavior), channel/event helpers, single-flight refresh, and webhook eviction.
- [x] Implement `typeferry-ts/src/workos/shared/`, `typeferry-ts/src/workos/testing/`, and `typeferry-ts/src/workos/server/` (including `revocation-store.ts`).
- [x] Write and pass Tier 2 (`workos.integration.spec.ts` with `createFakeWorkOS()`) and Tier 3 (`workos-sdk.integration.spec.ts` with real `@workos-inc/node` against the local `RS256` HTTP harness) integration tests covering login, callback, cookie auth, refresh serialization, org switch, RBAC, org channels, `revalidateOnDelivery`, `server.static(..., true)` route ordering, and webhook revocation blocking 500 ms auto-reconnect bypass.
- [x] Write jsdom unit tests first (covering `onBeforeReconnect` terminal `401` handling, `ClientEvents.INITIALIZED` mid-session eviction recovery, `switchOrganization` reconnect, and `logout()` close-before-navigate), then implement `typeferry-ts/src/workos/react/` (`<WorkOSProvider>`, `useWorkOSSession`, `useWorkOSPermissions`).
- [x] Verify build output (`dist/workos/*`), ESM specifier rewriting (`scripts/prepare-dist.mjs`), zero Node imports in `dist/workos/react/`, Vite browser bundle, and packed consumer compatibility (including `typeferry/workos/testing`) without `@workos-inc/node`.
- [x] Write `docs/typescript/workos.md` (including `@workos/emulate` guidance) and update `docs/typescript/authentication.md` and `docs/README.md`.
- [x] Run full release-gate integration tests with MongoDB and Redis containers active, then promote status to `shipped` (GitHub Actions CI run `46918704496`).

## Verification results

Executed on Mac Studio with pinned Node.js `24.19.0` and npm `11.17.0` from `typeferry-ts/`:

```sh
npm run lint
npm run typecheck
npm run build
npm pack --dry-run --json
npm audit --audit-level=low
npm run test:unit
npm run test:integration
npm run test:browser
npm run verify:consumer
```

Summary of executed checks:

- `npm run lint`: passed (0 errors, 0 warnings).
- `npm run typecheck`: passed (`tsc --noEmit`, strict mode, 0 errors).
- `npm run build`: passed; emitted 45 files under `dist/workos/{shared,server,react,testing}`.
- `npm pack --dry-run --json`: passed (625 total files, 45 `dist/workos/*` files).
- `npm audit --audit-level=low`: passed (0 vulnerabilities; remediated 5 pre-existing transitive advisories including `tar@^8.0.5` override).
- `npm run test:unit`: passed — 150/150 test files, 1,898/1,898 tests (including 28 new WorkOS unit tests across `fake-workos`, `cookies`, `revocation-store`, `rbac`, `channels`, `plugin`, and `workos-react`).
- `npm run test:browser`: passed — 5/5 Playwright Chromium files, 25/25 tests.
- `npm run test:integration`: 9/17 files passed (including `workos.integration.spec.ts` 3/3 and `workos-sdk.integration.spec.ts` 1/1); 8/17 files timed out/failed solely because local MongoDB (6 files) and Redis (2 files: `redis.integration.spec.ts`, Redis block of `event-delivery.integration.spec.ts`) services were not running.
- `npm run verify:consumer`: passed on packed tarball without `@workos-inc/node`.
- Packed WorkOS consumer smoke test without `@workos-inc/node`: passed (`typeferry/workos/testing` and `typeferry/workos/server` imported and executed cleanly).
- Vite browser bundle verification of `dist/workos/react/index.js`: passed (`bundle.mjs`, 9,562 bytes, zero Node or `@workos-inc/node` references).

### Acceptance criteria sign-off

| ID | Status | Evidence |
| --- | --- | --- |
| A1 | passed | `typecheck`, `build`, `npm pack --dry-run`, `verify:consumer`, and packed WorkOS consumer smoke without `@workos-inc/node`. |
| A2 | passed | Static import check in `workos-react.unit.spec.tsx`, grep check on `dist/workos/react/`, and Vite browser bundle check (`bundle.mjs`). |
| A3 | passed | `cookies.unit.spec.ts` (4/4) and `workos.integration.spec.ts` login/callback CSRF + open-redirect + `no-store` tests. |
| A4 | passed | `workos.integration.spec.ts` HTTP RPC + WS cookie auth + `?token=` rejection tests. |
| A5 | passed | `plugin.unit.spec.ts` 5-way concurrent HTTP refresh (`refreshCallCount === 1`) and WS upgrade (`refreshCallCount === 0`). |
| A6 | passed | `workos.integration.spec.ts` Origin `403`, Zod validation, symmetric logout clear, and org-switch WS channel re-authorization. |
| A7 | passed | `rbac.unit.spec.ts` (3/3) and `workos.integration.spec.ts` stacked `@RequireOrg` + `@Schema` + `@RequirePermission` + `@Use` + `getCurrentWorkOSContext()`. |
| A8 | passed | `channels.unit.spec.ts` (2/2) and `workos.integration.spec.ts` org channel isolation + `requireEventPermission` + `revalidateOnDelivery: true`. |
| A9 | passed | `workos.integration.spec.ts` and `workos-sdk.integration.spec.ts`: invalid signature `400`, no-Origin acceptance, idempotency, `revocationStore` update blocking immediate WS reconnect with unexpired JWT, role refresh rotation, and `onRevocation` fan-out hook. |
| A10 | passed | `workos-react.unit.spec.tsx` (5/5): mount hydration, `onBeforeReconnect` terminal `401` non-retry + wake claim-change re-init, `ClientEvents.INITIALIZED` eviction recovery, `switchOrganization` + `BroadcastChannel`, and `logout()` close-before-navigate. |
| A11 | passed | Local `lint`, `typecheck`, `test:unit` (1,898/1,898), `test:browser` (25/25), plus GitHub Actions CI run `46918704496` passing all 5 jobs (`CI (typeferry-ts)` including MongoDB and Redis containers and `verify-release-package.mjs`, `CI (template)`, `CI (typeferry-go)`, `CI (typeferry-py)`, `CI (typeferry-rs)`). |
| A12 | passed | `docs/typescript/workos.md`, `docs/typescript/authentication.md`, and `docs/README.md` audited against emitted `dist/workos/*` exports. |
| A13 | passed | `fake-workos.unit.spec.ts` (6/6) and packed consumer smoke without `@workos-inc/node`. |
| A14 | passed | `workos-sdk.integration.spec.ts` (1/1) exercising real `@workos-inc/node` v12.4.1 (`iron-webcrypto`, `RS256` JWKS, refresh rotation, `getLogoutUrl`, HMAC-SHA256 `webhooks.constructEvent`) against local HTTP harness. |

Disclosed external checks not run: live WorkOS AuthKit cloud dashboard,
enterprise SSO/SCIM provider login, and cloud webhook delivery remain
operator-run checks against a live WorkOS tenant.
