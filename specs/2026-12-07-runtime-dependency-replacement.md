---
status: shipped
project: typeferry
project-root: /Users/leonardo/Repositories/typeferry
created: 2026-12-07
updated: 2026-12-07
owner: runtime-and-tooling
decision: decisions/2026-12-07-internal-rate-limiter-and-resp2-redis-client.md
supersedes:
superseded-by:
implementation:
  commits: [eefd3c9, faecbec, 5c4b398, 075feb3, 4db59d9, ccd6317, 06dcda0, 403fe56, 8d2874f, dbd9f59]
  pull-request:
---

# Runtime dependency replacement

## Outcome

Replace 11 direct runtime dependencies in `typeferry-ts`, remove 1 unused direct dependency (`@lukeed/uuid`) and 1 obsolete dev declaration (`@types/jsonwebtoken`), and remove or replace 3 optional `[auth]` dependencies in `typeferry-py` (`authlib` + `joserfc` pin, `ua-parser`, and `pyjwt`).

Across `typeferry-ts`, this removes **59 resolved runtime packages** (from 400 to 341) and **13.59 MB** on disk, eliminates **100% of third-party runtime dependencies from browser bundles** (-3.48 KB min / -1.18 KB gz), and removes **~616 KB min / ~167 KB gz** of third-party server, authentication, and OAuth code before subtracting the compact internal replacements. Across `typeferry-py`, `[auth]` drops `authlib`, `joserfc`, `ua-parser`, `ua-parser-builtins`, and `pyjwt`, aligning device-info parsing and HMAC JWT handling with `typeferry-ts` using only the Python standard library.

## Problem and evidence

Following the earlier narrow reduction in [2026-11-05-typescript-dependency-reduction.md](2026-11-05-typescript-dependency-reduction.md), `typeferry-ts/package.json` still declares 38 direct `dependencies` resolving to 400 runtime packages in `typeferry-ts/package-lock.json`. Static import analysis, lockfile reachability simulation, and `esbuild` bundle measurements show substantial avoidable footprint:

| Target | Repo | Exclusive Pkgs Dropped | Disk Saved | Pre-Replacement Bundle Footprint (min / gz) | Call Sites |
|---|---|---|---|---|---|
| `@lukeed/uuid` | `typeferry-ts` | 2 (`@lukeed/uuid`, `@lukeed/csprng`) | 0.02 MB | 0 B (unused) | None |
| `google-auth-library` | `typeferry-ts` | 16 (29 combined with `jsonwebtoken`) | 10.60 MB | 273.2 KB / 80.8 KB server | `src/auth/server/oauth/google.ts` |
| `jsonwebtoken` (+ `@types/jsonwebtoken`) | `typeferry-ts` | 8 (+5 shared with `google-auth-library`) | 0.10 MB (+0.08 MB shared) | 43.9 KB / 13.4 KB server | `src/auth/server/jwt-utils.ts` |
| `@babel/plugin-proposal-decorators`, `@rollup/plugin-babel`, direct `@babel/core` | `typeferry-ts` | 14 | 1.35 MB | 0 B runtime (test-only) | `src/application/test-config.ts`, `vitest-decorator-transform.ts` |
| `redis` | `typeferry-ts` | 10 | 0.95 MB | 283.7 KB / 67.7 KB server | `src/server/transports/redis-transport.ts`, `src/server/server.ts`, `src/test/redis-test-utility.ts`, `src/test/conformance/wire-driver.ts` |
| `use-debounce` | `typeferry-ts` | 1 | 0.12 MB | 2.20 KB / 0.77 KB browser | `src/react/hooks/use-method.tsx` |
| `fast-deep-equal` | `typeferry-ts` | 0 (shared with `eslint`) | 0.00 MB | 1.28 KB / 0.41 KB browser | `src/client/client.ts`, `src/client/context-manager.ts`, `src/react/hooks/use-object.tsx` |
| `limiter` | `typeferry-ts` | 2 (`limiter`, `just-performance`) | 0.37 MB | 3.0 KB / 0.8 KB server | `src/server/client-node.ts`, `src/server/transports/ws-shared.ts` |
| `tree-kill` | `typeferry-ts` | 1 | 0.01 MB | 1.7 KB / 0.9 KB CLI | `src/application/develop.ts` |
| `jiti` | `typeferry-ts` | 0 (shared with `@tailwindcss/vite`) | 0.00 MB | 181.6 KB / 56.9 KB CLI | `src/application/config.ts` |
| `authlib` (+ `joserfc` pin) | `typeferry-py` | 2 direct/pinned (unused) | 13.60 MB (full graph) | N/A | None |
| `ua-parser` | `typeferry-py` | 2 (`ua-parser`, `ua-parser-builtins`) | 0.47 MB | N/A | `src/typeferry/auth/device_info.py` |
| `pyjwt` | `typeferry-py` | 1 (`pyjwt`) | 0.12 MB | N/A | `src/typeferry/auth/jwt_utils.py` |

