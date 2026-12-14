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
    - 03bc799
    - 3a6e07b
  pull-request:
---

# Go & TypeScript Hot-Path Optimizations and Real-Time WebSocket Fan-Out Benchmarks

## Outcome

Eliminate remaining CPU bottlenecks in `typeferry-go` (EJSON parsing/stringification, recursive value cloning, and `O(N)` HTTP rate limiting) and `typeferry-ts` (per-call middleware wrapping, full-cache scan on misses, unconditional `METHOD_EXECUTION` telemetry, and unresolved HTTP `client.void()` promises), then add repeatable multi-client WebSocket channel fan-out benchmarks across 50, 200, and 500 subscribers for both runtimes.

## Problem and evidence

Follow-on profiling from [2026-12-13-ts-hot-path-optimization-and-go-benchmark.md](2026-12-13-ts-hot-path-optimization-and-go-benchmark.md) and [2026-12-13-ts-vs-go-comparison.md](../docs/benchmarks/2026-12-13-ts-vs-go-comparison.md) identified concrete hot paths in both implementations:

1. **`typeferry-go` EJSON & HTTP transport (`pprof` baseline)**:
   - `ejson/value.go` invokes recursive `cloneValue()` inside `Object()`, `Array()`, `Custom()`, `Fields()`, `Items()`, and `Lookup()`, producing quadratic allocations on nested payloads.
   - `ejson/codec.go` allocates a fresh `json.NewEncoder` for every encoded string key and value, clones and sorts object field slices even when `!canonical` and no JS array-index keys exist, and parses EJSON via two-pass tokenizing `json.NewDecoder`.
   - `httptransport/http.go` scans a per-IP `[]time.Time` slice linearly on every HTTP request, making burst admission `O(N)` per request (`limiter.consume` at **20.6%** flat CPU in `http-void-burst`).
   - `runtime/events.go` snapshots the room client slice twice in `EmitEvent` and `PropagateEvent`.
2. **`typeferry-ts` dispatch hot paths & `client.void()` HTTP bug**:
   - `Method.runMiddleware()` (`src/server/method.ts`) re-wraps every middleware with `intercept()` on each invocation.
   - `storeMemoizedEntry()` (`src/server/method.ts`) scans the entire 1,000-entry `Map` on every cache miss (`26.7%` of active server CPU on `ws-cache-miss-seq`) instead of stopping at the first non-expired head entry.
   - `Method.exec()` calls `performance.now()` twice and constructs + emits `METHOD_EXECUTION` telemetry on every RPC even when no external listener observes it, while `EventEmitter2.emit()` and `ServerChannel` (`SystemEvents.includes`) allocate arrays and scan linearly per call.
   - `Client.void()` (`src/client/client.ts:508`) passes `null` instead of `resolve` to `clientHttp.request()`, leaving `await client.void(..., { http: true })` hanging when no `signal` or `beforeDispatch` is provided.
3. **Missing event/channel fan-out visibility**:
   - Current benchmarks only measure 1:1 / worker-pool RPC flows (`PROTOCOL.md` `rpc:call` / `rpc:void`), leaving multi-subscriber WebSocket broadcast fan-out unmeasured between TS and Go.

## Scope and non-goals

### In scope

- **Wave A (`typeferry-go` hot paths)**:
  - Shallow slice boundary copies in `typeferry-go/ejson/value.go` without recursive `cloneValue()`.
  - Direct string escaping, stack-buffered number formatting, zero-copy `orderedFields` fast path, and single-pass `Parse()` scanner in `typeferry-go/ejson/codec.go`.
  - `O(1)` fixed-window HTTP rate limiter in `typeferry-go/httptransport/http.go` preserving `RateLimit-*` headers and `maxLimiterEntries` bound.
  - Remove redundant unused room slice snapshots in `typeferry-go/runtime/events.go`.
- **Wave B (`typeferry-ts` dispatch hot paths + `client.void()` fix)**:
  - Pre-wrap middleware on `Method` with mutation detection, `O(1)` amortized cache eviction in `storeMemoizedEntry()`, zero-alloc fast paths in `EventEmitter2`, `Set`-based `SystemEvents` and `hasEventObservers()` on `ServerChannel`, and conditional `METHOD_EXECUTION` emission.
  - Pass `resolve` in `Client.void()` HTTP branch (`typeferry-ts/src/client/client.ts:508`) and update tests + benchmark client worker.
- **Wave C (WebSocket event/channel fan-out benchmarks)**:
  - Add `bench.fanout` event + `bench.fanoutBroadcast` RPC method to both TS and Go benchmark servers.
  - Build `scripts/benchmarks/fanout-scenarios.ts`, `fanout-worker.ts`, and `run-fanout-benchmarks.ts` measuring 50, 200, and 500 concurrent subscribed WS clients across small (~150 B) and medium (~2.5 KB EJSON) payloads with first/last delivery latency, deliveries/sec, and V8/`pprof` CPU profiles.

