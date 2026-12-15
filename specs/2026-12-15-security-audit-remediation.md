---
status: implemented
project: typeferry
project-root: /Users/leonardo/Repositories/typeferry
created: 2026-12-15
updated: 2026-12-15
owner: security and cross-runtime transports
---

# Security Audit Remediation Specification

Remediate confirmed Critical, High, and Medium findings from the December 2026
six-track security audit across `typeferry-go`, `typeferry-py`, `typeferry-ts`,
`template/`, `scripts/`, and `.github/workflows/`.

## Scope and boundaries

- **In scope (Critical, High, Medium):**
  - **Go server (`typeferry-go/`):** `O(N)` single-pass EJSON parsing (eliminating
    pre-auth quadratic heap allocation in `parseStringSlow` and exponential
    `$escape` re-parsing), substring detaching, `$regexp` 1024-char cap, bounded
    `sanitizeFlags`, bounded `InMemorySessionManager` with family revocation,
    WebSocket pre-parse rate admission, idle WS worker shrinking, fail-closed
    WS `Open`/`Close`, method-cache byte caps, `rpc:on` `authEpoch` TOCTOU
    protection, panic recovery in hooks and Redis fan-out, Google OAuth
    redirect blocking / `nbf` / JWK `use` / JWKS caching, cookie validation,
    `authoring.Options.Sensitive`, and Redis URL error redaction.
  - **Python server (`typeferry-py/`):** Zombie WS closure and per-socket send
    serialization, non-ASCII Redis signature safety and listener resilience,
    Google OAuth strict `email_verified` / `client_id` / `sub` / async bounded
    HTTP + JWKS caching, `rpc:login` `sensitive=True` and `@sensitive`
    decorator, decorator MRO cloning and `@protected`/`@cached` precedence,
    `is_production_env()` cookie `Secure` default and attribute/header byte
    validation, EJSON bracket-depth pre-scan and C-backed Base64 decoding and
    `$regexp` 1024-char cap, guarded `Presentation.encode()`, CORS `"*"`
    disallowance and duplicate `Origin` rejection, method-cache cloning and byte
    caps, concurrent WS RPC task pool (`max_concurrent_rpcs=64`), bounded
    session manager with family revocation, and `_rpc_on` `auth_epoch` check.
  - **TypeScript core, transports, HTTP utilities & EJSON (`typeferry-ts/`):**
    Immediate `ClientNode.close()` auth revocation and room eviction, non-plain
    class checks for Mongoose/ObjectId EJSON serialization/cloning, browser
    Base64 strict pattern validation, safe middleware parameter merging without
    prototype setters, WebSocket `authPromise` unhandled-rejection safety,
    global-unicast `ssrf-address.ts` IPv6/zone-ID hardening, `pinned-fetch.ts`
    userinfo rejection / compressed-wire cap / total deadline, RFC 9110 strong
    vs weak ETag comparison, fast RPC path wildcard middleware detection /
    percent-decoded duplicate-`Origin` guard / `413` connection teardown,
    `rpc:on` `authEpoch`, and `rpc:login` `{ sensitive: true }`.
  - **TypeScript core auth & WorkOS (`typeferry-ts/src/auth/`, `src/workos/`):**
    Server-side `revokeSession` on WorkOS `POST /logout` and resilient cookie
    clearing, `allowedOrigins` enforcement on WorkOS cookie WS handshakes and
    HTTP RPC, native auth `/exchange` CSRF + `application/json` `Content-Type`
    + per-endpoint middleware, refresh-vs-org-revocation timestamp ordering,
    fail-closed atomic `RedisWorkOSWebSocketTicketStore`, `InMemorySessionManager`
    family revocation and cap, cluster revocation startup/store safeguards,
    case-insensitive WS header extraction, core cookie validation, WebAuthn
    HTTPS/ID checks, and React `logoutUrl`/`BroadcastChannel` validation.
  - **Database plugins, PWA, Sync & Client (`typeferry-ts/`):**
    MongoDB live `applyNotice` / `deliver` / `resync` authorization and
    document caps, SQLite live `resync` scope validation, post-logout live-view
    clearing, fail-closed MongoDB `change-streams` hard deletes when
    `getChannel` is set (with opt-in `broadcastUnscopedDeletes`), `$and`-safe
    `buildSyncFilter`, safe `createUpdateQuery`, PWA `isCacheableResponse` and
    `text/html` shell guards, `MutationOutbox` cross-tab `owner-purged`
    handling and caps, fail-closed `IndexedDbSyncStorage.purgeOwner`, Minimongo
    array index/length/`$rename`/`$regex`/depth bounds, and Client WebSocket
    `sendQueryToken` opt-out.
  - **Native iOS bridge, CLI/Vite, Template & CI (`typeferry-ts/src/native/`,
    `src/application/`, `template/`, `scripts/`, `.github/workflows/`,
    `.semgrep/`):**
    `TypeFerryNativePlugin` `trustedWebView()` + navigation document fencing +
    strict header validation, `TypeFerryMediaPolicy` non-empty ASCII scheme/host
    checks, shared safe file name validation, `TypeFerryHTTPSession` byte
    limits, Keychain update accessibility attribute, web `downloadFile()` URL
    protocol allowlist, `pre-commit.ts` dash-filename injection guard, Windows
    `.cmd` `shell: true` avoidance, Vite dev server `host: '127.0.0.1'` and
    allowlisted `allowedHosts` (with config/env opt-in), `native-release-host`
    and `pwa-build` path containment, `template/` constant-time token check /
    production default-token rejection / HTTP(S) `CLIENT_ORIGIN` / Docker
    `npm ci --ignore-scripts` and source-map removal, CI `verify-install-scripts.mjs`
    pre-`npm ci` ordering + installed tree verification, `bump-versions.py`
    `--end-of-options`, digest-pinned Docker scripts, and expanded Semgrep rules.