Measured baselines:
- Browser bundle (`client`, `react`, `ejson`, `minimongo`, `auth/client` with peer deps external): 97.4 KB min / 30.7 KB gz; `use-debounce` and `fast-deep-equal` are the only third-party packages in that bundle.
- Server + auth + OAuth bundle (`esbuild`, `platform: "node"`, CJS, peer deps external): 783.5 KB min / 221.9 KB gz; `google-auth-library` + `jsonwebtoken` account for 329.4 KB min (42.0%) / 98.5 KB gz (44.4%), and `redis` accounts for 283.7 KB min (36.2%) / 67.7 KB gz (30.5%).
- `google-auth-library` is the sole remaining source of deprecated `node-domexception` and redundant Node 24 polyfills (`node-fetch`, `web-streams-polyfill`, `fetch-blob`, `formdata-polyfill`, `bignumber.js`, `json-bigint`).
- `redis` pulls six unused Redis module packages (`@redis/bloom`, `@redis/graph`, `@redis/json`, `@redis/search`, `@redis/time-series`, `redis` meta-package) even though `RedisTransport` uses only seven core RESP2 commands (`PUBLISH`, `PSUBSCRIBE`, `DEL`, `SREM`, `SMEMBERS`, `SCARD`, `QUIT`).

## Scope and non-goals

### In scope

1. **`typeferry-ts` removals and replacements** (12 direct `dependencies`, 1 `devDependency`):
   - Remove unused `@lukeed/uuid`.
   - Replace `google-auth-library` with native `fetch` + `node:crypto` RS256 JWKS verification.
   - Replace `jsonwebtoken` (and `@types/jsonwebtoken`) with `node:crypto` HMAC JWT utilities.
   - Replace `@babel/plugin-proposal-decorators`, `@rollup/plugin-babel`, and direct `@babel/core` with an internal `esbuild` Vite decorator-transform plugin.
   - Replace `redis` with an internal Node `net`/`tls` RESP2 client across `RedisTransport`, `Server` types, `RedisTestUtility`, and the conformance `wire-driver`.
   - Replace `use-debounce` with an internal React debounce hook.
   - Replace `fast-deep-equal` with an internal deep-equality helper.
   - Replace `limiter` with an internal monotonic token-bucket rate limiter.
   - Replace `tree-kill` with an internal cross-platform process-tree terminator.
   - Replace `jiti` with an `esbuild`-backed TypeScript configuration loader preserving `@` path aliases.
2. **`typeferry-py` `[auth]` reductions**:
   - Remove unused `authlib>=1.9.1` and its transitive constraint `joserfc>=1.7.6` from `typeferry-py/pyproject.toml` and regenerate `typeferry-py/requirements-ci.txt`.
   - Replace `ua-parser` in `typeferry-py/src/typeferry/auth/device_info.py` with a Python stdlib port of `typeferry-ts/src/auth/server/device-info.ts`.
   - Replace `pyjwt` in `typeferry-py/src/typeferry/auth/jwt_utils.py` with Python stdlib `hmac`/`hashlib`/`base64`/`json` JWT signing, verification, and decoding.

### Non-goals

- Do not replace `hono`, `@hono/node-server`, `ws`, or `zod` in `typeferry-ts`.
- Do not replace managed CLI, lint, format, build, or test tools (`eslint`, `@eslint-react/*`, `eslint-plugin-*`, `typescript-eslint`, `prettier`, `prettier-plugin-tailwindcss`, `vite`, `vitest`, `@vitest/*`, `playwright`, `esbuild`, `@tailwindcss/vite`, `@vitejs/plugin-react`, `globals`) owned under [2026-09-03-package-owned-application-commands.md](../decisions/2026-09-03-package-owned-application-commands.md) and [2026-12-06-managed-eslint-and-prettier.md](../decisions/2026-12-06-managed-eslint-and-prettier.md).
- Do not replace `google-auth` in `typeferry-py` (Python stdlib lacks RSA-SHA256 verification without `cryptography`).
- Do not modify `typeferry-go` dependencies (`github.com/coder/websocket` and `github.com/redis/go-redis/v9`).
- Do not alter the TypeFerry wire protocol (`PROTOCOL.md`), EJSON tags, Redis HMAC envelope format, or WorkOS consumer-supplied Redis store interfaces (`src/workos/server/redis-stores.ts`).
- Do not split `typeferry` into multiple npm packages.

## Contracts

### Compatibility and public API changes

This specification introduces **two intentional public TypeScript type changes** that must be recorded in an accompanying decision record before release:

1. **`RedisTransportOptions` and `RedisTransport.pub` / `sub`** (`typeferry-ts/src/server/transports/redis-transport.ts`, `typeferry-ts/src/server/server.ts`):
   - Replaces `RedisClientOptions` (from `redis`) with a TypeFerry-owned `RedisTransportOptions` interface:
     - `url?: string` (accepts `redis://`, `rediss://`, `valkey://`, `valkeys://`; defaults to `process.env.REDIS_URL ?? 'redis://localhost:6379'`)
     - `username?: string`
     - `password?: string`
     - `database?: number`
     - `socket?: { host?: string; port?: number; tls?: boolean; connectTimeout?: number; rejectUnauthorized?: boolean }`
     - `signingSecret?: string`
   - Replaces `pub` / `sub` type `ReturnType<typeof createClient> | undefined` with the internal `Resp2RedisClient | undefined` interface exposing `isOpen`, `connect()`, `duplicate()`, `publish(channel, message)`, `pSubscribe(pattern, listener)`, `del(key)`, `sRem(key, member)`, `sMembers(key)`, `sCard(key)`, and `quit()`.
   - Preserves `normalizeRedisUrl`, `formatRedisSigningInput`, `signRedisEnvelope`, `buildRedisEnvelope`, `parseRedisEnvelope`, `RedisKey`, `ServerEvents.REDIS_CONNECT`, and `RedisTransport.getStats()`.
   - Preserves `src/workos/server/redis-stores.ts` untouched (it already uses a structural interface for consumer-provided clients and only imports `normalizeRedisUrl`).

