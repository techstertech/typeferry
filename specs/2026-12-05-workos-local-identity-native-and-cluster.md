---
status: shipped
project: typeferry
project-root: /Users/leonardo/Repositories/typeferry
created: 2026-12-05
updated: 2026-12-05
owner: typescript-runtime
related-specs:
  - specs/2026-12-02-workos-auth-plugin.md
decision:
supersedes:
superseded-by:
implementation:
  commits:
    - 8166c7e
    - 03dea45
  pull-request:
---

# WorkOS Local Principal Resolution, Native iOS BFF, Redis Cluster Revocation, and HTTP Session Helpers

## Outcome

TypeScript TypeFerry applications using `typeferry/workos/server`, `typeferry/workos/react`, and `typeferry/workos/testing` gain four opt-in capabilities with zero breaking changes for existing web BFF (Backend for Frontend) callers and zero `PROTOCOL.md` wire changes:

1. **Local principal resolution (`resolveLocalUser`)** so `ClientNode.userId` and `ClientNode.context.user` can hold an application's native database user record while preserving immutable `workosUser` and `workosUserId` claims for RBAC (Role-Based Access Control) and webhook eviction.
2. **Native iOS / Capacitor BFF authentication** using PKCE (Proof Key for Code Exchange) S256 system-browser sign-in, Keychain-backed `wos-session` cookies, originless native `POST` CSRF (Cross-Site Request Forgery) policy, single-use WebSocket handshake tickets, and automatic `<WorkOSProvider>` wiring.
3. **Built-in Redis revocation, ticket storage, and cluster eviction** supporting `redis://`, `rediss://`, `valkey://`, and `valkeys://` URLs with optional HMAC-SHA256 signed fan-out envelopes.
4. **Public HTTP session and revocation helpers** on `WorkOSPlugin` so non-RPC Hono routes and streaming media endpoints can resolve `wos-session` cookies and check revocation status directly.

## Problem and evidence

Inspection of the current `typeferry-ts` implementation identified four gaps for applications migrating from custom database-backed user and session stores:

- **Locked `ClientNode.userId` (`typeferry-ts/src/workos/server/plugin.ts`, `typeferry-ts/src/server/client-node.ts`)**: `toWorkOSUser` sets `user._id = raw.id` (the WorkOS user ID, e.g. `user_01...`), and `mergeEnrichedContext` overwrites `enriched.user` back to the WorkOS user. `ClientNode.setUserId()` reads `this.context?.user?._id`, forcing every RPC method, user-scoped channel, and `server.getClientsByUserId` / `server.disconnectUser` call to use WorkOS string IDs instead of existing application primary keys (such as 24-hex ObjectIds or integer/UUID database IDs).
- **Native Capacitor WebView constraints (`typeferry-ts/src/workos/server/routes.ts`, `typeferry-ts/src/client/client-socket.ts`, `typeferry-ts/src/workos/react/workos-provider.tsx`, `typeferry-ts/src/server/transports/websocket-transport.ts`)**:
  - `hasAllowedOrigin` rejects any `POST` to `/refresh` or `/logout` that lacks an `Origin` header, which native `URLSession` HTTP transports omit.
  - Native WebViews running on a local origin (such as `capacitor://localhost`) cannot attach cookies from a native Keychain `URLSession` store to browser `WebSocket` upgrades, while `WebSocketTransport` already forwards `WebSocketHandshake.query` to `handshakeAuthenticator`.
  - `ClientSocket.createSocket()` builds the upgrade URL synchronously with no async hook to acquire a short-lived single-use handshake ticket before opening the socket.
  - `<WorkOSProvider>` assumes relative page-origin `fetch` calls and top-level `window.location.assign(...)` redirects rather than reusing `Client`'s configured `backend.httpOrigin`, `httpFetch`, and native external-browser bridge.
- **In-memory-only revocation (`typeferry-ts/src/workos/server/revocation-store.ts`, `typeferry-ts/src/server/transports/redis-transport.ts`)**: `typeferry/workos/server` ships only `InMemoryWorkOSRevocationStore`, forcing multi-instance deployments to reimplement Redis TTL keys and pub/sub eviction fan-out even though `typeferry/server` already depends on `redis`, implements `normalizeRedisUrl` for `valkey://`/`valkeys://`, and signs cluster envelopes.
- **No non-RPC HTTP session API on `WorkOSPlugin`**: `resolveSealedCookie` and `revocationStore` remain private closures inside `createWorkOSPlugin`, preventing custom Hono HTTP endpoints (file downloads, media streaming, third-party OAuth consent pages) from resolving `wos-session` cookies or verifying live session revocation without duplicating cookie parsing.