- **Explicit non-goals / deferred:**
  - Adding a breaking timestamp field to `ClusterRevocationEnvelope` (would
    require coordinated rolling upgrades across cluster nodes).
  - Low-only defense-in-depth findings outside the approved Critical/High/Medium
    scope unless directly coupled to a remediated surface.

## Approved API and security-boundary changes

1. **WorkOS BFF (`typeferry-ts/src/workos/`):**
   - `WorkOSClientLike.userManagement` adds optional `revokeSession?(options: { readonly sessionId: string }): Promise<void>`.
   - `POST /logout` invokes `revokeSession` when `sessionId` is present and clears local sockets/cookies in a `finally` path.
   - `wsOptions.handshakeAuthenticator` and `server.setAuth` enforce `allowedOrigins` (and `Sec-Fetch-Site` / `Referer` rules matching `routes.ts`) for cookie-authenticated requests.
   - `RedisWorkOSWebSocketTicketStore` fails closed at construction time unless `getDel` or `eval` is provided.
2. **Native auth routes (`typeferry-ts/src/auth/server/native-auth-routes.ts`):**
   - `POST /exchange` enforces cross-site CSRF checks and `application/json` `Content-Type` (alongside `/authorize` for `Content-Type`), with optional `allowedOrigins` configuration.
3. **MongoDB change streams (`typeferry-ts/src/mongodb/change-streams.ts`):**
   - Hard `delete` events with `getChannel` configured fail closed (no `NO_CHANNEL` broadcast) unless `broadcastUnscopedDeletes: true` is explicitly set.
4. **Telemetry redaction parity:**
   - TypeScript `Server.setAuth` and Python `Server.set_auth` mark `rpc:login` with `sensitive: true` / `sensitive=True` (matching Go).
   - Python adds `@sensitive`; Go adds `authoring.Options.Sensitive`.
5. **Client WebSocket query token (`typeferry-ts/src/client/`):**
   - `WebSocketOptions` adds `sendQueryToken?: boolean` (default `false` when `resolveHandshakeQuery` is configured, `true` otherwise).
6. **Vite development host (`typeferry-ts/src/application/`):**
   - `development.host` defaults to `'127.0.0.1'` (overridable via `development.host` or `TYPEFERRY_DEV_HOST`), `development.allowedHosts` configures extra dev hosts, and `allowedHosts: true` is removed in favor of configured `proxyRoutes.hostnames` + `development.allowedHosts`.

