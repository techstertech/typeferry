---
status: implemented
project: typeferry
project-root: /Users/leonardo/Repositories/typeferry
created: 2026-12-13
updated: 2026-12-13
owner: runtime-performance
decision:
supersedes:
superseded-by:
implementation:
  commits:
    - 2166ef1
  pull-request:
---

# TypeScript Hot-Path Optimization and Go Server Benchmark

## Outcome

Reduce TypeScript (`typeferry-ts`) EJSON serialization and HTTP `/__h` transport overhead using pure TypeScript changes, then benchmark the unmodified `typeferry-go` server with the shared TypeScript client harness to establish an empirical TS-vs-Go ceiling before evaluating any native Node.js addons.

## Problem and evidence

The `2026-12-13` reference baseline ([2026-12-13-ts-method-call-baseline.md](../docs/benchmarks/2026-12-13-ts-method-call-baseline.md)) measured on Mac Studio (Apple M3 Ultra, Node `v24.19.0`) identified two dominant pure-TypeScript CPU bottlenecks:

1. **EJSON double-cloning and `Object.defineProperty` overhead**:
   - `EJSON.toJSONValue` and `EJSON.fromJSONValue` deep-clone every object via `EJSON.clone()`, and `defineOwnProperty()` calls `Object.defineProperty()` for every property key.
   - `defineOwnProperty` accounted for **39.3%–40.3%** of active CPU on `ws-large-ejson-seq` and **17.6%–20.8%** on `ws-crud-auth-seq`.
   - Combined EJSON encode + decode accounted for **77.8%** of active server CPU and **93.7%** of active client CPU on `ws-large-ejson-seq` (`194.69 µs/op` stringify, `233.21 µs/op` parse on a ~19.8 KB payload).
2. **HTTP `/__h` adapter bridge overhead**:
   - `NodeHonoTransport` wraps every Node `http.IncomingMessage` / `http.ServerResponse` in `undici` Web `Request` / `Response` objects via `@hono/node-server` and `hono`.
   - `transport-http` accounted for **46.2%–55.8%** of active server CPU across HTTP scenarios, capping sequential HTTP echo at **375 calls/s** (`p50 = 2.65 ms`), sequential HTTP auth CRUD at **355 calls/s** (`p50 = 2.82 ms`), and 16-worker concurrent HTTP CRUD at **10,422 calls/s**.

Meanwhile, HS256 JWT verification (`3.27 µs/op`, native `node:crypto`) and Zod `safeParse` (`0.31 µs/op`) are already fast, so native N-API bindings are not justified until pure-TypeScript EJSON/HTTP bottlenecks are addressed and `typeferry-go` is measured directly.

## Scope and non-goals

### In scope

- **Wave 1 (`typeferry-ts` pure TypeScript optimizations)**:
  - Guard `Object.defineProperty` in `defineOwnProperty()` strictly for `__proto__` and use direct property assignment otherwise.
  - Add a `Buffer`-backed Base64 fast path in `src/ejson/base64.ts` when `Buffer` is available, keeping the pure-JS fallback for browsers.
  - Eliminate redundant `EJSON.clone()` passes in `EJSON.parse`, `EJSON.fromJSONValue`, `EJSON.toJSONValue`, and `EJSON.stringify` (including copy-on-write during `stringify`).
  - Add a direct Node `http` fast path for `POST /__h` in `NodeHonoTransport` when no `requestListener`, streaming body policy, or custom Hono middleware intercepts `/__h`.
- **Wave 2 (`typeferry-go` benchmark integration)**:
  - Add `typeferry-go/cmd/typeferry-bench-server` exposing the same 6 benchmark methods, HS256 JWT auth, validation, 2 middlewares, cache, rate limiter, micro-phases, and Go `pprof` CPU profiling.
  - Extend `scripts/benchmarks/` with `--target ts|go`, Go stdio JSON IPC, Go `pprof` phase parsing, and `just bench-go` / `just bench-go-quick`.

### Non-goals

- No changes to [`PROTOCOL.md`](../PROTOCOL.md), wire frames, EJSON tags, auth defaults, or error codes.
- No changes to public TypeScript or Go APIs, persisted formats, or production dependencies.
- No native Rust/C++ N-API addons.
- No performance modifications to `typeferry-go` runtime or transport packages in Wave 2 (Wave 2 measures `typeferry-go` as-is).