### Material uncertainty to verify before implementation

- **`getAuthorizationUrl` PKCE parameters in `@workos-inc/node` v12**: `authenticateWithCode({ codeVerifier, session: { sealSession: true, cookiePassword } })` was verified directly in the installed `@workos-inc/node` v12 bundle (`lib/factory-*.mjs`). Before coding `GET /native/login`, inspect `@workos-inc/node`'s `.d.ts` declarations for `userManagement.getAuthorizationUrl` to confirm exact PKCE option names (`codeChallenge` / `codeChallengeMethod`) and update `WorkOSAuthorizationUrlOptions` in `typeferry-ts/src/workos/server/types.ts` accordingly.

## Scope and non-goals

### In scope

- **Local principal resolution** (`resolveLocalUser`, immutable `workosUser` / `workosUserId`, optional `localUserId` on `WorkOSPublicSession`, and an internal `Map<workosUserId, Set<ClientNode>>` index for webhook/session eviction).
- **Native iOS / Capacitor BFF support**:
  - `WorkOSPluginOptions.native` configuration (`redirectUris`, `wsTicketTtlMs`, `wsTicketStore`).
  - `GET <routePrefix>/native/login`, `POST <routePrefix>/native/exchange`, and `POST <routePrefix>/ws-ticket`.
  - Originless `POST` CSRF guard when `native` is enabled.
  - Single-use WebSocket ticket validation in `wsOptions.handshakeAuthenticator`.
  - `WebSocketOptions.resolveHandshakeQuery` in `ClientSocket` with a monotonic `connectGeneration` race fence.
  - `<WorkOSProvider>` automatic reuse of `Client`'s `httpOrigin` and `httpFetch` plus optional `native` adapter props.
- **Redis stores and cluster eviction**:
  - `RedisWorkOSRevocationStore` and `RedisWorkOSWebSocketTicketStore` implementing `WorkOSRevocationStore` and `WorkOSWebSocketTicketStore`.
  - Optional cluster eviction pub/sub (`clusterRevocation` option and/or `attachWorkOSClusterRevocation` helper) supporting `valkey://`/`valkeys://` URLs and optional HMAC-SHA256 signing.
- **Public HTTP helpers on `WorkOSPlugin`**: `resolveRequestSession` and `isSessionRevoked`.
- **Testing & docs**: `createFakeWorkOS()` PKCE + `authenticateWithCode({ codeVerifier })` parity in `typeferry/workos/testing`, Tier 1/2/3 tests, and updates to `docs/typescript/workos.md`.

### Non-goals

- Changes to `PROTOCOL.md` or cross-language parity in `typeferry-py` or `typeferry-go`.
- Breaking changes to existing `createWorkOSPlugin`, `<WorkOSProvider>`, or `ClientSocket` callers that omit the new options.
- A native Swift `URLSessionWebSocketTask` transport.
- Embedded non-browser credential forms (in-app OTP, native biometric passkey prompts, or password login routes).
- Android or Electron runtime verification.

## Contracts

### 1. Local principal resolution and immutable WorkOS identity

#### Types and context shape

```ts
export type WorkOSLocalUser = Record<string, unknown> & {
  readonly _id: string
}
```

- `WorkOSAuthContext` extends its current fields with:
  - `readonly workosUser: WorkOSUser`
  - `readonly workosUserId: string`
- `WorkOSPublicSession` retains `user: WorkOSUser` (never leaking server-only fields returned by `resolveLocalUser`) and adds optional `readonly localUserId?: string`.
- `WorkOSPluginOptions` adds:

```ts
readonly resolveLocalUser?: (
  context: WorkOSAuthContext,
) => WorkOSLocalUser | false | null | Promise<WorkOSLocalUser | false | null>
```

#### Resolution order and immutability invariants