2. **`ClientNode.limiter`** (`typeferry-ts/src/server/client-node.ts`):
   - Replaces `RateLimiter` (from `limiter`) with an internal `TokenBucketRateLimiter` class exposing `tryRemoveTokens(count: number): boolean` and constructor options `{ tokensPerInterval: number; interval: number }`.
   - Preserves `RateLimit = boolean | { max: number; interval: number }`, the default `60` tokens per `60_000` ms when `limit === true`, and `ws-shared.ts` call semantics.

All other replacements preserve existing public TypeScript and Python signatures, runtime behavior, and wire outputs without breaking changes.

### Per-component behavioral contracts

- **Google OAuth (`typeferry-ts/src/auth/server/oauth/google.ts`)**:
  - `GoogleOAuthProvider` preserves `name = 'google'`, `GoogleOAuthConfig` (`clientId`, `clientSecret`, optional `redirectUri` defaulting to `'postmessage'`), and `exchangeCode(code): Promise<OAuthUserProfile>`.
  - Token exchange sends `application/x-www-form-urlencoded` POST (`code`, `client_id`, `client_secret`, `redirect_uri`, `grant_type=authorization_code`) to `https://oauth2.googleapis.com/token` with a bounded request timeout.
  - ID-token verification enforces compact 3-part JWS syntax, `header.alg === 'RS256'`, non-empty `header.kid`, RSA-SHA256 signature verification against a matching RSA JWK from `https://www.googleapis.com/oauth2/v3/certs`, `iss` in `{'accounts.google.com', 'https://accounts.google.com'}`, `aud === clientId` (or array containing `clientId` with `azp === clientId`), `exp` not expired, `nbf` (if present) not in the future, and non-empty string `sub`.
  - JWKS cache respects `Cache-Control: max-age` within safe bounds and performs at most one cooldown-limited refresh when an unknown `kid` is encountered.
- **HMAC JWT (`typeferry-ts/src/auth/server/jwt-utils.ts` and `typeferry-py/src/typeferry/auth/jwt_utils.py`)**:
  - Supports exclusively `HS256`, `HS384`, and `HS512`.
  - Rejects empty secrets, `alg: "none"`, header/config algorithm mismatch, malformed base64url segments, non-object headers or payloads, missing or non-finite numeric `exp`/`iat`, expired tokens, `nbf` in the future, tokens older than `accessTokenExpiryMinutes * 60` from `iat`, and `iat > now + JWT_CLOCK_SKEW_SECONDS` (`5` seconds).
  - Compares signatures in constant time (`node:crypto` `timingSafeEqual` in TS; `hmac.compare_digest` in Python).
  - Preserves case-insensitive `Bearer ` prefix stripping and `decodeToken`/`decode_token` unverified inspection returning `null`/`None` on parse errors.
  - Tokens signed by `typeferry-ts` verify in `typeferry-py` and vice versa (`PROTOCOL.md` section 8.2).
- **Decorator transform (`typeferry-ts/src/application/test-config.ts`, `typeferry-ts/vitest-decorator-transform.ts`)**:
  - Shared internal Vite plugin transforms `.ts`/`.tsx` modules containing decorators via `esbuild.transform` with `supported: { decorators: false }`, matching `src/application/server-build.ts`.
  - Preserves sourcemaps and all TypeFerry decorator suites (`@Method`, `@Namespace`, `@Protected`, `@Cached`, `@Schema`, `@Use`, `@Collection`, `@Watch`).
- **Browser debounce (`typeferry-ts/src/react/hooks/use-method.tsx`)**:
  - Internal `useDebouncedCallback(fn, delay)` invokes the latest callback reference after `delay` ms of trailing inactivity, exposes `.cancel()`, cancels pending timers on unmount, and never resets unrelated state.
- **Deep equality (`typeferry-ts/src/utils/deep-equal.ts`)**:
  - Replaces `fast-deep-equal` in `client.ts`, `context-manager.ts`, and `use-object.tsx`.
  - Matches `fast-deep-equal` semantics for primitives (including `NaN === NaN`), `null`/`undefined`, plain objects, arrays, `Date`, `RegExp`, and `Uint8Array`/typed arrays, returning `false` on constructor mismatches without throwing on prototype-less objects.
- **Process-tree termination (`typeferry-ts/src/application/develop.ts`)**:
  - Spawns the dev backend child in its own process group on POSIX (`detached: true`) and sends signals to `-pid` (treating `ESRCH` as already terminated), with `taskkill /pid <pid> /T /F` via `execFile` on Windows.
- **Config loader (`typeferry-ts/src/application/config.ts`)**:
  - Replaces `jiti` in `loadApplicationConfig(root)` by bundling `typeferry.config.ts` with `esbuild` (externalizing bare package imports, resolving `@/` alias to `root`, targeting ESM) into a disposable temp `.mjs` file removed in `finally`, then importing its default export via `pathToFileURL`.
- **Python device info (`typeferry-py/src/typeferry/auth/device_info.py`)**:
  - Ports `typeferry-ts/src/auth/server/device-info.ts` directly to Python stdlib (`re`), preserving the 512-character truncation cap, case-insensitive header lookup, `ip`, `user_agent`, `browser`, `os`, and `device_type` classification across desktop, iOS, Android, Windows Phone, and Smart TV user agents.
  - Removes `ua_parser` mypy overrides from `typeferry-py/pyproject.toml`.

