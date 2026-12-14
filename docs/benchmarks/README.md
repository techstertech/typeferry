# TypeFerry Method Call Benchmarks & CPU Profiling

This directory stores dated reference benchmark reports, compact JSON baseline snapshots, and comparison tooling for TypeFerry TypeScript (`typeferry-ts`) method call flows.

## Methodology

Each benchmark run executes against the built `typeferry-ts/dist/` runtime using isolated Node.js child processes (`127.0.0.1:0` loopback):

1. **Isolated Server Micro-Phases** (`server-worker.ts`): Times individual pipeline primitives without socket or HTTP I/O (`EJSON.stringify`/`EJSON.parse` on small/CRUD/large payloads, HS256 `verifyAccessToken`, Zod `safeParse`, `Method.runMiddleware`, and in-process `Server.invoke`).
2. **Unprofiled Throughput & Latency Pass** (`client-worker.ts` + `server-worker.ts`): Connects real `Client` instances, warms up, and measures wall-clock throughput (`calls/s`), per-call latency percentiles (`p50`, `p90`, `p95`, `p99`, `max`), and process CPU/memory deltas without V8 profiler overhead.
3. **Separate-Process V8 CPU Profiling Pass**: Replays each scenario while capturing 100 µs V8 CPU profiles simultaneously in both the server worker and client worker via `node:inspector/promises`. Active (non-idle) CPU samples are attributed to framework phases in [`profile-analyzer.ts`](../../scripts/benchmarks/profile-analyzer.ts), and raw `.cpuprofile` files are saved under Git-ignored `.benchmarks/profiles/`.

## Scenario Matrix

| Scenario ID | Transport | Auth & Validation | Concurrency | Purpose |
| --- | --- | --- | --- | --- |
| `ws-echo-seq` | WebSocket | None | 1 | Minimal RPC baseline over persistent WebSocket |
| `http-echo-seq` | HTTP POST `/__h` | None | 1 | Minimal RPC baseline over Hono HTTP |
| `ws-crud-auth-seq` | WebSocket | JWT handshake + Zod + 2 middlewares | 1 | Realistic stateful CRUD call over WS |
| `http-crud-auth-seq` | HTTP POST `/__h` | Per-request JWT + Zod + 2 middlewares | 1 | Realistic stateful CRUD call over HTTP |
| `ws-large-ejson-seq` | WebSocket | None | 1 | ~30 KB nested EJSON (`Date`, `Uint8Array`, `RegExp`) |
| `http-large-ejson-seq` | HTTP POST `/__h` | None | 1 | ~30 KB nested EJSON over HTTP |
| `ws-cache-hit-seq` | WebSocket | Anonymous `cache: true` | 1 | Server method memoization hit path |
| `ws-cache-miss-seq` | WebSocket | Anonymous `cache: true` | 1 | Server method memoization miss + LRU populate |
| `ws-void-burst` | WebSocket | None | 32/batch + barrier | Fire-and-forget `client.void()` throughput |
| `http-void-burst` | HTTP POST `/__h` | None | 8 workers | Concurrent HTTP `client.void(..., { http: true })` |
| `ws-crud-concurrent` | WebSocket | JWT handshake + Zod + 2 middlewares | 16 clients × 4 | Concurrent multi-client WS CRUD scaling |
| `http-crud-concurrent` | HTTP POST `/__h` | Per-request JWT + Zod + 2 middlewares | 16 workers | Concurrent multi-client HTTP CRUD scaling |

## Commands

Run all commands from the repository root (`~/Repositories/typeferry`):

```sh
# Verify benchmark scripts and analyzer unit tests
just test-benchmarks

# Fast local smoke check (~10-20s, writes to .benchmarks/latest/)
just bench-ts-quick

# Build typeferry-ts and produce a full dated report + JSON baseline under docs/benchmarks/
just bench-ts

# Build typeferry-go bench server and benchmark Go server with the TS client
just bench-go

# Fast Go server smoke check (writes to .benchmarks/latest/)
just bench-go-quick

# Run specific scenarios only
just bench-ts-quick --scenarios ws-echo-seq,ws-crud-auth-seq

# Compare two JSON snapshots
just bench-compare docs/benchmarks/2026-12-13-ts-method-call-baseline.json docs/benchmarks/2026-12-13-ts-optimized.json

# Run multi-client WebSocket channel fan-out benchmarks (50, 200, 500 subscribers)
just bench-fanout-ts
just bench-fanout-go
just bench-fanout-compare docs/benchmarks/2026-12-13-ws-fanout-ts.json docs/benchmarks/2026-12-13-ws-fanout-go.json docs/benchmarks/2026-12-13-ws-fanout-ts-vs-go.md
```

Raw `.cpuprofile` and `.pprof` artifacts written to `.benchmarks/profiles/` can be loaded directly into Chrome DevTools (**Performance -> Load profile...**), VS Code's JavaScript Profiler, or `go tool pprof -http=:0 <file.pprof>`.

## Dated Reference Baselines

- [2026-12-13 TypeScript Method Call Baseline](2026-12-13-ts-method-call-baseline.md) ([JSON](2026-12-13-ts-method-call-baseline.json))
- [2026-12-13 TypeScript Optimized v1 (Single-Pass EJSON + Node HTTP /__h Fast Path)](2026-12-13-ts-optimized.md) ([JSON](2026-12-13-ts-optimized.json))
- [2026-12-13 TypeScript Optimized v2 (O(1) Cache Eviction + Dispatch Hot Paths)](2026-12-13-ts-optimized-v2.md) ([JSON](2026-12-13-ts-optimized-v2.json))
- [2026-12-13 Go Server Baseline (typeferry-go)](2026-12-13-go-server-baseline.md) ([JSON](2026-12-13-go-server-baseline.json))
- [2026-12-13 Go Server Optimized v1 (Single-Pass EJSON + Shallow Value + O(1) Rate Limit)](2026-12-13-go-optimized.md) ([JSON](2026-12-13-go-optimized.json))
- [2026-12-13 Go Server Optimized v2 (Pooled WS Workers + Watchdog + O(1) Cache & UUID)](2026-12-13-go-optimized-v2.md) ([JSON](2026-12-13-go-optimized-v2.json))
- [2026-12-13 TypeScript Optimized v2 vs Go Optimized v2 Comparison](2026-12-13-ts-vs-go-comparison.md)
- [2026-12-13 WebSocket Channel Fan-Out: TypeScript vs Go v2](2026-12-13-ws-fanout-ts-vs-go.md) ([TS Report](2026-12-13-ws-fanout-ts.md), [TS JSON](2026-12-13-ws-fanout-ts.json), [Go v1 Report](2026-12-13-ws-fanout-go.md), [Go v2 Report](2026-12-13-ws-fanout-go-v2.md), [Go v2 JSON](2026-12-13-ws-fanout-go-v2.json))