1. `createWorkOSPlugin` constructs the base `WorkOSAuthContext` with `workosUser = toWorkOSUser(rawUser)`, `workosUserId = rawUser.id`, and `user = workosUser`.
2. After denylist and organization staleness checks pass, if `resolveLocalUser` is configured, the plugin calls `resolveLocalUser(baseContext)`.
   - Returning `false`, `null`, missing/empty `_id`, or throwing rejects authentication (`authenticated: false`).
   - Otherwise, `context.user` becomes the returned `WorkOSLocalUser` (with `_id` coerced to string if needed only at validation), causing `ClientNode.setUserId()` to set `client.userId = String(localUser._id)`.
   - `WorkOSPublicSession.localUserId` is populated with `String(localUser._id)` when `resolveLocalUser` is configured.
3. If `enrichContext` is configured, it runs after `resolveLocalUser` and receives the resolved context. Returning `false` or throwing fails closed.
4. Merging `enrichContext` preserves all core fields immutably: `provider`, `user` (the resolved local user or `workosUser`), `workosUser`, `workosUserId`, `sessionId`, `organizationId`, `role`, `roles`, `permissions`, and `impersonator`. Neither `resolveLocalUser` nor `enrichContext` may overwrite these keys.
5. When `resolveLocalUser` is omitted, `context.user === context.workosUser` (`_id === workosUser.id`) and `localUserId` is omitted from `WorkOSPublicSession`, preserving 100% backward compatibility.

#### Plugin-internal WorkOS user index for eviction

When `resolveLocalUser` is used, `server.getClientsByUserId(...)` and `server.disconnectUser(...)` index nodes by local `_id`, whereas WorkOS webhooks carry `workosUserId`. Therefore, during `plugin.attach(server)`:

- Maintain an internal `Map<string, Set<ClientNode>>` keyed by `context.workosUserId` on `ServerEvents.AUTHENTICATION` and clean up on `ServerEvents.DISCONNECT` (and when a node re-authenticates).
- `evictSession(sessionId, workosUserId?)`, `evictUser(workosUserId)`, and `evictOrganizationMember(workosUserId, organizationId)` query this internal index when `workosUserId` is provided (scanning `server.allClients` as a fallback when `evictSession` omits `workosUserId`).

---

### 2. Native iOS / Capacitor BFF authentication

#### Server plugin options and ticket store contract

```ts
export interface WorkOSWebSocketTicketRecord {
  readonly workosUser: WorkOSUser
  readonly sessionId: string
  readonly organizationId: string | null
  readonly role: string | null
  readonly roles: readonly string[]
  readonly permissions: readonly string[]
  readonly impersonator?: WorkOSImpersonator
  readonly issuedAtMs: number
}

export interface WorkOSWebSocketTicketStore {
  issue(
    ticketHash: string,
    record: WorkOSWebSocketTicketRecord,
    ttlMs: number,
  ): void | Promise<void>
  consume(
    ticketHash: string,
  ): WorkOSWebSocketTicketRecord | null | Promise<WorkOSWebSocketTicketRecord | null>
}

export interface WorkOSNativeOptions {
  /** Exact allowlist of custom-scheme or app callback URIs (non-empty). */
  readonly redirectUris: readonly string[]
  /** Ticket lifetime in milliseconds. Default: `30_000`. Valid range: `1_000..120_000`. */
  readonly wsTicketTtlMs?: number
  /** Single-use ticket store. Defaults to bounded `InMemoryWorkOSWebSocketTicketStore`. */
  readonly wsTicketStore?: WorkOSWebSocketTicketStore
}
```

- `WorkOSPluginOptions` adds `readonly native?: WorkOSNativeOptions`.
- `validatePluginOptions` rejects an empty `native.redirectUris`, invalid URIs (any URI with whitespace, control chars, or missing scheme), or out-of-range `wsTicketTtlMs` (`1_000` to `120_000` ms).
- `WorkOSWebSocketTicketRecord` must never store `accessToken`, `refreshToken`, or `sealedSession`.
- `InMemoryWorkOSWebSocketTicketStore` enforces bounded capacity (`maxEntries`, default `10_000`), deletes expired entries, and deletes any ticket atomically on `consume(ticketHash)`.

#### Native HTTP routes (mounted only when `options.native` is configured)

All routes apply `Cache-Control: no-store` and `Pragma: no-cache`.