## Design

```text
Dependency Replacement Architecture & Wave Boundaries
=====================================================

Wave 0 (Dead deps)
  typeferry-ts: drop @lukeed/uuid (-2 pkgs)
  typeferry-py: drop authlib + joserfc pin

Wave 1 (Auth & OAuth — biggest combined impact)
  google-auth-library ──> src/auth/server/oauth/google.ts (fetch + node:crypto RS256 JWKS)
  jsonwebtoken        ──> src/auth/server/jwt-utils.ts    (node:crypto HMAC HS256/384/512)
  Combined drop: -29 pkgs (incl. 5 shared: jws, jwa, ecdsa-sig-formatter,
                 buffer-equal-constant-time, safe-buffer), -10.78 MB, -329 KB min

Wave 2 (Build/Test/CLI tooling)
  @babel/* + @rollup/plugin-babel ──> src/application/decorator-transform.ts (esbuild) (-14 pkgs)
  tree-kill                       ──> src/application/develop.ts (POSIX -pid / taskkill) (-1 pkg)
  jiti                            ──> src/application/config.ts (esbuild bundle + import) (0 excl.)

Wave 3 (Zero-dependency browser bundle)
  use-debounce    ──> src/react/hooks/use-method.tsx (local hook) (-1 pkg, -2.2 KB min)
  fast-deep-equal ──> src/utils/deep-equal.ts (local helper)      (-1.3 KB min)

Wave 4 (Server rate limiter)
  limiter ──> src/server/token-bucket.ts (monotonic performance.now()) (-2 pkgs, -3.0 KB min)

Wave 5 (Internal RESP2 Redis client)
  redis ──> src/server/transports/resp2-client.ts (node:net + node:tls)
        ──> src/server/transports/redis-transport.ts + server.ts + test harnesses
        Drop: -10 pkgs, -0.95 MB, -284 KB min

Wave 6 (Python [auth] parity)
  ua-parser ──> typeferry-py/src/typeferry/auth/device_info.py (port of TS regex parser)
  pyjwt     ──> typeferry-py/src/typeferry/auth/jwt_utils.py   (stdlib hmac + hashlib)
```

### Key internal module sketches

- **`resp2-client.ts`** (`typeferry-ts/src/server/transports/resp2-client.ts`):
  - Incremental streaming RESP2 parser operating on `Buffer` slices (handles split TCP packets, multibulk arrays `*N\r\n`, bulk strings `$N\r\n...\r\n`, null bulk `$-1\r\n`, simple strings `+`, integers `:`, and errors `-`).
  - Command mode uses a FIFO promise queue for request/response commands (`AUTH`, `SELECT`, `PUBLISH`, `DEL`, `SREM`, `SMEMBERS`, `SCARD`, `QUIT`).
  - Subscriber mode (`pSubscribe`) routes pushed `["pmessage", pattern, channel, payload]` frames to registered pattern listeners and resolves `pSubscribe()` only after the `["psubscribe", pattern, count]` confirmation frame arrives (preserving `RedisTestUtility.subscribe().ready` race-free semantics).
  - Supports `redis://`, `rediss://`, `valkey://`, `valkeys://` via `normalizeRedisUrl`, URL-decoded credentials (`AUTH username password` for ACLs or `AUTH password` when only password is set), DB selection (`SELECT <db>`), IPv6 literals, TLS via `node:tls`, bounded connect timeout, and graceful `quit()` + socket teardown.
- **`google.ts` JWKS verifier**:
  - Maintains an in-process JWKS cache `{ keys: Map<string, KeyObject>, expiresAtMs: number, lastForcedRefreshMs: number }`.
  - Parses `Cache-Control: max-age=<seconds>` clamped to `[60s, 24h]` (default `3600s`).
  - Enforces a minimum cooldown (e.g., `30s`) between forced refreshes triggered by an unknown `kid` to prevent attacker-controlled tokens from causing outbound JWKS request storms.

## Security and data

This work touches **authentication, cryptography, network parsing, and subprocess handling**; no persisted data formats or wire schemas change.

- **JWT verification (TS & Python)**:
  - Algorithm confusion is prevented by validating the decoded header `alg` against the single configured allowlisted algorithm (`HS256`, `HS384`, or `HS512`) before computing the HMAC, and comparing MAC bytes in constant time.
  - Strict base64url parsing rejects padded, non-canonical, or multi-dot malformed tokens.
- **Google OAuth ID-token verification (TS)**:
  - Pins token exchange and JWKS retrieval to Google HTTPS endpoints (overridable only via explicit test/internal options, never from untrusted request input).
  - Requires `RS256`, valid RSA JWK matching `kid`, verified `iss`/`aud`/`azp`/`exp`/`nbf`, and bounded HTTP timeouts (`AbortSignal.timeout`).
  - Protects against unknown-`kid` JWKS amplification via a refresh cooldown.
- **RESP2 client (TS)**:
  - Preserves Redis envelope HMAC-SHA256 signing and constant-time verification (`PROTOCOL.md` section 2.3).
  - Uses explicit RESP2 bulk-string byte-length framing (`$<byteLength>\r\n<bytes>\r\n`), preventing CRLF command injection in arguments or channels.
  - Defaults TLS `rejectUnauthorized` to `true` for `rediss://`/`valkeys://`.
  - Bounds single inbound frame size and parser buffer growth to fail closed on malformed or hostile broker streams.