### Non-goals

- No changes to [`PROTOCOL.md`](../PROTOCOL.md), wire frame formats, EJSON tags, auth defaults, or error codes.
- No breaking changes to public TS or Go APIs or persisted formats.
- No native N-API addons.

## Contracts & security invariants

- `ejson.Value` remains immutable through public constructors and accessors (`Binary` copies caller `[]byte`; `Array`/`Object`/`Items`/`Fields` copy slice headers so caller mutations never affect `Value`).
- `ejson.Codec.Parse` and `Stringify` preserve `maxEJSONDepth = 128`, `NumberText()` raw finite number spelling, duplicate-key first-insertion-position ordering, `$escape`, canonical UTF-16 ordering with JS array-index priority, and strict JSON validation.
- Go HTTP rate limiting preserves per-key window bounds, `RateLimit-Limit` / `RateLimit-Remaining` / `RateLimit-Reset` response headers, and `maxLimiterEntries = 100_000` saturation eviction.
- TypeScript `Method.exec` preserves `METHOD_EXECUTION` telemetry whenever any `METHOD_EXECUTION` listener OR external `onAny` listener is registered on `Server`, and keeps `redactMethodTelemetry` intact.
- `Client.void(..., { http: true })` and HTTP fallback settle once HTTP `POST /__h` completes with `200` (or reject on transport/non-200 failure).

## Acceptance criteria

1. **Wave A (`typeferry-go`)**: `go vet ./...`, `go test -race -count=1 ./...`, `ejson` fuzz sanity, and `TYPEFERRY_CONFORMANCE_TARGET=go` IR conformance pass with zero regressions; `docs/benchmarks/2026-12-13-go-optimized.{md,json}` demonstrates improved `ejson` and HTTP throughput relative to `2026-12-13-go-server-baseline.json`.
2. **Wave B (`typeferry-ts`)**: `typecheck`, `lint`, `test:unit`, `TYPEFERRY_CONFORMANCE_TARGET=ts` IR conformance, `build`, and `verify-release-package.mjs` pass; `await client.void(..., { http: true })` resolves cleanly; `docs/benchmarks/2026-12-13-ts-optimized-v2.{md,json}` and updated `docs/benchmarks/2026-12-13-ts-vs-go-comparison.md` record improved cache-miss and RPC throughput.
3. **Wave C (WS fan-out suite)**: `just bench-fanout-ts` and `just bench-fanout-go` execute 50, 200, and 500-client room fan-out across small and medium payloads with zero missed deliveries or errors, producing `docs/benchmarks/2026-12-13-ws-fanout-ts-vs-go.{md,json}` with CPU profile breakdowns.

## Execution checklist

- [x] Wave A: Write Go fast-path/rate-limiter unit tests, implement `ejson` + `httptransport` + `events.go` optimizations, verify Go tests + conformance, run `just bench-go`, commit (`03bc799`).
- [x] Wave B: Write TS method/emitter/void unit tests, implement `Method` + `EventEmitter2` + `ServerChannel` + `Client.void` changes, verify TS + conformance + release package, run `just bench-ts` + update comparison report, commit (`3a6e07b`).
- [x] Wave C: Write fan-out unit + Go bench tests, implement `bench.fanout` server hooks + fan-out runner + `just` recipes, run full TS & Go fan-out suites, update docs & spec, commit.

## Verification results

### Wave A Verification (`typeferry-go`)

- `cd typeferry-go && env -u GOROOT MISE_GO_SET_GOROOT=false go vet ./...` and `go test -race -count=1 ./...`: Passed across all Go packages (`auth`, `authoring`, `cmd/typeferry-bench-server`, `ejson`, `httptransport`, `redistransport`, `runtime`, `websocket`).
- `cd typeferry-go && env -u GOROOT MISE_GO_SET_GOROOT=false go test -fuzz=FuzzParseAndStringRoundTrip -fuzztime=5s ./ejson`: Passed (`222,061` executions, `0` failures).
- `cd typeferry-ts && TYPEFERRY_CONFORMANCE_TARGET=go mise exec -- node "$(mise which npm)" run test:integration -- src/test/conformance/ir-protocol.integration.spec.ts`: Passed (`34` passed, `2` Redis scenarios skipped without Redis daemon).
- `just bench-go --name 2026-12-13-go-optimized` & `just bench-compare docs/benchmarks/2026-12-13-go-server-baseline.json docs/benchmarks/2026-12-13-go-optimized.json`:
  - `ejson.encode.small`: `0.94` -> `0.13 µs/op` (**-86.5%**); `ejson.decode.small`: `0.73` -> `0.28 µs/op` (**-61.8%**).
  - `ejson.encode.large`: `268.99` -> `33.72 µs/op` (**-87.5%**, 8.0x faster); `ejson.decode.large`: `214.09` -> `99.25 µs/op` (**-53.6%**).
  - `ws-large-ejson-seq`: `900` -> `2,099 calls/s` (**+133.2%**); `ws-crud-concurrent`: `30,591` -> `56,519 calls/s` (**+84.8%**); `ws-void-burst`: `90,215` -> `124,472 calls/s` (**+38.0%**); `http-large-ejson-seq`: `237` -> `288 calls/s` (**+21.3%**); `http-void-burst`: `4,373` -> `5,129 calls/s` (**+17.3%**).

