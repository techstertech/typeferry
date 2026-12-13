---
status: implemented
project: typeferry
project-root: /Users/leonardo/Repositories/typeferry
created: 2026-12-10
updated: 2026-12-13
owner: typeferry-ts
decision:
supersedes:
superseded-by:
implementation:
  commits:
    - 5175be0
    - 87a496a
    - 1ddc7ec
    - f7d0fa4
    - 2024a92
    - 2cda8d6
    - a14e51b
    - 139a5b2
    - a4122ae
  pull-request:
---

# Application Platform Extraction Waves (`v0.31.0`–`v0.38.0`)

## Outcome

TypeFerry absorbs generic build, test, server lifecycle, session, native passkey, cluster presence, MongoDB parity, connectivity, and opt-in PWA shell infrastructure across seven backward-compatible minor releases (`v0.31.0` through `v0.38.0`; `v0.36.0`/`v0.36.1` shipped standalone typecheck orchestration and client-safe live-types isolation) so full-stack TypeScript applications need zero framework workarounds or duplicated runtime plumbing.

## Problem and evidence

Audit of current TypeFerry TypeScript surfaces (`typeferry@0.30.0`) against production consumer needs identified recurring infrastructure reimplemented in application code and configuration:

1. **Test and build configuration (`typeferry-ts/src/application/`)**:
   - `test-config.ts` attaches `createDecoratorTransformPlugin()` to the `integration` project (`line 41`) but omits it from `unit` (`line 28`), forcing applications using `typeferry/server/decorators` or `typeferry/mongodb/decorators` to maintain Babel transform dependencies for unit tests.
   - `eslint-config.ts` (`DEFAULT_ESLINT_IGNORES`, lines 44–58) excludes `ios/DerivedData/**` and `ios/**/output/**` but omits `ios/SourcePackages/**` introduced by `client.targets.ios.release.sourcePackagesDir`, lacks a default `TypeFerry` global declaration, and leaves client-to-server import restrictions to each app. `format.ts` does not share the same generated-directory ignore defaults.
   - `run-tests.ts` and `test-config.ts` lack built-in `VITEST_BROWSER` selection, CI worker caps, and a browser CI exit-hang guard, and the package lacks `typeferry typecheck`, `tsconfig` presets, `client.targetAliases`, and `typeferry clean`.
2. **Server startup, decorators, and invocation (`typeferry-ts/src/server/`)**:
   - `server.ts` (`setupHttpListening()`, lines 180–188) binds the listening HTTP socket inside `new Server(...)`, forcing applications to disable `acceptConnections` and guard async route registration until startup completes.
   - `Server` exposes `httpTransport` without typed Hono `authMiddleware` / `contextMiddleware` exports, lacks a built-in readiness route or shutdown/work-drain coordinator, lacks `@Sensitive()` decorator + `METHOD_EXECUTION` redaction, lacks an in-process `server.invoke(...)` API, lacks generic `ClientNode<TContext>`, lacks declarative `rateLimit.shouldBypass`, supports only `exceptUuid` rather than predicate `disconnectClients`, and does not emit typed transport errors on connection loss.
3. **Test harness and CLI operations (`typeferry-ts/src/testing/`, `src/application/`)**:
   - Applications reimplement direct server-method test callers (`ClientNode` setup + `EJSON` round-trip), Hono loopback `connInfo` wrappers, HTTP `/__h` test callers, Vitest Browser CDP coordinate helpers, CI-namespaced MongoDB disposable database lifecycle alongside `src/mongodb/test/mongodb-test-utility.ts`, Node security-release floor + resilient `npm audit` runners, and container server-runtime dependency closure extraction alongside `server-build.ts`.
4. **React lifecycle, session recovery, and WebSocket auth (`typeferry-ts/src/react/`, `src/auth/`)**:
   - `src/react/components/client-provider.tsx` closes `Client` on cleanup, breaking under React `<StrictMode>` double-mount unless guarded cleanly.
   - `src/react/hooks/use-token-refresh.tsx` tears down `visibilityManager.onBeforeReconnect` when an expired access token flips `authenticated` to `false`.
   - `src/auth/` lacks a pre-dispatch session admission gate (`beforeDispatch`), single-flight coalescing / socket reauthentication, cookie-backed session restore retry/classification helpers, server WebSocket dual header/query authentication with bounded expiry and periodic revocation rechecks, and a Hono native-auth route factory around `NativeAuthHandoff`.
5. **Native iOS passkeys and server WebAuthn (`typeferry-ts/src/native/`, `src/auth/`)**:
   - `src/native/templates/` handles `TypeFerryHTTPSession`, `TypeFerryKeychain`, wake locks, file staging, and sharing, but lacks first-class iOS Passkeys/WebAuthn Swift templates, AASA (`/.well-known/apple-app-site-association`) route helper, store-injected WebAuthn ceremony handlers, and lazy web/native client helpers (`nativeHttpFetch`, `onNativeBackground`, `keepNativeScreenAwake`, `downloadFile`, unified passkey hooks).