| Route | Method | Validation & Behavior | Response |
| --- | --- | --- | --- |
| `<prefix>/native/login` | `GET` | Validates exact `redirectUri` membership in `native.redirectUris`, `codeChallenge` matching `/^[A-Za-z0-9_-]{43,128}$/`, `codeChallengeMethod === 'S256'`, `state` (`1..512` chars, no control chars), and optional `organizationId` / `screenHint` via `resolveLoginOptions`. Builds WorkOS authorization URL with PKCE challenge and `redirectUri` (or server proxy URI — see note below). | `302` redirect to WorkOS AuthKit (`400` JSON on invalid params). |
| `<prefix>/native/exchange` | `POST` | Originless native `POST` guard (see below). Validates JSON `{ code, codeVerifier, redirectUri }` with exact `redirectUri` allowlist check and RFC 7636 `codeVerifier` (`/^[A-Za-z0-9._~-]{43,128}$/`). Calls `authenticateWithCode` with `codeVerifier` and `session: { sealSession: true, cookiePassword }`. Runs `onLogin` (with resolved local user if configured), records minted cookie, sets `wos-session` cookie (`Set-Cookie`). | `200` `{ authenticated: true, session: WorkOSPublicSession }` (`400`/`401`/`403`/`500` on failure; never raw tokens). |
| `<prefix>/ws-ticket` | `POST` | Originless native `POST` guard. Reads `wos-session` cookie and runs `resolveSealedCookie(..., { allowRefresh: true })`. Emits rotated `Set-Cookie` on refresh (or clears invalid cookie). Generates 256-bit CSPRNG `base64url` ticket, stores `sha256(ticket)` in `wsTicketStore` for `wsTicketTtlMs`. | `200` `{ ticket, expiresAt }` (`401` if unauthenticated, `503` on retryable refresh error). |

> **Redirect URI note**: Depending on whether WorkOS AuthKit accepts custom app scheme `redirectUri` directly in the environment or routes through an HTTPS callback, `GET /native/login` and `POST /native/exchange` must ensure the exact `redirectUri` passed to `getAuthorizationUrl` matches the `redirectUri` verified against `native.redirectUris` (and passed to `authenticateWithCode` if required by WorkOS). Confirm exact WorkOS custom-scheme redirect support in `@workos-inc/node` v12 during implementation.

#### Originless native `POST` policy

When `options.native` is omitted:
- Existing strict `Origin` allowlist check remains unchanged on `/refresh`, `/switch-organization`, and `/logout`.

When `options.native` is configured:
- Applies to `POST /refresh`, `POST /switch-organization`, `POST /logout`, `POST /native/exchange`, and `POST /ws-ticket`:
  1. If any `Origin` header is present: reject duplicate/comma-separated headers and require exact membership in `allowedOrigins` (note: native WebView origins such as `capacitor://localhost` may be listed in `allowedOrigins` only if explicitly configured by the application; native `URLSession` strips `Origin`).
  2. If `Origin` is absent: reject if `Sec-Fetch-Site` is `'cross-site'`; otherwise allow (native `URLSession` requests omit `Origin`).

#### WebSocket handshake with tickets (`wsOptions.handshakeAuthenticator`)

1. If `allowQueryToken` remains `false`, query `?token=` is never accepted.
2. Inspect both `Cookie` (`wos-session`) and `handshake.query.ticket`:
   - If **both** a `wos-session` cookie and `?ticket=` are present, reject (`false`) — never choose between conflicting credentials.
   - If `?ticket=` is present:
     - Fail closed (`false`) if `options.native` is not enabled or `ticket` fails length/charset bounds (`1..512`, URL-safe base64).
     - Atomically consume `sha256(ticket)` from `wsTicketStore`. Missing or expired record returns `false`.
     - Check `revocationStore.isSessionRevoked(record.sessionId)`, `isOrgMembershipStale(context, record.issuedAtMs)`, live `options.isSessionRevoked`, `options.resolveLocalUser`, and `options.enrichContext`.
     - Return the finalized `WorkOSAuthContext` (with `workosUserId` and `sessionId` so webhook/logout eviction closes native sockets immediately).
   - Otherwise, authenticate `wos-session` via read-only `resolveSealedCookie(..., { allowRefresh: false })`.

#### `ClientSocket` async handshake query hook (`typeferry-ts/src/client/`)

- Extend `WebSocketOptions` with:
  ```ts
  readonly resolveHandshakeQuery?: () =>
    | Record<string, string>
    | undefined
    | Promise<Record<string, string> | undefined>
  ```