## Acceptance criteria

1. **AC1 (Go pre-auth DoS & runtime hardening):** Verified (`937f79a`). Go EJSON parses nested `$escape` in linear time (`63` nested levels complete within milliseconds), `parseStringSlow` avoids remaining-document buffer growth, `$regexp` enforces `1024`-char caps, WS enforces pre-parse rate limits and shrinks idle workers, session manager bounds entries and revokes families, `rpc:on` blocks post-logout/identity-switch races, hook panics recover safely, and OAuth/cookies/Redis URLs are hardened.
2. **AC2 (Python runtime hardening):** Verified (`ead8360`). Python WS closes underlying sockets on send timeout and serializes writes, Redis listener tolerates non-ASCII signatures, Google OAuth validates strict `email_verified`/`client_id`/`sub` asynchronously with bounded responses and JWKS caching, `rpc:login` is sensitive, `@protected`/`@cached` and class metadata behave deterministically without MRO mutation, EJSON pre-scans depth and uses fast Base64 + `1024`-char `$regexp`, `Presentation.encode` errors return protocol error envelopes, CORS rejects `"*"` and duplicate `Origin`, and WS dispatches up to `64` concurrent RPC tasks.
3. **AC3 (TS core, EJSON, HTTP/SSRF & fast RPC):** Verified (`112ec79`, plus nullish-params follow-up `29f58a2` for `src/utils/intercept.ts`). Revoked WS nodes drop authentication immediately and refuse frames while closing, Mongoose/ObjectId EJSON coercion requires non-plain prototypes, middleware merge blocks `__proto__` setters and tolerates nullish parameters, WS auth timeouts never trigger unhandled rejections, `ssrf-address` allows only `2000::/3` (plus validated `::ffff:0:0/96`) and rejects `%` zone IDs, `pinned-fetch` rejects userinfo and caps compressed wire input, `conditional-headers` implements RFC 9110 strong/weak comparisons, fast RPC detects parameterized middleware and percent-encoded `/__h`, and `rpc:on` checks `authEpoch`.
4. **AC4 (TS auth & WorkOS BFF):** Verified (`d7c069f`). WorkOS logout revokes sessions server-side and clears cookies reliably, cookie WS/HTTP RPC honors `allowedOrigins`, refresh-vs-org-revocation ordering prevents stale privilege retention, Redis ticket store requires atomic `getDel`/`eval`, native `/exchange` enforces CSRF and `application/json`, and session manager revokes token families.
5. **AC5 (DB, Minimongo, PWA, Sync & Client):** Verified (`b32f384`). MongoDB live stops in-flight deltas after logout, validates `authorize()` before `resync` cache hits, and caps unordered maps; SQLite `resync` validates scope match; live views clear data on logout; change-stream deletes fail closed when `getChannel` is set; PWA SW never caches `no-store`/`private`/`Set-Cookie`/`Authorization` or non-HTML shells; `MutationOutbox` honors cross-tab `owner-purged`; `IndexedDbSyncStorage.purgeOwner` propagates storage errors; Minimongo bounds array indices/`length`/`$rename`/`$regex`/depth; Client WS supports `sendQueryToken: false`.
6. **AC6 (Native iOS, CLI/Vite, Template & CI):** Verified (`4b40147`). `TypeFerryNativePlugin` enforces `trustedWebView()` + document fencing + strict header validation, `TypeFerryMediaPolicy` requires non-empty ASCII scheme/host, `TypeFerryHTTPSession` caps response/download sizes, `downloadFile()` restricts schemes, `pre-commit` guards dash-prefixed filenames and avoids `shell: true`, Vite defaults to `127.0.0.1` without `allowedHosts: true`, `template/` uses constant-time auth and hardened Docker/env checks, and CI workflows verify install scripts before `npm ci`.
7. **AC7 (Cross-runtime conformance & assurance matrix):** Verified (Wave 7). Added `ejson.parse_error` (`docs/conformance/specs/unit/ejson/002-parse-errors.ir.json`), regenerated `docs/conformance/schema/tftest-ir-v1.schema.json`, updated `PROTOCOL.md`, `docs/security/assurance-matrix.md` (`TF-SEC-008`, `TF-SEC-011`, `TF-SEC-016`, `TF-SEC-020`), and `docs/security/threat-model.md`. `just verify-shared-fixtures`, `just verify-differential-fuzz`, `scripts/verify-security-assurance-matrix.py`, and pinned Semgrep invariant scans all pass.
8. **AC8 (Full package suites):** Verified across Go, Python, TypeScript, and Template suites after all code changes.

