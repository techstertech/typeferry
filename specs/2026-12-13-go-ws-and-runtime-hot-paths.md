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
  commits: []
  pull-request:
---

# `typeferry-go` WebSocket & Runtime Hot-Path Optimizations

## Outcome

Eliminate Go WebSocket goroutine-scheduling churn, per-frame write-timeout context allocations, per-recipient fan-out copies, `O(N)` cache-miss map scans, and per-RPC `crypto/rand.Read` syscalls so `typeferry-go` closes the WebSocket burst, cache-miss, and channel fan-out throughput gaps identified against `typeferry-ts`.

## Problem and evidence

`go tool pprof` profiles from [2026-12-13-go-optimized.md](../docs/benchmarks/2026-12-13-go-optimized.md) and [2026-12-13-ws-fanout-go.md](../docs/benchmarks/2026-12-13-ws-fanout-go.md) pinpoint why Go lagged TypeScript on small WS RPCs, cache misses, and multi-subscriber fan-out despite leading in raw EJSON encoding (`33.7` vs `67.4 µs/op`) and JWT verification (`1.16` vs `3.68 µs/op`):

1. **Per-RPC goroutine spawn & channel hop** (`typeferry-go/websocket/handler.go`):
   - A dedicated reader goroutine pushed every incoming text frame into `frames := make(chan string, 1)`, and the connection loop spawned a new `go func() { work() }()` per `rpc` / `rpc:void`.
   - `ws-void-burst` spent **50.0%** cumulative CPU in `runtime.schedule` and **43.8%** in `runtime.goexit0` (`124,472` vs TS `197,145 calls/s`).
   - `ws-crud-concurrent` spent **31.3%** in `runtime.schedule`, **17.2%** in `runtime.usleep`, and **16.2%** in `runtime.lock2` (`56,519` vs TS `87,650 calls/s`).
2. **Per-frame `context.WithTimeout` & fan-out copies** (`typeferry-go/websocket/handler.go`, `typeferry-go/runtime/events.go`):
   - `connectionSocket.writeLoop()` allocated a fresh `context.WithTimeout` + `[]byte(message)` copy on every outbound frame, triggering `context.AfterFunc` inside `github.com/coder/websocket` and burning **86.1%** cumulative CPU (`948 ms` vs Node `70 ms`) on `ws-fanout-500-small` (`133,983` vs TS `196,963 deliv/s`).
   - `deliver()` also took `client.mu.RLock()` for `ID()` and `Socket()` on every recipient.
3. **Double `O(N)` cache eviction scan & per-call `crypto/rand.Read`** (`typeferry-go/runtime/server.go`):
   - `Call()` scanned all 1,000 map entries twice on every cache miss (`ws-cache-miss-seq`: `13,917` vs TS `24,664 calls/s`, **48.2%** CPU in `runtime.pthread_cond_signal` / scheduler wakes).
   - `newID()` ran a `crypto/rand.Read` syscall + 9 heap allocations on every call even when `CurrentExecution` was unused.

## Scope and non-goals

### In scope

- Pooled CSPRNG buffer + zero-alloc hex UUID formatting in `newID()`, intrusive doubly-linked `O(1)` LRU/TTL list for method caches, conditional `time.Now()` / listener slice skip, and lock-free `atomic.Pointer` `Client.Socket()` in `typeferry-go/runtime/server.go`.
- Shared `[]byte` frame broadcast (`SendTextBytes`) and skipped `ID()` lock when `exclude == ""` in `typeferry-go/runtime/events.go`.
- Direct reader-loop dispatch (no `frames` channel hop), lazy bounded per-connection worker pool preserving the `maxConcurrentRPCs = 64` cap, `outbound chan []byte`, and lock-free `writingSince` atomic timestamp + single shared `Handler` stall watchdog replacing per-frame `context.WithTimeout` in `typeferry-go/websocket/handler.go`.

### Non-goals

- No changes to [`PROTOCOL.md`](../PROTOCOL.md), wire frames, error codes, or public Go APIs.
- No replacement of `github.com/coder/websocket`.

## Contracts & security invariants

- Every per-connection admission/safety bound remains intact: `maxConcurrentRPCs = 64` semaphore (`Rate Limit Exceeded` rejection when saturated), slow-peer `socketWriteTimeout = 5s` forced close, `outboundQueueSize = 256` queue-full close, `Handler.Close()` join of reader + active workers + heartbeat, and panic recovery.
- `newID()` continues to source 128 bits exclusively from `crypto/rand` with valid RFC 4122 UUID v4 version/variant bits and no cross-goroutine aliasing.
- Method cache preserves per-key in-flight coalescing (`ready` channel), anonymous-only isolation, `1,000`-entry cap, and `MaxAge` expiration.

## Acceptance criteria

1. `gofmt`, `go vet ./...`, `go test -race -count=1 ./...`, `-count=5` stress runs on `./websocket` `./runtime`, and `TYPEFERRY_CONFORMANCE_TARGET=go` IR protocol conformance pass (`34/34`, 2 Redis skipped).
2. Re-running `just bench-go --name 2026-12-13-go-optimized-v2` and `just bench-fanout-go --name 2026-12-13-ws-fanout-go-v2` demonstrates measurable throughput and tail-latency improvements across `ws-cache-miss-seq`, `ws-void-burst`, `ws-crud-concurrent`, and `ws-fanout-*`.

## Execution checklist

- [x] Create specification artifact.
- [x] Write Go unit tests for `O(1)` cache eviction, `newID()` concurrency/format, WS worker pool burst/barrier, and stalled-write watchdog.
- [x] Implement runtime & WebSocket hot-path optimizations.
- [x] Verify Go vet, race tests, stress runs, and IR conformance; benchmark Go RPC + WS fan-out; update comparison docs and spec; commit.

## Verification results

- `cd typeferry-go && env -u GOROOT MISE_GO_SET_GOROOT=false go vet ./...` and `go test -race -count=1 ./...` plus `go test -race -count=5 ./websocket ./runtime`: Passed across all 8 tested Go packages with zero data races.
- `cd typeferry-ts && TYPEFERRY_CONFORMANCE_TARGET=go mise exec -- node "$(mise which npm)" run test:integration -- src/test/conformance/ir-protocol.integration.spec.ts`: Passed (`34` passed, `2` Redis scenarios skipped without Redis daemon).
- `just bench-go --name 2026-12-13-go-optimized-v2` vs `2026-12-13-go-optimized`:
  - `ws-cache-miss-seq`: `13,917` -> `23,441 calls/s` (**+68.4%**, `p50` `-42.0%`)
  - `ws-crud-auth-seq`: `15,745` -> `20,814 calls/s` (**+32.2%**, now **+22.4% faster** than TS `17,002 calls/s`)
  - `ws-crud-concurrent`: `56,519` -> `68,685 calls/s` (**+21.5%**)
  - `ws-void-burst`: `124,472` -> `138,309 calls/s` (**+11.1%**, `p99` `-24.2%`)
  - `http-echo-seq`: `464` -> `521 calls/s` (**+12.4%**); `method.invokeDirect`: `1.89` -> `1.65 µs/op` (**-12.7%**)
- `just bench-fanout-go --name 2026-12-13-ws-fanout-go-v2` vs `2026-12-13-ws-fanout-go`:
  - `ws-fanout-50-small`: `86,820` -> `92,253 deliv/s` (`server CPU` `128.6` -> `74.0 ms`, **-42.4%**)
  - `ws-fanout-500-medium`: `85,662` -> `92,620 deliv/s` (`152.1` -> `164.5 MB/s`, `last p50` `6.07` -> `5.51ms`)