- Add a setter or update method on `ClientSocket` (or read via `client.options.ws`) so `<WorkOSProvider>` can install/clear the resolver dynamically without re-instantiating `Client`.
- Guard async resolution in `ClientSocket.connect()` / `scheduleReconnect()` with a monotonic `connectGeneration` counter:
  - `disconnect()`, `close()`, or any newer `connect()` increments `connectGeneration`.
  - If `connectGeneration` changed or `this.stopped` is true when `resolveHandshakeQuery()` resolves or throws, abort opening the `WebSocket`.
  - If `resolveHandshakeQuery()` throws while still active, emit an error / schedule normal reconnect backoff without leaking an unhandled rejection.
  - Strip or reject reserved keys (`token`, `uuid`, `meta`) returned by `resolveHandshakeQuery()`.

#### `<WorkOSProvider>` native & non-page-origin support (`typeferry-ts/src/workos/react/`)

- Default HTTP base origin resolution:
  - When `routePrefix` is a relative path (e.g. `'/oauth/workos'`), resolve requests against `client.clientHttp.host` when `client.options.backend` is configured (or when `client.clientHttp.host` differs from `window.location.origin`), falling back to `routePrefix` directly in standard same-origin web apps.
- Default `fetchImpl`:
  - If `fetchImpl` prop is omitted, default to `client.options.httpFetch ?? globalThis.fetch.bind(globalThis)`.
- Optional `native` prop on `WorkOSProviderProps`:
  ```ts
  readonly native?: {
    readonly redirectUri: string
    readonly authenticate: (options: {
      readonly url: string
      readonly callbackScheme: string
    }) => Promise<{ readonly url: string }>
    readonly clearNativeSession?: () => Promise<void>
  }
  ```
- When `native` is supplied to `<WorkOSProvider>`:
  - `login(opts)` generates an RFC 7636 PKCE verifier + S256 challenge + CSPRNG `state` via Web Crypto (`crypto.subtle` / `crypto.getRandomValues`), opens `${baseUrl}${routePrefix}/native/login?...` via `native.authenticate({ url, callbackScheme })`, validates returned `state` and extracts `code`, posts `{ code, codeVerifier, redirectUri }` to `${baseUrl}${routePrefix}/native/exchange` via `fetchImpl`, commits the returned `WorkOSPublicSession`, and calls `client.setContextAndReInit({})`.
  - Installs `resolveHandshakeQuery` on `client.clientSocket` to `POST ${baseUrl}${routePrefix}/ws-ticket` before WebSocket connects/reconnects when authenticated, returning `{ ticket }` (clearing on unmount or logout).
  - `logout(opts)` calls `POST ${baseUrl}${routePrefix}/logout`, clears local session state, invokes `native.clearNativeSession?.()` if provided, and re-initializes the client without navigating the WebView to a hosted logout URL unless a safe native handler is requested.

---

### 3. Built-in Redis revocation store, ticket store, and cluster eviction

#### Structural Redis client contract

Define a narrow structural `WorkOSRedisLike` interface in `typeferry/workos/server` (satisfied by `node-redis` v4+ clients without requiring runtime imports when unused):

```ts
export interface WorkOSRedisLike {
  get(key: string): Promise<string | null>
  set(
    key: string,
    value: string,
    options?: { readonly PX?: number },
  ): Promise<unknown>
  getDel?(key: string): Promise<string | null>
  del?(key: string | string[]): Promise<number>
  eval?(
    script: string,
    options: { readonly keys: string[]; readonly arguments: string[] },
  ): Promise<unknown>
  publish?(channel: string, message: string): Promise<number>
  subscribe?(
    channel: string,
    listener: (message: string, channel: string) => void,
  ): Promise<unknown>
  unsubscribe?(channel?: string): Promise<unknown>
}
```

- Reuse `normalizeRedisUrl` from `typeferry-ts/src/server/transports/redis-transport.ts` in any URL helper so `valkey://` and `valkeys://` normalize identically to `redis://` and `rediss://`.

#### `RedisWorkOSRevocationStore`

- Implements `WorkOSRevocationStore`:
  - `markSessionRevoked(sessionId, ttlMs)`: `SET <prefix>revoked:session:<sessionId> "1" PX <ttlMs>`
  - `isSessionRevoked(sessionId)`: returns `Boolean(await client.get(...))` (never catches silently to `false`; errors propagate so `plugin.ts` fails closed).
  - `markOrgMemberInvalidated(userId, organizationId, invalidatedAtMs, ttlMs)`: stores monotonic maximum timestamp (using Lua `eval` when available, or read-compare-`SET PX`) under `<prefix>org-invalidated:<encodeKey(userId)>:<encodeKey(organizationId)>`.
  - `getOrgMemberInvalidatedAt(userId, organizationId)`: parses finite integer timestamp or returns `null`.