- **Config loader (`esbuild`)**:
  - Writes temporary compiled config files to a private per-load temporary directory (`mkdtemp`) and removes the directory in `finally`, avoiding stale files or predictable temp paths.
- **Process termination**:
  - Uses `execFile` (never shell interpolation) on Windows and numeric PID signaling on POSIX.

## Acceptance criteria

1. **Zero unused or replaced dependencies remain**:
   - None of `@lukeed/uuid`, `google-auth-library`, `jsonwebtoken`, `@babel/plugin-proposal-decorators`, `@rollup/plugin-babel`, `@babel/core`, `redis`, `use-debounce`, `fast-deep-equal`, `limiter`, `tree-kill`, or `jiti` appear in `typeferry-ts/package.json` `dependencies` (nor `@types/jsonwebtoken` in `devDependencies`), emitted `dist/` imports, or generated `.d.ts` declarations.
   - None of `authlib`, `joserfc`, `ua-parser`, or `pyjwt` appear in `typeferry-py/pyproject.toml` or `typeferry-py/requirements-ci.txt`.
2. **Measurable graph and bundle reduction**:
   - `typeferry-ts/package-lock.json` runtime graph drops by at least 59 packages (from 400 to <= 341), and `node-domexception` is absent from the runtime graph.
   - Browser bundle (`client`, `react`, `ejson`, `minimongo`, `auth/client`) contains zero third-party `node_modules` imports.
   - Server + auth + OAuth `esbuild` bundle shrinks by at least 550 KB minified / 145 KB gzipped compared to the 783.5 KB / 221.9 KB baseline.
3. **Authentication & OAuth parity**:
   - `signAccessToken`, `verifyAccessToken`, and `decodeToken` pass all existing and expanded edge-case tests (including `alg: "none"`, mismatched algorithm, tampered signature/header/payload, expired `exp`, expired `maxAge`, future `iat` beyond 5 s skew, `Bearer ` prefix, and TS <-> Python cross-verification).
   - `GoogleOAuthProvider.exchangeCode` verifies real RS256-signed test tokens against a local mock JWKS server, rejects invalid signatures, wrong `alg`/`kid`/`iss`/`aud`/`exp`/`nbf`, handles key rotation once per cooldown, and surfaces HTTP/token errors cleanly.
4. **RESP2 Redis transport parity**:
   - `RedisTransport` passes all unit, Valkey URL normalization, HMAC signing/verification, integration, and cross-language conformance fixtures (`redis` and `redis_codec`) against a live ephemeral Redis server, including chunked TCP frames, `pSubscribe` readiness, `getStats()`, `AUTH`, and clean `close()` without hanging handles.
5. **Browser, server, CLI, and test-runner behavior preserved**:
   - `useMethod` debouncing and cancellation, `useObject`/`Client`/`ContextManager` deep-equality updates, `ClientNode` WebSocket rate limiting, `typeferry develop` child-tree shutdown, `typeferry.config.ts` loading with `@/` path aliases, and all TC39 decorator unit/integration tests preserve observable behavior.
6. **Python `[auth]` parity**:
   - `parse_device_info` produces matching `browser`, `os`, and `device_type` outputs for the shared TypeScript and Python user-agent test matrix without `ua-parser`.
   - `sign_access_token`, `verify_access_token`, and `decode_token` pass all Python unit and cross-language token tests without `pyjwt`, and `mypy --strict` passes with `ua_parser` overrides removed.
7. **Supply-chain and consumer integrity**:
   - Clean `npm ci`, low-threshold npm audit, release package inspection (`scripts/verify-release-package.mjs`), and generic packed consumer verification (`npm run verify:consumer`) succeed, with no unintended changes to unrelated locked package versions or integrity digests.

### Verification strategy

| Area | Verification methods |
|---|---|
| Auth & OAuth (TS) | Unit tests for `jwt-utils.unit.spec.ts` and `google.unit.spec.ts` (procedural RSA keypair + local HTTP JWKS/token mock); cross-language TS <-> Python JWT fixture test |
| Decorator transform & CLI | `tool-config.unit.spec.ts`, `config.unit.spec.ts` (including `@/` alias config fixture), `develop` shutdown unit test, full decorator unit + integration suites |
| Browser zero-dep | `use-method.unit.spec.tsx`, `use-object.unit.spec.tsx`, `client.unit.spec.ts`, `context-manager` tests, `test:browser` Chromium suite, `esbuild` browser metafile asserting zero `node_modules` inputs |
| Server limiter & RESP2 Redis | Unit tests for `TokenBucketRateLimiter` and `Resp2RedisClient` (TCP framing, split chunks, errors, auth, pub/sub), `redis-transport.unit.spec.ts`, `redis.integration.spec.ts` against ephemeral Redis, cross-language Redis conformance suite |
| Python `[auth]` | `pytest` unit + conformance suites (`test_auth.py`, `test_ir_unit_tables.py`), `ruff check`, `mypy` strict, regenerated `requirements-ci.txt` check |
| Release & supply chain | `npm run lint`, `npm run typecheck`, `npm test`, `npm run build`, `npm run verify:consumer`, `node scripts/verify-release-package.mjs`, lockfile delta and audit check |

## Risks and recovery