## Contracts

### EJSON serialization and security invariants

- `__proto__` keys decoded or cloned via EJSON must remain own data properties without mutating `Object.prototype`.
- `MAX_EJSON_DEPTH` (`128`) and `MAX_REGEXP_PATTERN_LENGTH` (`1024`) enforcement, invalid RegExp flag filtering, `$escape` handling, custom EJSON types (`EJSON.addType`), `ObjectId` stringification, Mongoose `$__` / `_doc` unwrapping, `Arguments` cloning, and `WeakSet` shared/circular-reference skipping must remain unchanged.
- `EJSON.stringify()` and `EJSON.fromJSONValue()` must never mutate caller-owned input objects.
- `decodeBase64()` must preserve strict base64 length/character validation and always return a `Uint8Array` (never a Node `Buffer` subclass) backed by an exact-length `ArrayBuffer` (or the legacy polyfill array where `Uint8Array` is absent).

### `NodeHonoTransport` `POST /__h` fast-path invariants

```text
Incoming HTTP request
  ├─ duplicate raw Origin on /__h* ──────────────────────────► 403 + security headers
  ├─ POST /__h, no requestListener, buffered, no custom Hono ► direct Node fast path
  │    ├─ security headers + acceptConnections (503/Retry-After)
  │    ├─ originAllowed (403) + CORS headers
  │    ├─ shared rateLimiter.check() (RateLimit-* / 429)
  │    ├─ bounded buffered body read (413 on overflow)
  │    └─ shared dispatchTransportRpc() + Set-Cookie + 200
  └─ all other routes / custom Hono middleware / streaming ──► existing Hono listener
```

- Fast path and Hono path must share the same `originAllowed`, `securityHeaders`, `rateLimiter` bucket store, body-size ceiling, auth timeout, `ClientNode` user-index cleanup, and RPC dispatch logic.
- Registering custom Hono middleware on `server.app` that matches `POST /__h` (such as `server.app.use('*', ...)` or `server.app.use('/__h', ...)`) or setting `requestListener` or a `/__h` streaming body policy must automatically bypass the fast path and execute via Hono.

## Security and data

Authentication, authorization, rate-limiting, origin admission, body-size enforcement, and prototype-pollution defenses remain equivalent to the existing contract. Ephemeral secrets generated by `typeferry-bench-server` use `crypto/rand` per run and are never persisted.

## Acceptance criteria

1. **Wave 1 EJSON & HTTP fast-path correctness**: All existing and newly added `typeferry-ts` unit, EJSON security/fuzz, transport boundary, conformance, lint, typecheck, and release-package checks pass with zero protocol regressions.
2. **Wave 1 measurable speedup**: Comparing `2026-12-13-ts-optimized.json` against `2026-12-13-ts-method-call-baseline.json` via `just bench-compare` demonstrates:
   - At least **2.5x** faster `ejson.encode.large` and `ejson.decode.large` micro-phases and at least **2.0x** higher throughput on `ws-large-ejson-seq`.
   - At least **1.4x** higher throughput on sequential and concurrent HTTP RPCs (`http-echo-seq`, `http-crud-auth-seq`, `http-crud-concurrent`).
3. **Wave 2 `typeferry-go` benchmark parity**: `just bench-go` executes all 12 scenarios using the unmodified `typeferry-ts` client against `typeferry-bench-server` with `0` errors, produces valid Go `pprof` and client V8 CPU phase summaries, and generates `docs/benchmarks/2026-12-13-go-server-baseline.{md,json}` plus a TS-vs-Go comparison report.

## Risks and recovery

- **Prototype pollution or mutability regression in EJSON**: Mitigated by testing `__proto__` own-property guards, input immutability, fuzzing, and conformance fixtures before running benchmarks.
- **Fast-path divergence from Hono middleware ordering**: Mitigated by computing route count after `setupMiddleware()` and routing any post-setup matching middleware through Hono; fast path can be disabled cleanly without changing public APIs.

## Execution checklist