6. **Cluster presence and MongoDB parity (`typeferry-ts/src/mongodb/`, `src/server/`)**:
   - `RedisTransport` handles event pub-sub across replicas, but `Server` exposes no Redis-backed cluster client/node presence inspection.
   - `src/mongodb/migrations.ts` owns execution and locking, yet lacks CLI scaffolding (`typeferry migrate create`), a lightweight registry, and opt-in stale-lock recovery.
   - `src/mongodb/live/` and `change-streams.ts` lack parity with standalone resilient change streams (resume-token reconnect loops, dot-notation `excludeFields`, timestamp-only suppression, soft-delete filtering, multi-channel fan-out, and structural collection adapters), incremental collection sync (`synchronizeDocuments` / `SyncResult<T>`), and `createUpdateQuery` / `isObjectIdEqual`.
7. **Connectivity state and opt-in PWA offline shell (`typeferry-ts/src/react/`)**:
   - Apps wrap `useConnectionState()` + `navigator.onLine` into a three-state truth and rebuild generic Vite-aware service-worker warm caching, idle update activation, bounded `SKIP_WAITING`, and crash-resumable owner-scoped offline cleanup journals.

## Scope and non-goals

### In scope
Seven self-contained platform extraction waves shipped sequentially as `v0.31.0` through `v0.38.0` inside `typeferry-ts/` (plus repository docs and `scripts/verify-application-consumer.mjs`), preserving strict consumer isolation and backward compatibility.

### Explicit non-goals
- **No consumer-specific code or metadata**: Never encode consumer application names, signing teams, bundle IDs, domains, product schemas, or private hostnames anywhere in TypeFerry.
- **No ORM/ODM plugins**: Mongoose-specific schema plugins (soft-delete plugins, fractional ordering, computed fields, lean defaults) stay outside `typeferry/mongodb`, which targets the native `mongodb` driver and structural collection interfaces.
- **Deferred optional modules (separate future specs if ever needed)**: TanStack Query adapters, multi-domain SPA routers, SSRF-pinned remote HTTP fetchers, Redis distributed locks/limiters, background job queues/cron schedulers, RFC HTTP byte-range parsers, and camera-exclusive native QR scanner plugins (which require a camera-lease abstraction).
- **No wire protocol changes**: `PROTOCOL.md` message formats and EJSON envelopes remain unchanged unless an explicit compatibility section states otherwise.

## Design

### Wave dependency and release roadmap

```text
  v0.31.0 Wave 1: Build, Lint, Test Config & TypeScript Ergonomics
     |
     +------------------------------+-------------------------------+
     v                              v                               v
  v0.32.0 Wave 2:               v0.33.0 Wave 3:                 v0.37.0 Wave 6:
  Server Lifecycle, @Sensitive, Test Harness, Audit CLI &       Cluster Presence &
  Hono Middleware, server.invoke Runtime Packaging              MongoDB Parity
     |
     v
  v0.34.0 Wave 4: React StrictMode, Session Admission/Recovery & WS Revocation
     |
     +------------------------------+
     v                              v
  v0.35.0 Wave 5:               v0.38.0 Wave 7:
  Native iOS Passkeys, WebAuthn Connectivity & Opt-In PWA
  & Lazy Native Helpers         Offline Shell
```

Every wave maps one-to-one with a single signed `typeferry-ts` minor release (`v0.31.0` through `v0.38.0`; `v0.36.0`/`v0.36.1` shipped typecheck orchestration and live-types isolation), verified by the full `just verify-release` gate and packed-tarball consumer checks before tagging.

## Contracts and wave specifications

### Wave 1 (`v0.31.0`) — Build, Test, Lint, and TypeScript Ergonomics