- **Breaking public TypeScript types (`RedisTransportOptions`/`pub`/`sub` and `ClientNode.limiter`)**: Consumers accessing `node-redis`-specific client methods on `server.redisTransport.pub` or `RateLimiter`-specific methods on `node.limiter` will see compile errors. Mitigate by documenting the migration in an accepted decision record and release notes before publishing a minor/breaking release.
- **RESP2 edge cases (TCP fragmentation, reconnects, auth, TLS, Valkey)**: Hand-written socket parsers can mishandle partial multibulk frames or UTF-8 multi-byte boundaries. Mitigate with property/chunk-boundary unit tests (1-byte-at-a-time stream feeding, multi-byte UTF-8 payloads, interleaved `pmessage` + command responses) plus live Redis integration and conformance suites.
- **JWKS key rotation and clock skew in Google OAuth**: Over-aggressive caching could reject tokens signed by newly rotated Google keys; unthrottled refreshes could allow DoS. Mitigate with bounded `Cache-Control` caching and a cooldown-gated single refresh on unknown `kid`.
- **`esbuild` TC39 decorator edge cases**: Subtle transform differences between Babel `2023-11` and `esbuild` could surface in metadata or field initializers. Mitigate by running the full unit, integration, and packed-consumer decorator suites immediately after swapping `vitest-decorator-transform.ts` and `test-config.ts`.
- **`typeferry.config.ts` loading edge cases**: Config files using relative TypeScript imports, `@/` aliases, or top-level ESM syntax must work identically without `jiti`. Mitigate by bundling config files with `esbuild` (externalizing packages) and verifying against both `config.unit.spec.ts` and `verify:consumer`.
- **Recovery**: Execute each wave as an isolated, verified commit (manifest + lockfile + source + tests). Any wave can be reverted independently without unwinding prior waves; no data migrations or runtime state changes occur.

## Execution checklist

- [x] Record an accepted decision under `decisions/` authorizing the public TypeScript type changes for `RedisTransportOptions`/`pub`/`sub` and `ClientNode.limiter`.
- [x] **Wave 0**: Remove unused `@lukeed/uuid` from `typeferry-ts` and unused `authlib` + `joserfc` pin from `typeferry-py`; verify lockfiles and suites.
- [x] **Wave 1**: Replace `jsonwebtoken` (+ `@types/jsonwebtoken`) and `google-auth-library` in `typeferry-ts` with `node:crypto` + native `fetch`; add characterization and mock-JWKS tests; verify lockfile drops 29 packages and `node-domexception`.
- [x] **Wave 2**: Replace `@babel/plugin-proposal-decorators`, `@rollup/plugin-babel`, direct `@babel/core`, `tree-kill`, and `jiti` in `typeferry-ts`; verify decorator, config (`@/` alias), and dev-shutdown tests plus packed consumer.
- [x] **Wave 3**: Replace `use-debounce` and `fast-deep-equal` in `typeferry-ts`; verify unit + Chromium suites and confirm zero third-party imports in the browser bundle.
- [x] **Wave 4**: Replace `limiter` with internal `TokenBucketRateLimiter`; verify WebSocket rate-limit unit and integration tests.
- [x] **Wave 5**: Implement internal `Resp2RedisClient` and migrate `RedisTransport`, `Server`, `RedisTestUtility`, and conformance `wire-driver`; verify chunk-framing unit tests, live Redis integration, and cross-language conformance fixtures.
- [x] **Wave 6**: Replace `ua-parser` and `pyjwt` in `typeferry-py` with stdlib implementations; remove mypy overrides, regenerate `requirements-ci.txt`, and verify `pytest`, `ruff`, and `mypy`.
- [x] Run full repository verification gates, measure final lockfile and bundle deltas, update `Verification results` below, and transition spec status to `shipped`.

## Verification results

### Wave 0 (Unused `@lukeed/uuid` and `authlib` / `joserfc`)

- **TypeScript (`typeferry-ts`)**: `npm uninstall @lukeed/uuid` removed 2 lock entries (`@lukeed/uuid`, `@lukeed/csprng`; 541 -> 539; runtime graph 371 -> 369) with zero retained version or integrity changes.
- **Python (`typeferry-py`)**: Removed `authlib>=1.9.1` and `joserfc>=1.7.6` from `pyproject.toml`, regenerated `requirements-ci.txt` via `uv pip compile --no-upgrade --generate-hashes --universal --python-version 3.12 --extra all --extra dev`, and verified `.venv/bin/python -m pytest` (358 passed), `.venv/bin/python -m ruff check .` (passed), and `.venv/bin/python -m mypy` (54 source files, 0 issues).

### Wave 1 (`jsonwebtoken`, `@types/jsonwebtoken`, `google-auth-library`)

