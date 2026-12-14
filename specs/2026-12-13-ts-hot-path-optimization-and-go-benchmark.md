---
status: active
project: typeferry
project-root: /Users/leonardo/Repositories/typeferry
created: 2026-12-13
updated: 2026-12-13
owner: runtime-performance
decision:
supersedes:
superseded-by:
implementation:
  commits: []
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

- [ ] Wave 1A: Expand EJSON/base64 unit tests, implement single-pass EJSON + `Buffer` Base64 + fast `defineOwnProperty`, verify EJSON suite.
- [ ] Wave 1B: Expand `NodeHonoTransport` tests, share rate-limiter check, implement `POST /__h` direct Node fast path, verify `typeferry-ts` + conformance + release package, benchmark & compare Wave 1, commit Wave 1.
- [ ] Wave 2: Implement `typeferry-go/cmd/typeferry-bench-server` + tests, add `pprof-analyzer.ts` and `--target go` runner support + tests, verify Go + TS suites, run `just bench-go` + `just bench-compare`, update this spec, commit Wave 2.

## Verification results

Pending execution of Wave 1 and Wave 2.