- **Dependencies**: None (`v0.30.0` baseline).
- **Public API, CLI, and config contracts**:
  - `src/application/test-config.ts`: Add `createDecoratorTransformPlugin()` to the `unit` Vitest project alongside `integration`. Support built-in `VITEST_BROWSER` selection (`chromium | firefox | webkit`), CI worker bounds (`maxWorkers: 1` for `browser` in CI), configurable project timeouts, and a default CI browser completion reporter that cleanly exits headless runs after `onTestRunEnd` if Playwright leaves background handles open.
  - `src/application/config.ts` & `vite-config.ts`: Add typed `client.targetAliases` mapping import strings or patterns to per-target module paths (`web` and configured native targets such as `ios`), prepended cleanly ahead of default aliases. Add opt-in Vite build convenience flags (`build.svgr`, `build.compression`, `build.commitHashDefine`) where zero extra runtime config is needed.
  - `src/application/eslint-config.ts` & `format.ts`: Add `'ios/SourcePackages/**'` to `DEFAULT_ESLINT_IGNORES`, include `TypeFerry: 'readonly'` in default globals, expose an opt-in `boundaryChecks` option (enforcing client-to-server import separation with `allowTypeImports: true`), and mirror generated artifact ignores (`dist/**`, `dist-ssr/**`, `ios/App/App/public/**`, `ios/App/App/capacitor.config.json`, `ios/**/build/**`, `ios/**/output/**`, `ios/DerivedData/**`, `ios/SourcePackages/**`) in `typeferry format` when no overriding patterns conflict.
  - `src/cli/` & `package.json`: Add `typeferry typecheck` (running app TS + config TS projects cleanly), `typeferry clean` (clearing `dist/` and Vite dependency caches), and exported base/config TS presets (`typeferry/tsconfig/base.json`, `typeferry/tsconfig/config.json`). Ensure `package.json#exports` covers all documented subpaths so apps do not require a manual `"typeferry/*"` path mapping in `tsconfig.json`.
  - Auto-route single-file arguments in `typeferry test <path>` based on `.unit.spec.*`, `.integration.spec.*`, or `.browser.spec.*` when no explicit project filter is supplied.
- **Backward compatibility**: All new config keys are optional; existing `extensions.test` / `extensions.vite` / `defineEslintConfig` overrides continue to compose after framework defaults.
- **Acceptance criteria**:
  - Unit test files containing TC39 `@` decorators execute under `typeferry test unit` without application Babel plugins.
  - Browser test suites in CI exit reliably on completion without hanging background processes, and respect `VITEST_BROWSER`.
  - `typeferry lint` and `typeferry format --check` ignore `ios/SourcePackages/**` and Capacitor generated outputs by default.
  - Consumer apps resolve all `typeferry/*` TypeScript subpaths under `moduleResolution: "bundler"` without custom `paths` hacks.
- **Verification methods**: Unit tests covering decorator transforms in `unit`, ESLint/Prettier ignore lists, `targetAliases` resolution, `VITEST_BROWSER`/CI reporter behavior, and `just verify-release` including `scripts/verify-application-consumer.mjs`.

### Wave 2 (`v0.32.0`) — Server Lifecycle, RPC Decorators, Hono Middleware, and In-Process Invocation

- **Dependencies**: Independently deliverable (can follow Wave 1 release).
- **Public API and contracts**:
  - `src/server/server.ts`: Support `listen?: boolean` (default `true` for compatibility; `listen: false` defers socket binding until `await server.start()`), optional built-in readiness route (`healthPath?: string` returning `200` only when `server.ready && server.acceptConnections`, else `503`/`500`), and `server.registerShutdownHook(name, handler)` + signal-coordinated `await server.shutdown({ timeoutMs })` backed by a generic `WorkDrainRegistry` (`track(promise, label?)`, `waitForCompletion(timeoutMs)`, `abortAll()`).
  - `src/server/server.ts` & `src/server/transports/node-hono-transport.ts`: Expose typed Hono middleware properties (`server.httpMiddleware.auth`, `server.httpMiddleware.context`, and `createErrorHandler()`) mapping `PublicError` and `ZodError` cleanly without `unknown` casts.
  - `src/server/decorators/` & `src/server/method.ts`: Add class- and method-level `@Sensitive()` decorator setting `method.isSensitive = true`. Redact sensitive parameters/results automatically on `ServerEvents.METHOD_EXECUTION` events and support optional `slowMethodThresholdMs` diagnostics logging on `ServerOptions`.
  - `src/server/server.ts` & `client-node.ts`: Add typed `server.invoke(methodName, params, { context, authenticated, serialize })` using `ClientNode` and optional EJSON round-tripping. Parameterize `ClientNode<TContext = ClientNodeContext>` generically. Add `rateLimit.shouldBypass?: (node: ClientNode) => boolean`. Add `server.disconnectClients(predicate: (node: ClientNode) => boolean, code?, reason?)`.
  - `src/utils/errors.ts` & `src/client/`: Export typed `ConnectionLostError` and `isTransportError(error)` so callers never sniff error message or stack strings.
- **Backward compatibility**: `new Server(...)` still auto-listens when `listen` is omitted; all new options default safely.
- **Acceptance criteria**:
  - A server initialized with `listen: false` completes async middleware and RPC registration before accepting any TCP connection, and rejects health checks while `acceptConnections === false`.
  - `@Sensitive()` methods automatically redact parameters and results from `METHOD_EXECUTION` telemetry without post-registration loops.
  - In-process callers invoke RPC methods via `server.invoke(...)` with typed context and optional EJSON serialization, without importing internal `ClientNode` internals.
  - Connection drops reject pending requests with an instance satisfying `isTransportError(error) === true`.