- **Lockfile & install**: `npm uninstall jsonwebtoken @types/jsonwebtoken google-auth-library` removed 29 runtime graph entries (400 -> 371) and 29 lockfile entries (570 -> 541: 27 runtime-only packages plus `@types/jsonwebtoken` and `@types/ms`, while `base64-js` and `safe-buffer` remain under `devDependencies` only). It removed `node-domexception` and all Node 24 fetch/stream polyfills, and kept all retained package versions and integrity digests unchanged. `npm ci --no-audit --no-fund` and `just audit-npm-dependencies` (0 vulnerabilities in `typeferry-ts` and `template`) passed.
- **Bundle & `dist/` checks**: Zero references to `jsonwebtoken` or `google-auth-library` in `typeferry-ts/dist/`. Server + auth + OAuth `esbuild` bundle dropped from 783.5 KB min / 221.9 KB gz to **460.1 KB min / 125.0 KB gz** (-323.4 KB min / -41.3%, -96.8 KB gz / -43.6%).
- **TypeScript suites** (Node `v24.19.0`, npm `11.17.0`):
  - `npm run lint` (`eslint src/`): passed (0 errors).
  - `npm run typecheck` (`tsc --noEmit`): passed (0 errors).
  - `npm run test:unit`: 168 files, 2,114 tests passed (including 31 in `jwt-utils.unit.spec.ts`, 12 in `google.unit.spec.ts`, 43 in `session-manager.unit.spec.ts`, 69 in `ir-unit-tables.unit.spec.ts`).
  - `../scripts/run-with-mongodb.sh ../scripts/run-with-redis.sh ... npm run test:integration`: 18 files, 125 tests passed.
  - `npm run test:browser`: 5 files, 25 Chromium tests passed.
  - `npm run build`, `npm run verify:consumer`, and `node ../scripts/verify-release-package.mjs` (706 allowed files, 466,972 bytes packed): all passed.
- **Cross-language verification**: `typeferry-py/.venv/bin/python -m pytest tests/conformance` passed 69/69 tests, and live `HS384` JWT round-trip verification between built `typeferry-ts/dist/auth/server/jwt-utils.js` and `typeferry-py` passed in both directions.
- **Post-Wave-1 `rrf` hardening**: Added `alg: 'RS256'` JWK filtering, `Age`-header-adjusted JWKS TTL calculation, non-empty `clientId` audience guard, multiline JSDoc on `JWT_CLOCK_SKEW_SECONDS`, plain-object payload validation in `signAccessToken`, and matching unit tests in `google.unit.spec.ts` and `jwt-utils.unit.spec.ts`.

### Wave 2 (Babel decorator stack, `tree-kill`, `jiti`)

- **Lockfile**: `npm uninstall @babel/core @babel/plugin-proposal-decorators @rollup/plugin-babel tree-kill jiti` removed 14 lock entries (539 -> 525) and dropped 15 runtime graph entries (369 -> 354; `@babel/core`, `jiti`, and `tree-kill` remain only transitively via `eslint-plugin-react-hooks`, `@tailwindcss/vite`, and dev-only `@capacitor/cli`), with zero retained version or integrity changes.
- **TypeScript verification**: `npm run lint` (0 errors), `npm run typecheck` (0 errors), targeted unit suite (`src/application/`, `decorators.unit.spec.ts`, `mongodb/decorators.unit.spec.ts`: 23 files, 233 tests passed), targeted integration suite (`live-views.integration.spec.ts`, `proxy.integration.spec.ts`: 2 files, 8 tests passed), `npm run build`, and `npm run verify:consumer` (265 consumer packages installed, down from 281) all passed.

### Wave 3 (`use-debounce`, `fast-deep-equal`)

- **Lockfile**: `npm uninstall use-debounce fast-deep-equal` removed `use-debounce` (525 -> 524; runtime graph 354 -> 353; `fast-deep-equal` remains only transitively via `eslint` -> `ajv`), with zero retained version or integrity changes.
- **Browser bundle**: `esbuild` browser bundle (`client`, `react`, `ejson`, `minimongo`, `auth/client`, peer deps external) has **0** `node_modules` inputs at **95.4 KB min (97,673 B) / 29.8 KB gz (30,487 B)** (down from 97.4 KB / 30.7 KB).
- **TypeScript verification**: `npm ci --no-audit --no-fund`, `npm audit --audit-level=low`, `just audit-npm-dependencies` (0 vulnerabilities in `typeferry-ts` and `template`), `npm run lint`, `npm run typecheck`, `npm run test:unit` (172 files, 2,137 tests), `../scripts/run-with-mongodb.sh ../scripts/run-with-redis.sh ... npm run test:integration` (18 files, 125 tests), `npm run test:browser` (5 files, 25 Chromium tests), `npm run build` (zero removed imports in `dist/`), `npm run verify:consumer` (263 consumer packages installed), and `node ../scripts/verify-release-package.mjs` (715 allowed files, 471,079 bytes packed) all passed.
- **Post-Wave-2/3 `rrf` hardening**: Added `export @decorator` detection and cross-platform `node_modules` path filtering in `decorator-transform.ts`, PID validation and non-detached fallback signaling in `terminateProcessTree`, matching unit tests in `decorator-transform.unit.spec.ts` and `develop.unit.spec.ts`, and removed external package reference from `deepEqual` JSDoc.

### Wave 4 (`limiter`)

- **Decision & Lockfile**: Recorded [2026-12-07-internal-rate-limiter-and-resp2-redis-client.md](../decisions/2026-12-07-internal-rate-limiter-and-resp2-redis-client.md). `npm uninstall limiter` removed `limiter` and `just-performance` (524 -> 522; runtime graph 353 -> 351) with zero retained version or integrity changes.
- **TypeScript verification**: `npm run lint` (0 errors), `npm run typecheck` (0 errors), and targeted unit suite (`token-bucket.unit.spec.ts`, `client-node.unit.spec.ts`, `ws-shared.unit.spec.ts`, `auth.unit.spec.ts`: 4 files, 133 tests passed).

### Wave 5 (`redis` -> internal `Resp2RedisClient`)