- Default `keyPrefix`: `'typeferry:workos:'`.

#### `RedisWorkOSWebSocketTicketStore`

- Implements `WorkOSWebSocketTicketStore`:
  - `issue(ticketHash, record, ttlMs)`: `SET <prefix>ws-ticket:<ticketHash> <json> PX <ttlMs>`.
  - `consume(ticketHash)`: atomically reads and deletes via `client.getDel(key)` (or atomic Lua `GET` + `DEL` script fallback if `getDel` is absent), validates parsed JSON schema, checks `issuedAtMs + ttlMs` bounds if stored, and returns `null` when missing or malformed.

#### Cluster eviction pub/sub (`attachWorkOSClusterRevocation` / `clusterRevocation`)

- Option on `WorkOSPluginOptions` (or standalone helper `createWorkOSRedisClusterSync(...)`):
  ```ts
  export interface WorkOSClusterRevocationOptions {
    readonly pub: WorkOSRedisLike
    readonly sub: WorkOSRedisLike
    readonly channel?: string // default: 'typeferry:workos:revocation'
    readonly signingSecret?: string
  }
  ```
- Each instance generates a random `instanceId` (`crypto.randomUUID()`).
- Outbound events (`session.revoked`, `organization_membership.deleted`, `organization_membership.updated`, `logout`, `user.evicted`) are serialized with `{ instanceId, event, sig? }`, where `sig` is an HMAC-SHA256 hex digest verified with `timingSafeEqual` when `signingSecret` is configured.
- Inbound events from a different `instanceId` validate signature and schema, then call `plugin.evictSession(...)`, `plugin.evictUser(...)`, or `plugin.evictOrganizationMember(...)` locally.
- Unsubscribes cleanly on `ServerEvents.CLOSE` / `server.close()`.

---

### 4. Public HTTP session and revocation helpers on `WorkOSPlugin`

Extend `WorkOSPlugin` with two non-breaking methods:

```ts
export interface WorkOSRequestSessionOptions {
  /** Allow single-flight refresh when access JWT expired. Default: `false`. */
  readonly allowRefresh?: boolean
}

export interface WorkOSResolvedRequestSession {
  readonly authenticated: boolean
  readonly context: WorkOSAuthContext | null
  readonly publicSession: WorkOSPublicSession | null
  /** Present when refresh succeeded and caller did not supply `res`. */
  readonly setCookieHeader?: string
}

export interface WorkOSPlugin {
  // existing members...
  resolveRequestSession(
    req: { readonly headers: { readonly cookie?: string | readonly string[] } },
    res?: { setHeader(name: string, value: string): void },
    options?: WorkOSRequestSessionOptions,
  ): Promise<WorkOSResolvedRequestSession>
  isSessionRevoked(sessionId: string): Promise<boolean>
}
```

- `resolveRequestSession` parses `cookieConfig.name` from `req.headers.cookie`, calls `resolveSealedCookie(sealedCookie, { allowRefresh: options?.allowRefresh ?? false })`, applies rotated or cleared `Set-Cookie` headers to `res` when `res` is supplied (and surfaces `setCookieHeader` when rotated), and returns `{ authenticated, context, publicSession }` without exposing raw tokens or sealed cookies.
- `isSessionRevoked(sessionId)` delegates to `isSessionInDenylist(sessionId)` and fails closed (`true`) if `revocationStore` throws.

## Design

```text
Web Browser                                 iOS Capacitor (capacitor://localhost)
  |                                           |
  | GET /oauth/workos/login                   | PKCE (S256) + ASWebAuthenticationSession
  | -> WorkOS AuthKit -> /callback            | -> GET /oauth/workos/native/login
  | <- Set-Cookie: wos-session (HttpOnly)     | <- custom-scheme callback (?code&state)
  |                                           | -> POST /oauth/workos/native/exchange
  |                                           |    (Keychain URLSession; originless guard)
  |                                           | <- Set-Cookie: wos-session (HttpOnly)
  |                                           |
  | WS Upgrade (cookie: wos-session)          | POST /oauth/workos/ws-ticket (cookie)
  |                                           | <- { ticket, expiresAt } (30s, single-use)
  |                                           | WS Upgrade (?ticket=..., NO cookie)
  +---------------------+---------------------+
                        |
                        v
            WorkOSPlugin (Server)
              |-- 1. Authenticate wos-session OR consume sha256(ticket)
              |-- 2. Check RedisWorkOSRevocationStore + org staleness
              |-- 3. resolveLocalUser(workosCtx) -> app User (_id -> client.userId)
              |-- 4. enrichContext(ctx) (cannot overwrite core/workos fields)
              `-- 5. Index ClientNode by workosUserId for O(1) eviction
                        ^
                        | Redis Pub/Sub (HMAC-signed revocation event)
            POST /oauth/workos/webhook OR POST /oauth/workos/logout