### Wave B Verification (`typeferry-ts`)

- `just test-benchmarks`: Passed (`tsc --noEmit` + 8/8 unit tests).
- `cd typeferry-ts && mise exec -- node "$(mise which npm)" run typecheck`: Passed (0 errors).
- `cd typeferry-ts && mise exec -- node "$(mise which npm)" run lint`: Passed (0 errors).
- `cd typeferry-ts && mise exec -- node "$(mise which npm)" run test:unit`: Passed (`223` files, `2,458` tests).
- `cd typeferry-ts && TYPEFERRY_CONFORMANCE_TARGET=ts mise exec -- node "$(mise which npm)" run test:integration -- src/test/conformance/ir-protocol.integration.spec.ts`: Passed (`34` passed, `2` Redis scenarios skipped without Redis daemon).
- `cd typeferry-ts && mise exec -- node "$(mise which npm)" run build` & `mise exec -- node ../scripts/verify-release-package.mjs`: Passed (`925` allowed package files).
- `just bench-ts --name 2026-12-13-ts-optimized-v2`:
  - `ws-cache-miss-seq`: `20,782` -> `24,664 calls/s` (**+18.7%**, `p50` `-12.8%`, server `method-cache` self CPU `-19.8pp` to `6.9%`, total `method-cache` scan removed).
  - `method.invokeDirect`: `1.97` -> `1.79 µs/op` (**-9.3%**).
  - `http-void-burst`: `5,246 calls/s` (`p50 1.77ms`, `0` errors) using direct `client.void(..., { http: true })`.

### Wave C Verification (WebSocket Event/Channel Fan-Out Suite)

- `just test-benchmarks`: Passed (`tsc -p scripts/benchmarks/tsconfig.json --noEmit` + 9/9 unit tests including fan-out scenario matrix, EJSON payload round-trip, and comparison report generation).
- `cd typeferry-go && env -u GOROOT MISE_GO_SET_GOROOT=false go test -race -count=1 ./cmd/typeferry-bench-server`: Passed (1.620s, verifying `TestFanoutEventBroadcastSubscription` across both `small` and `medium` payloads).
- `cd typeferry-ts && mise exec -- node ../scripts/verify-release-package.mjs`: Passed (`925` allowed package files).
- `just bench-fanout-ts --name 2026-12-13-ws-fanout-ts`: Passed across all 6 scenarios (`50`/`200`/`500` subscribers × `small`/`medium`), `0` missed deliveries, `0` errors:
  - `ws-fanout-50-small`: **98,949 deliv/s** (`last p50 = 0.50ms`, `p99 = 0.70ms`)
  - `ws-fanout-200-small`: **170,406 deliv/s** (`last p50 = 1.20ms`, `p99 = 1.54ms`)
  - `ws-fanout-500-small`: **196,963 deliv/s** (`last p50 = 2.46ms`, `p99 = 3.23ms`)
  - `ws-fanout-500-medium`: **118,148 deliv/s** (**209.80 MB/s**, `last p50 = 4.22ms`, `p99 = 5.14ms`)
- `just bench-fanout-go --name 2026-12-13-ws-fanout-go`: Passed across all 6 scenarios, `0` missed deliveries, `0` errors:
  - `ws-fanout-50-small`: **86,820 deliv/s** (`last p50 = 0.56ms`, `p99 = 0.88ms`)
  - `ws-fanout-200-small`: **121,652 deliv/s** (`last p50 = 1.60ms`, `p99 = 2.34ms`)
  - `ws-fanout-500-small`: **133,983 deliv/s** (`last p50 = 3.80ms`, `p99 = 4.51ms`)
  - `ws-fanout-500-medium`: **85,662 deliv/s** (**152.11 MB/s**, `last p50 = 6.07ms`, `p99 = 6.41ms`)
- Generated side-by-side comparison report: [2026-12-13-ws-fanout-ts-vs-go.md](../docs/benchmarks/2026-12-13-ws-fanout-ts-vs-go.md).