- **Lockfile & bundle**: `npm uninstall redis` removed all 10 `redis` packages (`redis`, `@redis/*`, `cluster-key-slot`, `generic-pool`, `yallist`; lockfile 522 -> 512; runtime graph 351 -> 341) with zero retained version or integrity changes. Server + auth + OAuth `esbuild` bundle dropped from 783.5 KB min / 221.9 KB gz to **188.4 KB min (192,923 B) / 60.5 KB gz (61,980 B)** (-595.1 KB min / -76.0%, -161.3 KB gz / -72.7%), leaving only `@hono/node-server`, `hono`, and `ws` in server third-party inputs.
- **TypeScript verification**: `npm ci --no-audit --no-fund`, `npm audit --audit-level=low`, `just audit-npm-dependencies` (0 vulnerabilities in `typeferry-ts` and `template`), `npm run lint`, `npm run typecheck`, `npm run test:unit` (174 files, 2,151 tests including 7 in `resp2-client.unit.spec.ts`), `../scripts/run-with-mongodb.sh ../scripts/run-with-redis.sh ... npm run test:integration` (18 files, 125 tests including `redis.integration.spec.ts` and `workos.integration.spec.ts`), `npm run test:browser` (5 files, 25 Chromium tests), `npm run build` (zero `limiter` or `redis` imports in `dist/`), `npm run verify:consumer` (251 consumer packages installed), and `node ../scripts/verify-release-package.mjs` (721 allowed files, 480,904 bytes packed) all passed.

### Wave 6 (`ua-parser` and `pyjwt` -> Python stdlib)

- **Dependencies & lockfile**: Removed `pyjwt>=2.15.0`, `ua-parser>=1.0`, `ua_parser` / `ua_parser.*`, and `typeferry.auth.device_info` mypy overrides from `typeferry-py/pyproject.toml`, and regenerated `typeferry-py/requirements-ci.txt` via `uv pip compile --no-upgrade --generate-hashes --universal --python-version 3.12 --extra all --extra dev` (removing `pyjwt`, `ua-parser`, and `ua-parser-builtins` while preserving the CI-only `pip==26.3` entry).
- **Python verification**: `.venv/bin/python -m pytest` (360 tests passed, including `test_jwt_algorithms_and_hardening` and `test_device_info_classification_matrix`), `.venv/bin/python -m ruff check .` (0 errors), `.venv/bin/python -m mypy` (54 source files, 0 issues), `scripts/test_security_workflows.py` (4 passed), and bidirectional `HS256`/`HS384`/`HS512` token sign/verify parity between `typeferry-ts/dist/auth/server/jwt-utils.js` and `typeferry-py` all passed.

### Post-Wave-4/5/6 `rrf` hardening & final verification

- **Hardening fixes (`dbd9f59`)**:
  - `TokenBucketRateLimiter.tryRemoveTokens` (`typeferry-ts/src/server/token-bucket.ts`): preserves `lastDrip` when the injected clock steps backward so returning to the previous timestamp never refills phantom tokens (`token-bucket.unit.spec.ts` expanded).
  - `Resp2Parser` / `SocketResp2RedisClient` (`typeferry-ts/src/server/transports/resp2-client.ts`): restricts pub/sub `message`/`pmessage` push interception to sockets with active channel/pattern listeners, deduplicates concurrent `connect()` calls, checks closed state immediately after `openSocket`, listens for premature `'close'` during handshake, and attaches a no-op `'error'` listener prior to `socket.destroy()` on timeout/failure (`resp2-client.unit.spec.ts` expanded to 10 tests).
  - `RedisTransport.connect` (`typeferry-ts/src/server/transports/redis-transport.ts`): tracks `closed` state and aborts/cleans up stale pub/sub clients after each `await` if `close()` raced startup.
  - Python auth regexes (`typeferry-py/src/typeferry/auth/jwt_utils.py`, `typeferry-py/src/typeferry/auth/device_info.py`): uses `\A...\Z` anchors and `re.ASCII` flags so trailing newlines and non-ASCII digits/word boundaries are rejected (`test_auth.py` expanded with trailing `\n` JWT rejection assertions).
- **Full repository gates passed after `dbd9f59` edits**:
  - TypeScript (`typeferry-ts`): `npm run lint` (0 errors), `npm run typecheck` (0 errors), `npm run test:unit` (174 files, 2,154 tests passed), `test:integration` with MongoDB+Redis (18 files, 125 tests passed), `npm run test:browser` (5 files, 25 Chromium tests passed), `npm run build`, `npm run verify:consumer` (1 file, 1 test passed), and `node ../scripts/verify-release-package.mjs` (721 allowed files, 481,484 bytes packed) all passed.
  - Python & CI workflows: `(cd typeferry-py && .venv/bin/python -m pytest)` (360 passed), `ruff check .` (0 errors), `mypy` (54 source files, 0 issues), and `scripts/test_security_workflows.py` (4 passed).
  - Audits & cross-runtime conformance: `just audit-npm-dependencies` (0 vulnerabilities in `typeferry-ts` and `template`) and `just verify-shared-fixtures` (TS conformance unit 4 files / 120 tests passed, Python conformance 69 passed, Go `go test -count=1 ./ejson ./redistransport ./runtime ./auth` 4 packages passed, cross-runtime `ir-protocol.integration.spec.ts` 1 file / 108 tests passed across `ts`, `py`, and `go`).