## Commit ledger

- `937f79a` — Wave 0/1: audit spec and Go server hardening
- `ead8360` — Wave 2: Python server hardening
- `112ec79` — Wave 3: TS core, HTTP, SSRF, and EJSON hardening
- `d7c069f` — Wave 4: WorkOS BFF and native auth hardening
- `b32f384` — Wave 5: MongoDB/SQLite live, Minimongo, PWA, Sync, and Client hardening
- `4b40147` — Wave 6: Native iOS bridge, CLI/Vite, Template, CI, and Semgrep hardening
- `29f58a2` — Follow-up: handle nullish `params` in `intercept` middleware helper
- Wave 7 — `ejson.parse_error` cross-runtime conformance, protocol clarification, security docs, and final spec sign-off

## Executed verification results

- Go (`typeferry-go/`): `gofmt -l .` clean; `env -u GOROOT MISE_GO_SET_GOROOT=false go vet ./...` clean; `go test -race -count=1 ./...` passed across all 8 test packages (`auth`, `authoring`, `cmd/typeferry-bench-server`, `ejson`, `httptransport`, `redistransport`, `runtime`, `websocket`).
- Python (`typeferry-py/`): `.venv/bin/python -m ruff check .` passed (`0` issues); `.venv/bin/python -m mypy` passed (`55 source files`); `.venv/bin/python -m pytest -q` passed (`370 passed, 1 warning`, pre-existing `StarletteDeprecationWarning`).
- TypeScript (`typeferry-ts/`): `eslint src/` clean; `tsc --noEmit` clean; `npm run build` clean; `npm run verify:consumer` passed; `npm run test:unit` passed (`231` files, `2526` tests); `../scripts/run-with-mongodb.sh ../scripts/run-with-redis.sh ... npm run test:integration` passed (`20` files, `133` tests); `npm run test:browser` passed (`11` files, `38` tests in Chromium).
- Template (`template/`): `format:check`, `lint`, `typecheck`, `test:unit` (`4` files, `13` tests), `test:integration` (`1` file, `2` tests), and `build` passed.
- Repository security & conformance gates:
  - `just verify-shared-fixtures`: TS (`4` files, `123` tests), Python (`72` tests), Go (`ejson`, `redistransport`, `runtime`, `auth`), and multi-runtime protocol integration (`108` tests across TS, Py, Go) passed.
  - `just verify-differential-fuzz`: `6` multi-runtime fuzz scenarios passed.
  - `just audit-npm-dependencies`: `0` vulnerabilities in both `typeferry-ts` and `template`.
  - `just verify-template-release`: `Template matches v0.41.0`.
  - `mise exec -- node scripts/verify-install-scripts.mjs`: passed (`1` allowlisted script in `esbuild`, `0` unexpected in lockfiles and `node_modules`).
  - `typeferry-py/.venv/bin/python scripts/verify-security-assurance-matrix.py`: verified all `20` security invariants (`TF-SEC-001`..`TF-SEC-020`).
  - `typeferry-py/.venv/bin/python -m pytest scripts/test_security_assurance_matrix.py scripts/test_security_workflows.py -q`: `7` passed.
  - Pinned Semgrep Docker scan (`semgrep/semgrep:1.187.0@sha256:0c8dfa7...`): `10` rules on `379` files, `0` findings.
  - `scripts/test_release_workflow.py`: `11` passed, `2` pre-existing failures on `test_package_validator_checks_the_actual_pack_report` (`missing dist/tsconfig/base.json` in its mock file list, unrelated to this audit, introduced by commit `5175be0`).