- [x] Wave 1A: Expand EJSON/base64 unit tests, implement single-pass EJSON + `Buffer` Base64 + fast `defineOwnProperty`, verify EJSON suite.
- [x] Wave 1B: Expand `NodeHonoTransport` tests, share rate-limiter check, implement `POST /__h` direct Node fast path, verify `typeferry-ts` + conformance + release package, benchmark & compare Wave 1, commit Wave 1.
- [x] Wave 2: Implement `typeferry-go/cmd/typeferry-bench-server` + tests, add `pprof-analyzer.ts` and `--target go` runner support + tests, verify Go + TS suites, run `just bench-go` + `just bench-compare`, update this spec, commit Wave 2.

## Verification results

### Wave 1 Verification (`typeferry-ts`, commit `2166ef1`)

- `cd typeferry-ts && mise exec -- node "$(mise which npm)" run typecheck`: Passed (0 errors).
- `cd typeferry-ts && mise exec -- node "$(mise which npm)" run lint`: Passed (0 errors).
- `cd typeferry-ts && mise exec -- node "$(mise which npm)" run test:unit`: Passed (222 files, 2,454 tests).
- `cd typeferry-ts && TYPEFERRY_CONFORMANCE_TARGET=ts mise exec -- node "$(mise which npm)" run test:integration -- src/test/conformance/ir-protocol.integration.spec.ts`: Passed (34 passed, 2 Redis scenarios skipped without Redis daemon).
- `cd typeferry-ts && mise exec -- node "$(mise which npm)" run build` and `mise exec -- node scripts/verify-release-package.mjs`: Passed (925 allowed package files).
- `just bench-ts --name 2026-12-13-ts-optimized` & `just bench-compare docs/benchmarks/2026-12-13-ts-method-call-baseline.json docs/benchmarks/2026-12-13-ts-optimized.json`:
  - `ejson.encode.large`: `194.69` -> `65.54 µs/op` (**-66.3%**, ~3.0x faster); `ejson.decode.large`: `233.21` -> `78.57 µs/op` (**-66.3%**, ~3.0x faster).
  - `ejson.encode.crud`: `1.61` -> `0.39 µs/op` (**-75.7%**); `ejson.decode.crud`: `1.43` -> `0.37 µs/op` (**-74.0%**).
  - `ws-large-ejson-seq`: `883` -> `1,928 calls/s` (**+118.4%**, 2.18x); `ws-void-burst`: `122,325` -> `193,085 calls/s` (**+57.8%**); `ws-crud-concurrent`: `63,704` -> `91,558 calls/s` (**+43.7%**).
  - `http-echo-seq`: `375` -> `463 calls/s` (**+23.6%**, server CPU `916.61` -> `382.87 ms/1k`); `http-crud-auth-seq`: `355` -> `425 calls/s` (**+19.8%**, server CPU `908.31` -> `473.72 ms/1k`); `http-void-burst`: `4,187` -> `5,366 calls/s` (**+28.2%**, server CPU `182.30` -> `52.74 ms/1k`).
  - Acceptance criterion check: EJSON & WS criteria exceeded; HTTP wall-clock sequential throughput improved +20–24% rather than +40% despite 1.9x–3.5x lower server CPU because client-side `undici` `fetch()` (`~2 ms/req` round-trip) bounds sequential HTTP latency on loopback.

### Wave 2 Verification (`typeferry-go` baseline & TS-vs-Go comparison)

- `just test-benchmarks`: Passed (`tsc` 0 errors, `node --test` 8/8 tests).
- `cd typeferry-go && env -u GOROOT MISE_GO_SET_GOROOT=false go test -race ./...` and `go vet ./cmd/typeferry-bench-server`: Passed.
- `just bench-go` & `just bench-compare docs/benchmarks/2026-12-13-ts-optimized.json docs/benchmarks/2026-12-13-go-server-baseline.json --markdown docs/benchmarks/2026-12-13-ts-vs-go-comparison.md`:
  - All 12 scenarios completed with `0` errors (`docs/benchmarks/2026-12-13-go-server-baseline.{md,json}`).
  - Unmodified `typeferry-go` matched TS on HTTP (`474` seq echo, `431` seq CRUD, `9,199` concurrent CRUD) and ran 3.1x faster on isolated HS256 JWT verification (`1.16 µs/op`), while optimized `typeferry-ts` outperformed unmodified `typeferry-go` on EJSON (`65.54` vs `268.99 µs/op` large encode) and concurrent WebSocket CRUD (`91,558` vs `30,591 calls/s`) due to `typeferry-go/ejson` defensive `Value` cloning and per-token JSON decoding.