- **Verification methods**: Unit and integration suites covering two-phase startup race safety, readiness probe transitions, bounded shutdown drain, `@Sensitive()` redaction, `server.invoke`, `shouldBypass`, `disconnectClients`, and `ConnectionLostError`.

### Wave 3 (`v0.33.0`) — Test Harness, Security Audit CLI, and Container Runtime Packaging

- **Dependencies**: Wave 2 (`server.invoke` and Hono middleware simplify `typeferry/test`).
- **Public API, CLI, and config contracts**:
  - `src/testing/` (`typeferry/test`): Export server-method test caller (`createMethodCaller(server, options)` built on `server.invoke`), Hono loopback helper (`createNodeTestHonoApp()`), HTTP `/__h` EJSON client (`callHttpMethod`, `loginHttpUser`), Vitest Browser CDP iframe coordinate projection helpers (`toBrowserPagePoint`, `waitForBrowserInputFrame`), CI-isolated MongoDB disposable database helpers (`assertTestDatabaseName`, `getTestMongoUri` honoring CI run IDs and `VITEST_POOL_ID`, stale-index cleanup, `clearTestMongoDatabase`, `dropTestMongoDatabase`), and configurable `createIntegrationSetup(options)`.
  - `src/application/` & `src/cli/`: Add `typeferry audit` combining fail-closed Node `engines.node` security-release floor validation against `https://nodejs.org/dist/index.json` (injectable fetcher for deterministic tests) with bounded transient-network retries around `npm audit --audit-level=low --json`.
  - `src/application/server-build.ts` & `config.ts`: Expose `build.server.external` (always including `'vite'`), default `charset: 'utf8'` and `keepNames: true`, run `node --check` on the emitted server bundle when built, add `typeferry package-runtime` (copying exact runtime package closures from `node_modules` into a standalone directory + synthetic `package.json` for distroless/multi-stage Docker images), and add `typeferry smoke client` (serving `dist/client` locally and verifying headless Chromium boots cleanly with zero `pageerror`s).
- **Backward compatibility**: Opt-in CLI commands and additive `typeferry/test` exports; existing test harnesses continue to work unchanged.
- **Acceptance criteria**:
  - Integration tests running concurrently across workers receive isolated disposable MongoDB database names and refuse cleanup of any database name lacking an isolated test marker.
  - `typeferry audit` fails closed when the configured Node engine falls below a known same-major security release, fails immediately on npm vulnerability advisories, and retries only transient registry/network failures.
  - `typeferry package-runtime` produces a minimal `node_modules` tree capable of importing every declared runtime external without development dependencies, and `node --check` rejects corrupt server bundles.
- **Verification methods**: Unit specs using mocked HTTP fixtures for Node release index and `npm audit` retry behavior; integration/browser tests exercising `typeferry/test` helpers; fixture-project check of `package-runtime` and `smoke client`.

### Wave 4 (`v0.34.0`) — React StrictMode, Session Lifecycle, and WebSocket Auth/Revocation