```

## Security and data

- **No browser JWTs or raw tokens**: Neither `workosUser` nor `WorkOSPublicSession` nor `WorkOSWebSocketTicketRecord` ever contains WorkOS access tokens, refresh tokens, sealed sessions, or `cookiePassword`.
- **PKCE + Confidential Client**: `POST /native/exchange` requires both the WorkOS API key (`clientSecret` via `@workos-inc/node`) and the RFC 7636 `codeVerifier` matching `codeChallenge`, bound to an exact allowlisted `redirectUri`.
- **Single-use hashed WebSocket tickets**: Raw tickets are returned once over TLS in a `no-store` `POST` response, stored only as SHA-256 digests with a short TTL (`30s` default), atomically deleted on first use, and rejected if accompanied by a `wos-session` cookie.
- **Originless `POST` boundary**: When `native` is enabled, missing `Origin` is accepted only when `Sec-Fetch-Site !== 'cross-site'`. Any present `Origin` header (even on native WebViews) is still validated strictly against `allowedOrigins`, preventing cross-origin form/fetch CSRF from arbitrary browser tabs.
- **Public vs. server principal isolation**: `resolveLocalUser` fields populate `ClientNode.context.user` on the server only; `WorkOSPublicSession` exposes only `WorkOSUser` and `localUserId`.
- **Fail-closed stores and lookups**: Errors in `revocationStore`, `wsTicketStore`, `resolveLocalUser`, `enrichContext`, or webhook signature verification deny access or eviction-check failure rather than falling back to authenticated state.
- **Zero TypeFerry schema changes**: TypeFerry adds no database schemas or migrations; applications own any mapping field (such as an external user ID column) in their own database.

## Acceptance criteria

1. **Local principal resolution**: When `resolveLocalUser` returns `{ _id: 'local_123', role: 'admin' }`, `client.userId` equals `'local_123'`, `client.context.user` equals that local record, `getWorkOSContext(client)` still returns immutable `workosUserId: 'user_...'` and `sessionId`, `GET /oauth/workos/session` returns `localUserId: 'local_123'` without leaking extra fields from the local record, and `workos.evictUser('user_...')` / webhook `session.revoked` still disconnects that node.
2. **Local resolution failure**: Returning `false`, `null`, or throwing from `resolveLocalUser` rejects both HTTP RPC (`/__h`), `resolveRequestSession`, `/native/exchange`, and WebSocket upgrades with unauthenticated status.
3. **Native PKCE exchange**: A valid `GET /native/login` -> code -> `POST /native/exchange` flow sets `wos-session`, runs `onLogin`, returns `{ authenticated: true, session }`, and rejects mismatched `codeVerifier`, mismatched `redirectUri`, or unallowlisted `redirectUri`.
4. **Originless native `POST` guard**: With `native` configured, `POST /refresh`, `/logout`, `/native/exchange`, and `/ws-ticket` accept missing `Origin` when `Sec-Fetch-Site` is absent/`same-origin`/`none`, reject `Sec-Fetch-Site: cross-site` with `403`, and reject any non-allowlisted `Origin` with `403`. With `native` omitted, missing `Origin` still returns `403`.
5. **Single-use WebSocket ticket**: `POST /ws-ticket` issues a ticket usable exactly once on WebSocket upgrade; a second upgrade with the same ticket or an expired ticket fails; an upgrade sending both `wos-session` cookie and `?ticket=` fails; and a subsequent `session.revoked` webhook or `logout` evicts the active ticket-authenticated WebSocket immediately.
6. **`ClientSocket` generation fence**: Calling `client.disconnect()` or a second `client.connect()` while `resolveHandshakeQuery` is pending prevents the superseded socket from opening.
7. **`<WorkOSProvider>` native integration**: On a client configured with `backend` + `httpFetch` + `native` props, `<WorkOSProvider>` sends `/session`, `/refresh`, `/logout`, and `/ws-ticket` requests to `backend.httpOrigin` via `httpFetch`, drives `login()` through `native.authenticate` + `/native/exchange`, and reconnects WebSockets using fresh single-use tickets.
8. **Redis revocation, ticket store, and cluster eviction**: Using `RedisWorkOSRevocationStore` and `RedisWorkOSWebSocketTicketStore` (including `valkey://` normalization), session revocations, org invalidations, and single-use ticket consumption enforce TTLs and atomicity across two separate `Server` + `WorkOSPlugin` instances, and a webhook delivered to instance A disconnects the active WebSocket on instance B.
9. **Public HTTP helpers**: `workos.resolveRequestSession(req, res, { allowRefresh: true })` returns the resolved `WorkOSAuthContext` (including `resolveLocalUser`), writes rotated `Set-Cookie` headers to `res`, and `workos.isSessionRevoked(sessionId)` returns `true` for revoked sessions and fails closed on store errors.

## Risks and recovery

- **WorkOS custom-scheme `redirectUri` support**: If WorkOS Dashboard restricts custom URI schemes in some environments, `GET /native/login` and `POST /native/exchange` can support an HTTPS intermediate callback redirect; verify `@workos-inc/node` v12 `.d.ts` before coding.
- **Redis outage**: `RedisWorkOSRevocationStore` and `RedisWorkOSWebSocketTicketStore` fail closed when Redis is unreachable, blocking new logins/upgrades/eviction-checked RPCs until Redis recovers rather than allowing revoked sessions through.
- **Incremental rollback**: All four features are opt-in via new options (`resolveLocalUser`, `native`, `clusterRevocation`, `Redis*` classes, `resolveRequestSession`). Existing callers that omit them experience unchanged runtime behavior.

## Execution checklist

- [x] Inspect `@workos-inc/node` v12 `.d.ts` for `getAuthorizationUrl` PKCE options and update `typeferry-ts/src/workos/server/types.ts` and `typeferry-ts/src/workos/shared/types.ts`.
- [x] Implement `resolveLocalUser`, immutable `workosUser` / `workosUserId`, `localUserId`, and internal `workosUserId -> Set<ClientNode>` eviction index in `plugin.ts` and `routes.ts`.
- [x] Implement `InMemoryWorkOSWebSocketTicketStore`, `/native/login`, `/native/exchange`, `/ws-ticket`, originless native `POST` guard, and ticket handshake auth in `routes.ts`, `plugin.ts`, and a new `ticket-store.ts`.
- [x] Add `WebSocketOptions.resolveHandshakeQuery` with `connectGeneration` race fencing in `client-socket.ts` and wire `basePrefix` / `httpFetch` / `native` support into `<WorkOSProvider>`.
- [x] Implement `RedisWorkOSRevocationStore`, `RedisWorkOSWebSocketTicketStore`, and `clusterRevocation` pub/sub fan-out (with `valkey://` normalization and HMAC signing), and export them from `typeferry/workos/server`.
- [x] Expose `resolveRequestSession` and `isSessionRevoked` on `WorkOSPlugin`.
- [x] Extend `createFakeWorkOS()` in `typeferry/workos/testing` with PKCE `codeChallenge` / `codeVerifier` support, add Tier 1/2/3 tests covering all acceptance criteria, and update `docs/typescript/workos.md`.

## Verification results

- `just verify-release` on `0.21.0` (`typeferry-ts` release gate): passed (`lint`, `typecheck`, `test:unit` 162 files / 2024 tests, `test:integration` 17 files / 116 tests against MongoDB and Redis, `test:browser` 5 Chromium files / 25 tests, `build`, `verify:consumer`, and `verify-release-package.mjs` for `typeferry@0.21.0`, 676 files / 416,637 bytes).
- `just audit-npm-dependencies`: passed with `0` vulnerabilities across `typeferry-ts` and `template`.
- GitHub Release `v0.21.0` (commit `03dea45`, workflow run `47553462981`): published and verified with `gh attestation verify` for SLSA v1 provenance (online and offline `--bundle`) and SPDX SBOM (`SHA-256`: `38e57082f47f53b6d503a41a354e49a3d0fd1f16feadb81cbc656a2137fbdb02`).