- **Dependencies**: Wave 2 (predicate `disconnectClients` and typed transport errors).
- **Public API and contracts**:
  - `src/react/components/client-provider.tsx`: Make `ClientProvider` safe under React `<StrictMode>` double-mount/unmount cycles so mounted StrictMode trees keep an active socket/client and still close cleanly on real unmount / HMR.
  - `src/react/hooks/use-token-refresh.tsx`: Keep pre-reconnect token refresh and wake recovery active across temporary unauthenticated states while recovery is eligible, instead of clearing `onBeforeReconnect` when an expired token resets `authenticated`.
  - `src/auth/client/`:
    - `SessionAdmission` (`WeakMap<Client, ...>` + `ClientOptions.beforeDispatch` integration): buffers non-control RPCs behind `publishVerifiedSession(...)` with configurable `controlMethods`, honors caller timeouts and `AbortSignal`, and aborts stale work on account switch/logout.
    - `createCoalescingExecutor` + `reauthenticateSession(client)`: single-flight deduplication keyed per client.
    - `SessionRestoreHint` + `attemptSessionRestore`: local restore-eligibility boolean hint (never storing tokens), bounded retry schedule, and explicit classification (`offline | cancelled | terminal-failure | transient-failure | restored`).
  - `src/auth/server/`:
    - `createWebSocketAuthenticator({ verify, getSessionExpiresAt, recheckIntervalMs, lookupTimeoutMs })`: compatible with `ServerOptions.ws.handshakeAuthenticator`, parsing native header tokens vs browser query tokens, rejecting conflicting dual credentials, bounding auth lookup timeouts, and scheduling both exact JWT `exp` closure timers and drift-anchored periodic session-revocation rechecks.
    - `createNativeAuthRoutes(options)`: Hono router built on `NativeAuthHandoff` with `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, 4 KiB body limit, cross-site `sec-fetch-site` / `Origin` checks on cookie endpoints, Zod PKCE schemas, and pluggable live-family revocation hooks.
- **Security invariants**: Never persist bearer/refresh secrets in `localStorage`; fail closed on dual conflicting WS credentials, invalid `Origin` / `sec-fetch-site`, expired sessions, or lookup timeouts; prevent race conditions between token rotation and logout family revocation.
- **Acceptance criteria**:
  - Wrapping an application root in `<StrictMode>` produces one live active session cleanly without leaked duplicate sockets or spurious connection drops.
  - Suspended tabs and native apps waking with an expired access token refresh before reconnecting instead of flashing unauthenticated screens.
  - Revoking a session terminates matching active WebSocket connections on the next recheck tick or immediate `disconnectClients(...)` call.
- **Verification methods**: React Chromium browser tests under `<StrictMode>` for `ClientProvider`, `useTokenRefresh`, and `SessionAdmission`; unit/integration tests for coalesced recovery, cookie restore states, WS dual-credential rejection, expiry/revocation disconnect timers, and native auth route CSRF protections.

### Wave 5 (`v0.35.0`) — Native iOS Passkeys, Server WebAuthn, AASA, and Lazy Native Helpers

- **Dependencies**: Wave 4 (`createNativeAuthRoutes` and `TypeFerryNative` HTTP session lifecycle).
- **Public API, config, and template contracts**:
  - `src/native/templates/`: Add modular Swift templates (`TypeFerryPasskeyPolicy`, `TypeFerryPasskeyPlugin`) synced into `TypeFerryNative.swift` and registered by `TypeFerryBridgeViewController`, supporting `isAvailable`, `authenticate`, and `register` via `ASAuthorizationPlatformPublicKeyCredentialProvider`, single-ceremony concurrency & stale-callback fences, ASCII RP ID pinning from `TypeFerryNative.backendOrigin`, strict base64url bounds, and WebAuthn-compatible JSON payloads.
  - `src/native/` (`typeferry/native`): Add lazy-loaded platform helpers (`isNativeIos`, `nativeHttpFetch`, `onNativeBackground`, `keepNativeScreenAwake`, `downloadFile`) keeping `@capacitor/core` out of web bundles, plus unified Web + Native passkey client wrappers (`isPasskeySupported`, `authenticatePasskey`, `registerPasskey`) and generic passkey hooks in `typeferry/react` or `typeferry/auth/client`.
  - `src/auth/server/`: Add `createAppleAppSiteAssociationRoute({ webcredentialsApps, applinks })` (Hono route with JSON content-type and cache policy) and `createWebAuthnHandlers` / `typeferry/auth/server/webauthn` (RP config parser, registration/authentication option generation & verification, Zod credential schemas, atomic one-time challenge & counter-conditioned credential store ports).
- **Security invariants**: Derive iOS Passkey RP ID solely from trusted `backendOrigin`; enforce atomic single-use challenge consumption and counter monotonicity; preserve Apple extensionless JSON MIME headers on `/.well-known/apple-app-site-association`.
- **Acceptance criteria**:
  - Synced `TypeFerryNative.swift` exposes passkey capabilities without any consumer-specific bundle ID or team name embedded in TypeFerry templates; consumers configure only `associatedDomains` and team settings in `typeferry.config.ts`.
  - Web bundles never statically import `@capacitor/core` when using `typeferry/native` lazy helpers.
  - Stale or background-cancelled iOS passkey callbacks are fenced and never resolve onto a subsequent ceremony.
- **Verification methods**: TypeScript unit and Vitest Chromium browser tests with mocked native bridge and `@simplewebauthn/server` fixtures; native macOS XCTest suite validating Swift `TypeFerryPasskeyPolicy` RP ID pinning, base64url limits, and stale-callback fences.

### Wave 6 (`v0.37.0`) — Cluster Presence and MongoDB Parity

- **Dependencies**: Wave 3 (`typeferry/test` MongoDB utilities help validate changes).
- **Public API, CLI, and runtime contracts**:
  - `src/server/server.ts` & `src/server/transports/redis-transport.ts`: Add built-in Redis-backed cluster presence tracking reusing `RedisTransport` (syncing node heartbeats, authenticated user IDs, and client counts) exposing `await server.listClusterClients()` / `await server.listClusterNodes()`, eliminating the need for a secondary WebSocket server solely for node presence.
  - `src/mongodb/migrations.ts` & `src/cli/`: Add `typeferry migrate create <name>` CLI scaffolder, declarative `MigrationRegistry` + static-index generator helper, and opt-in stale-lock recovery (`recoverStaleLockAfterMs`) inside `RunMongoMigrationsOptions`.
  - `src/mongodb/change-streams.ts` & `live/`: Upgrade `startMongoWatch` and export standalone `createResilientChangeStream` supporting resume-token persistence across bounded reconnect loops, dot-notation `excludeFields` filtering/projection, `updatedAt`-only noise suppression, soft-delete (`deletedAt`) pipeline & flag semantics, multi-channel `getChannels(doc)` fan-out, and structural `WatchableCollection` compatibility for ODM wrappers.
  - `src/mongodb/`: Export `synchronizeDocuments` (`SyncResult<T>` / ID-set diff + `updatedAt > lastUpdatedAt` incremental fetch), `createUpdateQuery` (`$set` / `$unset` splitter), and `isObjectIdEqual` / `isObjectIdInArray`.
- **Backward compatibility**: Cluster presence activates only when `redis` is enabled cleanly or opted in via `clusterPresence`; existing `runMongoMigrations` signatures remain intact.
- **Acceptance criteria**:
  - Two server instances connected via Redis report aggregated online users/nodes via `server.listClusterClients()` without opening a second listening port or race-prone sleep delays.
  - Resilient change streams recover transparently across simulated stream errors using resume tokens while suppressing no-op `updatedAt`-only writes and omitting excluded dot-notation fields.
  - `synchronizeDocuments` returns identical authoritative state whether loaded cold or via incremental `documentIds` + `lastUpdatedAt` delta sync.
- **Verification methods**: Redis integration tests across two Server instances for cluster presence and disconnect propagation; MongoDB integration tests (replica-set change streams, migration create + stale lock recovery, incremental sync); unit tests for `createUpdateQuery` and `excludeFields`.

### Wave 7 (`v0.38.0`) — Connectivity State and Opt-In PWA Offline Shell

- **Dependencies**: Wave 4 (`useTokenRefresh` / session recovery integration) and Wave 1 (`typeferry config`).
- **Public API and contracts**:
  - `src/react/`: Add `ConnectivityProvider`, `useConnectivity()`, and `useServerReachable()` combining `useConnectionState()` with browser `navigator.onLine` into `'online' | 'reconnecting' | 'offline'`.
  - `src/pwa/` (opt-in `typeferry/pwa` subpath + optional `build.pwa` config):
    - Build-time collector parsing Vite build HTML for entry/asset/font warm-cache URLs (with configurable exclude filters and revision derivation).
    - Service worker runtime helpers: network-first navigation with cached shell fallback, cache-first hashed `/assets/*`, configurable network-only bypass prefixes (`/api/`, `/__h`, `/.well-known/`), bounded concurrent warm-caching, obsolete cache pruning, and `SKIP_WAITING` handshake.
    - Client lifecycle helpers: `registerServiceWorker`, safe idle/hidden activation (`startIdleServiceWorkerActivation`), bounded `SKIP_WAITING` + `controllerchange` activation (`activateWaitingServiceWorker`), and Safari-safe Web Push subscription serialization.
  - `src/offline/` (opt-in `typeferry/offline`): `OfflineAccessProfile` cross-tab `useSyncExternalStore` entitlement flag and crash-resumable `OfflineCleanupTombstone` journal invoking caller-supplied `onPurgeOwner(ownerId)` callbacks on user/owner switches or revocation.
- **Backward compatibility**: Completely opt-in; applications without `build.pwa` emit no service worker and incur zero bundle overhead.
- **Acceptance criteria**:
  - `useConnectivity()` transitions deterministically between `'offline'`, `'reconnecting'`, and `'online'` across browser offline events and WebSocket reconnect cycles without flashing false offline states when cached shells boot offline.
  - Opt-in service worker warm-caches built shell assets, bypasses dynamic API/RPC routes, prunes superseded caches on activation, and completes `SKIP_WAITING` updates cleanly in Chromium and WebKit.
  - Switching active users triggers crash-resumable `onPurgeOwner(previousOwnerId)` cleanup before unlocking cached offline data for the next account.
- **Verification methods**: Vitest Chromium and WebKit browser tests for `ConnectivityProvider`, service-worker warm caching and `SKIP_WAITING` update transitions, and `OfflineAccessProfile` tombstone recovery across simulated mid-cleanup crashes.

## Security and data

- **Isolation boundary**: Consumer application names, signing teams, domains, credentials, and product schemas never enter TypeFerry source, tests, templates, docs, or specs.
- **Authentication and transport safety**: Wave 2 (`@Sensitive()` redaction), Wave 4 (dual-credential rejection, bounded WS lookup deadline, exact JWT expiry & periodic revocation timers, CSRF/Origin checks on native routes), and Wave 5 (ASCII RP ID pinning, single-use WebAuthn challenges, counter checks) preserve strict fail-closed security defaults.
- **Audit integrity**: Wave 3's `typeferry audit` fails closed on EOL/vulnerable Node versions and npm advisories; retries apply strictly to transient network failures.
- **Persisted data**: No breaking wire or storage schema changes are introduced; Wave 6's `MigrationRegistry` preserves `runMongoMigrations`'s collection and document format (`migration-state` / `application`), and Wave 7's offline profile/tombstone stores preserve caller-defined storage keys when configured.

## Acceptance criteria

- Every wave (`v0.31.0`–`v0.38.0`) ships only after `just verify-release` passes all TypeScript unit, integration, Chromium browser, lint, typecheck, build, packed-consumer (`verify:consumer`), and tarball allowlist gates with zero npm audit vulnerabilities.
- TypeFerry stays 100% consumer-agnostic: zero consumer identifiers or downstream test paths exist anywhere in `~/Repositories/typeferry`.
- No downstream consumer adopts a wave until the matching signed GitHub Release tarball is published and verified cleanly.

## Risks and recovery

- **Scope creep across waves**: Combining independent waves into one large release makes regressions hard to isolate. **Mitigation**: ship strictly one scoped wave per minor release (`v0.31.0`..`v0.38.0`) and gate downstream adoption per wave.
- **`<StrictMode>` or auth-lifecycle regressions (Wave 4)**: Client socket/refresh lifecycle bugs affect every connected user. **Mitigation**: validate both `<StrictMode>` double-mount cycles and expired-token tab wakeups in real Chromium/WebKit Vitest Browser suites before cutting `v0.34.0`; rolling back is a single pinned version downgrade in downstream `package.json`.
- **Swift native bridge drift (Wave 5)**: Adding Swift passkey templates alters generated native files. **Mitigation**: keep `TypeFerryNative.swift` parity checks (`native verify-bridge`), preserve existing opt-in behavior when passkey plugins are unused, and validate Swift policy code via macOS XCTest before releasing `v0.35.0`.
- **Service worker cache poisoning (Wave 7)**: Unbounded pre-caching or missed bypasses can stale API calls. **Mitigation**: require explicit route bypass defaults (`/api/`, `/__h`, `/.well-known/`), bounded revision checks, and multi-engine browser update smoke verification.

## Execution checklist

- [x] **Wave 1 (`v0.31.0`)**: Unit decorator transform, `client.targetAliases`, Vitest CI browser reporter & config defaults, ESLint/Prettier `ios/SourcePackages` + `TypeFerry` global ignores, `typeferry typecheck` / `clean`, subpath exports clean-up.
- [x] **Wave 2 (`v0.32.0`)**: Deferred `Server.start()`, `healthPath`, `WorkDrainRegistry` shutdown hooks, typed Hono middlewares, `@Sensitive()` + redaction, `server.invoke`, `ClientNode<TContext>`, `rateLimit.shouldBypass`, predicate `disconnectClients`, `ConnectionLostError`.
- [x] **Wave 3 (`v0.33.0`)**: `typeferry/test` server/HTTP/MongoDB/CDP helpers, `typeferry audit`, `build.server.external` + `node --check` + `package-runtime` + `smoke client`.
- [x] **Wave 4 (`v0.34.0`)**: `<StrictMode>`-safe `ClientProvider`, always-on `useTokenRefresh`, `SessionAdmission`, `SessionRecovery`, `SessionRestoreHint`, WS header/revocation authenticator, `createNativeAuthRoutes`.
- [x] **Wave 5 (`v0.35.0`)**: Swift `TypeFerryPasskeyPlugin` + `TypeFerryPasskeyPolicy`, lazy `typeferry/native` & download helpers, unified passkey client hooks, AASA route & store-injected WebAuthn handlers.
- [x] **Wave 6 (`v0.37.0`)**: Redis-backed cluster presence on `Server`, `typeferry migrate create` + `MigrationRegistry` + stale-lock option, resilient `startMongoWatch` parity, `synchronizeDocuments` / `createUpdateQuery` / `isObjectIdEqual`.
- [x] **Wave 7 (`v0.38.0`)**: `ConnectivityProvider` / `useConnectivity`, opt-in `typeferry/pwa` collector + SW runtime + idle updater, `OfflineAccessProfile` + `OfflineCleanupTombstone` coordinator.

## Verification results

- **Wave 1 (`v0.31.0` / `v0.31.1`, implementation commits `5175be0`, `87a496a`)**:
  - `just audit-npm-dependencies`: passed with `0` vulnerabilities in both `typeferry-ts` and `template`.
  - `just verify-release`: passed `npm run lint` (`eslint src/`), `npm run typecheck` (`tsc --noEmit`), `184` unit files (`2,230` tests), `19` integration files (`128` tests), `5` Chromium browser files (`25` tests), `npm run build`, `npm run verify:consumer` (packed consumer smoke including zero-Babel decorated unit spec, `ios/SourcePackages` ignore parity with local `.prettierignore`, `clean --cache`, and `typecheck` via `typeferry/tsconfig/base.json`), and `verify-release-package.mjs` (`754` allowed package files, `532,491` bytes packed).
- **Wave 2 (`v0.32.0`, implementation commit `1ddc7ec`)**:
  - `just audit-npm-dependencies`: passed with `0` vulnerabilities in both `typeferry-ts` and `template`.
  - `just verify-release`: passed `npm run lint` (`eslint src/`), `npm run typecheck` (`tsc --noEmit`), `189` unit files (`2,248` tests), `19` integration files (`128` tests), `5` Chromium browser files (`25` tests), `npm run build`, `npm run verify:consumer`, and `verify-release-package.mjs` (`763` allowed package files, `542,143` bytes packed).
- **Wave 3 (`v0.33.0` / `v0.33.1`, implementation commits `f7d0fa4`, `2024a92`)**:
  - `just audit-npm-dependencies`: passed with `0` vulnerabilities in both `typeferry-ts` and `template`.
  - `just verify-release` (`v0.33.1`): passed `npm run lint` (`eslint src/`), `npm run typecheck` (`tsc --noEmit`), `194` unit files (`2,291` tests), `19` integration files (`128` tests), `6` Chromium browser files (`28` tests), `npm run build`, `npm run verify:consumer`, and `verify-release-package.mjs` (`790` allowed package files, `565,442` bytes packed). (`v0.33.1` resolves consumer-local `playwright` first in `typeferry smoke client` and ensures the loopback HTTP server closes cleanly in `finally` if `chromium.launch()` fails.)
- **Wave 4 (`v0.34.0`, implementation commit `2cda8d6`)**:
  - `just audit-npm-dependencies`: passed with `0` vulnerabilities in both `typeferry-ts` and `template`.
  - `just verify-release`: passed `npm run lint` (`eslint src/`), `npm run typecheck` (`tsc --noEmit`), `199` unit files (`2,314` tests), `19` integration files (`128` tests), `7` Chromium browser files (`29` tests), `npm run build`, `npm run verify:consumer`, and `verify-release-package.mjs` (`805` allowed package files, `582,973` bytes packed).
- **Wave 5 (`v0.35.0`, implementation commit `a14e51b`)**:
  - `just audit-npm-dependencies`: passed with `0` vulnerabilities in both `typeferry-ts` and `template`.
  - `just verify-release`: passed `npm run lint` (`eslint src/`), `npm run typecheck` (`tsc --noEmit`), `205` unit files (`2,332` tests, including macOS Swift `TypeFerryPasskeyPolicy` / `TypeFerryPasskeyRequests`, lazy `typeferry/native`, `usePasskey*` React hooks, AASA route, and `typeferry/auth/server/webauthn`), `19` integration files (`128` tests), `7` Chromium browser files (`29` tests), `npm run build`, `npm run verify:consumer`, and `verify-release-package.mjs` (`832` allowed package files, `603,279` bytes packed).
- **Wave 6 (`v0.37.0`)**:
  - `just audit-npm-dependencies`: passed with `0` vulnerabilities in both `typeferry-ts` and `template`.
  - `just verify-release`: passed `npm run lint` (`eslint src/`), `npm run typecheck` (`tsc --noEmit`), `212` unit files (`2,403` tests), `20` integration files (`133` tests, including live Redis multi-server cluster presence and MongoDB replica-set resilient change streams, `MigrationRegistry` stale-lock recovery, and incremental sync), `7` Chromium browser files (`29` tests), `npm run build`, `npm run verify:consumer`, and `verify-release-package.mjs` (`862` allowed package files, `642,819` bytes packed).
- **Wave 7 (`v0.38.0`)**:
  - `just audit-npm-dependencies`: passed with `0` vulnerabilities in both `typeferry-ts` and `template`.
  - `just verify-release`: passed `npm run lint` (`eslint src/`), `npm run typecheck` (`tsc --noEmit`), `216` unit files (`2,417` tests), `20` integration files (`133` tests), `10` Chromium browser files (`36` tests, including StrictMode `ConnectivityProvider`, `useOfflineAccessProfile`, and PWA registration/activation lifecycle), `npm run build`, `npm run verify:consumer`, and `verify-release-package.mjs` (`892` allowed package files, `668,405` bytes packed).
