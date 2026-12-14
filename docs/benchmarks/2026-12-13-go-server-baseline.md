# TypeFerry TypeScript Method Call Benchmark & CPU Profile Report (2026-12-13)

Reference baseline measuring end-to-end TypeScript client + server (`typeferry-ts`) method call throughput, latency percentiles, isolated server micro-phase costs, and separate-process V8 CPU phase profiles.

## Run Metadata

| Field | Value |
| --- | --- |
| Date | `2026-12-13` (`2026-12-14T00:43:48.350Z`) |
| Mode | `full` |
| Git Commit | `2166ef1` (dirty) |
| Host Machine | Mac Studio (Apple M3 Ultra) |
| CPU | Apple M3 Ultra (28 logical cores) |
| OS | `darwin 27.2.0` |
| Node.js | `v24.19.0` |
| TypeFerry Package | `typeferry@0.40.2` |
| Server Runtime | `go version go1.27.5 darwin/arm64 (typeferry-go)` |

## Method Call Phase Architecture

```text
Client Process (V8 Profile)                         Server Process (V8 Profile)
───────────────────────────                         ───────────────────────────
call/void                                           WS: ws.on(message) / ws-shared.handleRpc
  ├─► client-dispatch (Client.call/retry/admitted)  HTTP: NodeHonoTransport + Hono + rateLimit
  ├─► ejson-encode (Presentation.encode/EJSON)         │
  └─► transport-ws / transport-http                    ├─► ejson-decode (Presentation.decode)
         │                                             ├─► auth-and-context (WS handshake or HTTP JWT verify)
         └────────────────── loopback ────────────────►├─► schema-validation (Zod safeParse)
                                                       ├─► middleware-and-dispatch (ALS + interceptors)
  ┌───────────────────────── loopback ─────────────────├─► method-cache (customMemoize EJSON key)
  ▼                                                    ├─► handler-work (Method fn)
transport-ws / transport-http                          ├─► telemetry-and-events (METHOD_EXECUTION emit)
  ├─► ejson-decode (Presentation.decode)               └─► ejson-encode (Presentation.encode)
  └─► events-and-promises (INBOUND_MESSAGE/resolve)
```

## Key Findings

- Peak measured throughput: **ws-void-burst** at **90,215 calls/s** (p50 0.32 ms); lowest throughput: **http-large-ejson-seq** at **237 calls/s** (p50 4.29 ms).
- Sequential echo: WebSocket achieved **35.14x** HTTP throughput (16,656 vs 474 calls/s); server top CPU phases — WS: node-runtime-other (94.1%), gc (5.9%); HTTP: node-runtime-other (95.7%), transport-http (4.3%).
- Authenticated Zod CRUD: WebSocket achieved **33.85x** sequential HTTP throughput (14,582 vs 431 calls/s) because WS authenticates once at handshake while HTTP verifies JWT and builds a ClientNode on every POST.
- Concurrent CRUD scaling: WS (16x4=64 in-flight) reached **30,591 calls/s** (p99 6.38 ms); HTTP (16 workers) reached **9,199 calls/s** (p99 4.36 ms).
- Anonymous method cache: **1.38x** throughput on cache hits vs misses (16,566 vs 11,977 calls/s); server `method-cache` self CPU: 0.0% (hit) vs 0.0% (miss).
- Large ~20 KB EJSON payload: EJSON encode+decode accounted for **14.3%** of active server CPU and **80.6%** of active client CPU on WS (900 calls/s WS vs 237 calls/s HTTP).
- Note: Go server (typeferry-go) and TypeScript client (typeferry-ts) ran in separate processes; Go CPU profiles were collected via runtime/pprof and attributed via go tool pprof.
- Note: http-void-burst passes an AbortController signal so client.void() awaits HTTP POST completion instead of resolving before the fetch completes.

## Scenario Throughput & Latency Summary

| Scenario | Transport | Conc. | Calls | Throughput (calls/s) | p50 (ms) | p95 (ms) | p99 (ms) | max (ms) | Errors | Req / Res (B) | Server CPU (ms/1k) | Client CPU (ms/1k) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: |
| `ws-echo-seq` | WS | 1 | 5,000 | **16,656** | 0.06 | 0.08 | 0.14 | 0.51 | 0 | 111 / 104 | 48.55 | 35.60 |
| `http-echo-seq` | HTTP | 1 | 1,500 | **474** | 2.13 | 2.78 | 3.65 | 8.87 | 0 | 111 / 104 | 423.16 | 905.63 |
| `ws-crud-auth-seq` | WS | 1 | 5,000 | **14,582** | 0.06 | 0.10 | 0.23 | 1.52 | 0 | 197 / 222 | 70.33 | 36.05 |
| `http-crud-auth-seq` | HTTP | 1 | 1,500 | **431** | 2.31 | 3.01 | 3.59 | 19.84 | 0 | 197 / 222 | 587.99 | 861.46 |
| `ws-large-ejson-seq` | WS | 1 | 1,000 | **900** | 1.12 | 1.22 | 1.29 | 1.42 | 0 | 19954 / 19999 | 1871.79 | 250.25 |
| `http-large-ejson-seq` | HTTP | 1 | 1,000 | **237** | 4.29 | 5.32 | 6.03 | 9.59 | 0 | 19954 / 19999 | 3223.33 | 1110.29 |
| `ws-cache-hit-seq` | WS | 1 | 5,000 | **16,566** | 0.06 | 0.09 | 0.17 | 0.83 | 0 | 128 / 118 | 57.08 | 26.11 |
| `ws-cache-miss-seq` | WS | 1 | 5,000 | **11,977** | 0.08 | 0.12 | 0.21 | 0.45 | 0 | 126 / 116 | 90.94 | 26.03 |
| `ws-void-burst` | WS | 32 | 12,800 | **90,215** | 0.32 | 0.64 | 0.82 | 0.98 | 0 | 115 / 0 | 22.93 | 7.35 |
| `http-void-burst` | HTTP | 8 | 1,500 | **4,373** | 1.91 | 2.39 | 2.82 | 5.03 | 0 | 117 / 0 | 162.17 | 137.63 |
| `ws-crud-concurrent` | WS | 64 | 12,800 | **30,591** | 1.79 | 4.74 | 6.38 | 11.22 | 0 | 197 / 222 | 265.48 | 20.04 |
| `http-crud-concurrent` | HTTP | 16 | 1,500 | **9,199** | 1.54 | 3.29 | 4.36 | 5.09 | 0 | 197 / 222 | 242.23 | 126.30 |

## Isolated Server Micro-Phase Costs

Single-process server microbenchmarks isolating individual pipeline phases without socket/HTTP I/O:

| Micro-Phase | Iterations | Mean (µs/op) | Throughput (ops/s) | Payload (B) |
| --- | ---: | ---: | ---: | ---: |
| EJSON.stringify (small echo) (`ejson.encode.small`) | 50,000 | 0.94 | 1,064,895 | 24 |
| EJSON.parse (small echo) (`ejson.decode.small`) | 50,000 | 0.73 | 1,366,523 | 24 |
| EJSON.stringify (CRUD payload) (`ejson.encode.crud`) | 25,000 | 1.86 | 536,642 | 99 |
| EJSON.parse (CRUD payload) (`ejson.decode.crud`) | 25,000 | 1.88 | 531,707 | 99 |
| EJSON.stringify (large nested EJSON) (`ejson.encode.large`) | 1,500 | 268.99 | 3,718 | 19906 |
| EJSON.parse (large nested EJSON) (`ejson.decode.large`) | 1,500 | 214.09 | 4,671 | 19906 |
| JWT VerifyAccessToken (HS256) (`auth.verifyAccessToken`) | 25,000 | 1.16 | 864,461 | 200 |
| Go CRUD validator (`schema.zodSafeParse`) | 25,000 | 0.37 | 2,707,117 | 99 |
| Go CRUD middlewares (2 steps) (`method.middlewareChain`) | 15,000 | 1.41 | 708,100 | 99 |
| Server.Call (CRUD auth+validate+middleware) (`method.invokeDirect`) | 15,000 | 3.24 | 308,539 | 99 |

## Server CPU Phase Breakdown (Active Self %)

Percentages are normalized against active (non-idle) V8 CPU samples so event-loop I/O wait does not obscure execution bottlenecks.

| Scenario | Active ms | Idle % | transport-ws | transport-http | ejson-decode | ejson-encode | auth-and-context | schema-validation | middleware-and-dispatch | method-cache | telemetry-and-events | handler-work | gc | node-runtime-other |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `ws-echo-seq` | 170.0 | 75.9% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 5.9% | 94.1% |
| `http-echo-seq` | 230.0 | 93.3% | 0.0% | 4.3% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 95.7% |
| `ws-crud-auth-seq` | 220.0 | 75.7% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 4.5% | 95.5% |
| `http-crud-auth-seq` | 320.0 | 90.9% | 0.0% | 9.4% | 3.1% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 87.5% |
| `ws-large-ejson-seq` | 140.0 | 93.0% | 0.0% | 0.0% | 14.3% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 7.1% | 78.6% |
| `http-large-ejson-seq` | 1200.0 | 75.6% | 0.0% | 0.0% | 1.7% | 2.5% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 5.0% | 90.8% |
| `ws-cache-hit-seq` | 220.0 | 72.6% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 4.5% | 95.5% |
| `ws-cache-miss-seq` | 110.0 | 89.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 100.0% |
| `ws-void-burst` | 160.0 | 66.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 100.0% |
| `http-void-burst` | 130.0 | 74.1% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 100.0% |
| `ws-crud-concurrent` | 1360.0 | 65.9% | 0.0% | 0.0% | 2.2% | 0.0% | 0.0% | 0.7% | 0.0% | 0.0% | 0.0% | 0.0% | 2.9% | 94.1% |
| `http-crud-concurrent` | 140.0 | 65.4% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 7.1% | 92.9% |

## Server CPU Phase Breakdown (Active Inclusive %)

Inclusive percentages show the share of active server CPU samples where each phase appears anywhere on the call stack (non-additive across nested callers):

| Scenario | transport-ws | transport-http | ejson-decode | ejson-encode | auth-and-context | schema-validation | middleware-and-dispatch | method-cache | telemetry-and-events | handler-work |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `ws-echo-seq` | 76.5% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% |
| `http-echo-seq` | 0.0% | 87.0% | 4.3% | 4.3% | 4.3% | 0.0% | 4.3% | 0.0% | 0.0% | 4.3% |
| `ws-crud-auth-seq` | 59.1% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% |
| `http-crud-auth-seq` | 0.0% | 87.5% | 6.3% | 6.3% | 3.1% | 0.0% | 3.1% | 0.0% | 0.0% | 3.1% |
| `ws-large-ejson-seq` | 57.1% | 35.7% | 42.9% | 42.9% | 0.0% | 0.0% | 14.3% | 0.0% | 0.0% | 14.3% |
| `http-large-ejson-seq` | 0.0% | 95.0% | 18.3% | 18.3% | 0.0% | 0.0% | 1.7% | 0.0% | 0.0% | 1.7% |
| `ws-cache-hit-seq` | 68.2% | 4.5% | 4.5% | 0.0% | 4.5% | 0.0% | 4.5% | 0.0% | 0.0% | 0.0% |
| `ws-cache-miss-seq` | 27.3% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 9.1% | 0.0% | 0.0% | 0.0% |
| `ws-void-burst` | 62.5% | 0.0% | 0.0% | 0.0% | 18.8% | 0.0% | 25.0% | 0.0% | 0.0% | 0.0% |
| `http-void-burst` | 0.0% | 100.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% |
| `ws-crud-concurrent` | 61.8% | 8.8% | 16.2% | 8.1% | 2.2% | 10.3% | 25.0% | 0.0% | 0.0% | 5.9% |
| `http-crud-concurrent` | 0.0% | 78.6% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% |

## Client CPU Phase Breakdown (Active Self %)

| Scenario | Active ms | Idle % | client-dispatch | ejson-encode | ejson-decode | transport-ws | transport-http | events-and-promises | gc | node-runtime-other |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `ws-echo-seq` | 78.2 | 85.0% | 2.3% | 4.5% | 2.6% | 6.9% | 5.3% | 0.0% | 1.3% | 77.1% |
| `http-echo-seq` | 404.4 | 87.5% | 0.5% | 2.4% | 3.0% | 0.0% | 40.8% | 0.0% | 8.7% | 44.7% |
| `ws-crud-auth-seq` | 63.8 | 90.4% | 2.3% | 7.4% | 2.0% | 2.5% | 7.7% | 0.0% | 0.8% | 77.2% |
| `http-crud-auth-seq` | 508.1 | 84.7% | 0.4% | 3.4% | 4.1% | 0.2% | 45.1% | 0.0% | 8.1% | 38.7% |
| `ws-large-ejson-seq` | 350.6 | 78.5% | 0.5% | 26.1% | 54.6% | 0.0% | 4.8% | 0.0% | 0.9% | 13.1% |
| `http-large-ejson-seq` | 847.2 | 82.1% | 0.5% | 17.0% | 25.4% | 0.0% | 23.9% | 0.0% | 3.5% | 29.5% |
| `ws-cache-hit-seq` | 66.3 | 88.4% | 3.6% | 5.9% | 7.5% | 5.5% | 5.4% | 0.0% | 0.4% | 71.7% |
| `ws-cache-miss-seq` | 65.5 | 92.1% | 0.0% | 9.2% | 0.7% | 9.8% | 3.2% | 0.0% | 0.0% | 77.1% |
| `ws-void-burst` | 130.6 | 48.3% | 1.3% | 11.4% | 0.3% | 0.7% | 4.2% | 0.2% | 2.0% | 79.9% |
| `http-void-burst` | 90.2 | 73.3% | 0.6% | 3.0% | 2.1% | 0.1% | 39.3% | 1.7% | 11.6% | 41.6% |
| `ws-crud-concurrent` | 354.8 | 38.3% | 2.7% | 9.0% | 9.4% | 3.9% | 5.9% | 0.6% | 0.6% | 67.8% |
| `http-crud-concurrent` | 143.4 | 25.2% | 1.0% | 2.0% | 3.6% | 0.0% | 36.4% | 0.0% | 5.9% | 51.0% |

## Top CPU Hotspots by Scenario

### `ws-echo-seq` — WS Echo (Sequential)

- Server profile: 170.0 ms active (75.9% idle, 17 samples) -> `.benchmarks/profiles/2026-12-13-204348/ws-echo-seq.server.pprof`
- Client profile: 78.2 ms active (85.0% idle, 2,062 samples) -> `.benchmarks/profiles/2026-12-13-204348/ws-echo-seq.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `syscall.rawsyscalln` | `syscall.rawsyscalln` | `node-runtime-other` | 88.2% | 88.2% |
| server | `runtime.scanObject` | `runtime.scanObject` | `gc` | 5.9% | 5.9% |
| server | `runtime.selectgo` | `runtime.selectgo` | `node-runtime-other` | 5.9% | 5.9% |
| client | `writev` | `writev` | `node-runtime-other` | 30.0% | 30.0% |
| client | `(program)` | `(program)` | `node-runtime-other` | 18.3% | 18.3% |
| client | `processTicksAndRejections` | `node:internal/process/task_queues:72` | `node-runtime-other` | 2.8% | 63.3% |
| client | `fromStringFast` | `node:buffer:496` | `node-runtime-other` | 2.1% | 3.2% |
| client | `encodePlainObject` | `typeferry-ts/dist/ejson/to-json-value.js:66` | `ejson-encode` | 2.1% | 2.8% |

### `http-echo-seq` — HTTP Echo (Sequential)

- Server profile: 230.0 ms active (93.3% idle, 23 samples) -> `.benchmarks/profiles/2026-12-13-204348/http-echo-seq.server.pprof`
- Client profile: 404.4 ms active (87.5% idle, 5,686 samples) -> `.benchmarks/profiles/2026-12-13-204348/http-echo-seq.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `syscall.rawsyscalln` | `syscall.rawsyscalln` | `node-runtime-other` | 73.9% | 73.9% |
| server | `github.com/leonardoventurini/typeferry/typeferry-go/httptransport.(*limiter).consume` | `github.com/leonardoventurini/typeferry/typeferry-go/httptransport.(*limiter).consume` | `transport-http` | 4.3% | 4.3% |
| server | `runtime.adjustframe` | `runtime.adjustframe` | `node-runtime-other` | 4.3% | 4.3% |
| server | `runtime.mapassign_faststr` | `runtime.mapassign_faststr` | `node-runtime-other` | 4.3% | 4.3% |
| server | `runtime.readUintptr` | `runtime.readUintptr` | `node-runtime-other` | 4.3% | 4.3% |
| client | `(garbage collector)` | `(garbage collector)` | `gc` | 8.7% | 8.7% |
| client | `(program)` | `(program)` | `node-runtime-other` | 3.6% | 3.6% |
| client | `makeResponse` | `node:internal/deps/undici/undici:11784` | `transport-http` | 2.9% | 2.9% |
| client | `runMicrotasks` | `runMicrotasks` | `node-runtime-other` | 2.8% | 55.5% |
| client | `onHeaders` | `node:internal/deps/undici/undici:13883` | `transport-http` | 2.1% | 9.2% |

### `ws-crud-auth-seq` — WS Auth + Zod + Middleware CRUD (Sequential)

- Server profile: 220.0 ms active (75.7% idle, 22 samples) -> `.benchmarks/profiles/2026-12-13-204348/ws-crud-auth-seq.server.pprof`
- Client profile: 63.8 ms active (90.4% idle, 2,238 samples) -> `.benchmarks/profiles/2026-12-13-204348/ws-crud-auth-seq.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `syscall.rawsyscalln` | `syscall.rawsyscalln` | `node-runtime-other` | 86.4% | 86.4% |
| server | `runtime.(*spanInlineMarkBits).tryAcquire` | `runtime.(*spanInlineMarkBits).tryAcquire` | `node-runtime-other` | 4.5% | 4.5% |
| server | `runtime.pthread_cond_timedwait_relative_np` | `runtime.pthread_cond_timedwait_relative_np` | `node-runtime-other` | 4.5% | 4.5% |
| server | `runtime.scanObject` | `runtime.scanObject` | `gc` | 4.5% | 9.1% |
| client | `writev` | `writev` | `node-runtime-other` | 33.9% | 33.9% |
| client | `(program)` | `(program)` | `node-runtime-other` | 9.9% | 9.9% |
| client | `insert` | `node:internal/timers:387` | `node-runtime-other` | 6.7% | 6.7% |
| client | `onStreamRead` | `node:internal/stream_base_commons:166` | `node-runtime-other` | 6.0% | 17.4% |
| client | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 3.9% | 7.4% |

### `http-crud-auth-seq` — HTTP Auth + Zod + Middleware CRUD (Sequential)

- Server profile: 320.0 ms active (90.9% idle, 32 samples) -> `.benchmarks/profiles/2026-12-13-204348/http-crud-auth-seq.server.pprof`
- Client profile: 508.1 ms active (84.7% idle, 5,876 samples) -> `.benchmarks/profiles/2026-12-13-204348/http-crud-auth-seq.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `syscall.rawsyscalln` | `syscall.rawsyscalln` | `node-runtime-other` | 65.6% | 65.6% |
| server | `github.com/leonardoventurini/typeferry/typeferry-go/httptransport.(*limiter).consume` | `github.com/leonardoventurini/typeferry/typeferry-go/httptransport.(*limiter).consume` | `transport-http` | 6.3% | 6.3% |
| server | `github.com/leonardoventurini/typeferry/typeferry-go/ejson.Value.Lookup` | `github.com/leonardoventurini/typeferry/typeferry-go/ejson.Value.Lookup` | `ejson-decode` | 3.1% | 3.1% |
| server | `internal/bytealg.MakeNoZero` | `internal/bytealg.MakeNoZero` | `node-runtime-other` | 3.1% | 3.1% |
| server | `internal/runtime/maps.(*Iter).Init` | `internal/runtime/maps.(*Iter).Init` | `node-runtime-other` | 3.1% | 3.1% |
| client | `(garbage collector)` | `(garbage collector)` | `gc` | 8.1% | 8.1% |
| client | `onHeaders` | `node:internal/deps/undici/undici:13883` | `transport-http` | 4.7% | 10.5% |
| client | `(program)` | `(program)` | `node-runtime-other` | 3.5% | 3.5% |
| client | `decode` | `typeferry-ts/dist/utils/presentation.js:24` | `ejson-decode` | 2.7% | 3.0% |
| client | `append` | `node:internal/deps/undici/undici:11210` | `transport-http` | 2.7% | 2.7% |

### `ws-large-ejson-seq` — WS Large Nested EJSON (Sequential)

- Server profile: 140.0 ms active (93.0% idle, 14 samples) -> `.benchmarks/profiles/2026-12-13-204348/ws-large-ejson-seq.server.pprof`
- Client profile: 350.6 ms active (78.5% idle, 3,545 samples) -> `.benchmarks/profiles/2026-12-13-204348/ws-large-ejson-seq.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `runtime.pthread_cond_timedwait_relative_np` | `runtime.pthread_cond_timedwait_relative_np` | `node-runtime-other` | 28.6% | 28.6% |
| server | `syscall.rawsyscalln` | `syscall.rawsyscalln` | `node-runtime-other` | 28.6% | 28.6% |
| server | `runtime.typePointers.next` | `runtime.typePointers.next` | `node-runtime-other` | 14.3% | 14.3% |
| server | `github.com/leonardoventurini/typeferry/typeferry-go/ejson.Object` | `github.com/leonardoventurini/typeferry/typeferry-go/ejson.Object` | `ejson-decode` | 7.1% | 14.3% |
| server | `github.com/leonardoventurini/typeferry/typeferry-go/ejson.cloneValue` | `github.com/leonardoventurini/typeferry/typeferry-go/ejson.cloneValue` | `ejson-decode` | 7.1% | 14.3% |
| client | `parse` | `typeferry-ts/dist/ejson/parse.js:5` | `ejson-decode` | 38.3% | 55.6% |
| client | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 8.5% | 29.0% |
| client | `decodeBase64` | `typeferry-ts/dist/ejson/base64.js:61` | `ejson-decode` | 5.5% | 6.6% |
| client | `writev` | `writev` | `node-runtime-other` | 4.8% | 4.8% |
| client | `fromJSONValue` | `typeferry-ts/dist/ejson/built-in-converters.js:41` | `ejson-decode` | 4.0% | 4.0% |

### `http-large-ejson-seq` — HTTP Large Nested EJSON (Sequential)

- Server profile: 1200.0 ms active (75.6% idle, 120 samples) -> `.benchmarks/profiles/2026-12-13-204348/http-large-ejson-seq.server.pprof`
- Client profile: 847.2 ms active (82.1% idle, 8,444 samples) -> `.benchmarks/profiles/2026-12-13-204348/http-large-ejson-seq.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `syscall.rawsyscalln` | `syscall.rawsyscalln` | `node-runtime-other` | 67.5% | 67.5% |
| server | `runtime.pthread_cond_timedwait_relative_np` | `runtime.pthread_cond_timedwait_relative_np` | `node-runtime-other` | 4.2% | 4.2% |
| server | `encoding/json/jsontext.(*encoderState).reset` | `encoding/json/jsontext.(*encoderState).reset` | `ejson-encode` | 2.5% | 3.3% |
| server | `runtime.getGCMask` | `runtime.getGCMask` | `node-runtime-other` | 2.5% | 2.5% |
| server | `runtime.scanObject` | `runtime.scanObject` | `gc` | 2.5% | 9.2% |
| client | `decode` | `typeferry-ts/dist/utils/presentation.js:24` | `ejson-decode` | 15.5% | 26.5% |
| client | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 6.6% | 18.4% |
| client | `(garbage collector)` | `(garbage collector)` | `gc` | 3.5% | 3.5% |
| client | `(program)` | `(program)` | `node-runtime-other` | 3.2% | 3.2% |
| client | `decodeBase64` | `typeferry-ts/dist/ejson/base64.js:61` | `ejson-decode` | 2.4% | 4.2% |

### `ws-cache-hit-seq` — WS Anonymous Cache Hit (Sequential)

- Server profile: 220.0 ms active (72.6% idle, 22 samples) -> `.benchmarks/profiles/2026-12-13-204348/ws-cache-hit-seq.server.pprof`
- Client profile: 66.3 ms active (88.4% idle, 1,889 samples) -> `.benchmarks/profiles/2026-12-13-204348/ws-cache-hit-seq.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `syscall.rawsyscalln` | `syscall.rawsyscalln` | `node-runtime-other` | 77.3% | 77.3% |
| server | `internal/runtime/atomic.(*Uint32).Add` | `internal/runtime/atomic.(*Uint32).Add` | `node-runtime-other` | 4.5% | 4.5% |
| server | `runtime.mallocgcSmallScanNoHeader` | `runtime.mallocgcSmallScanNoHeader` | `gc` | 4.5% | 4.5% |
| server | `runtime.memmove` | `runtime.memmove` | `node-runtime-other` | 4.5% | 4.5% |
| server | `runtime.pthread_cond_timedwait_relative_np` | `runtime.pthread_cond_timedwait_relative_np` | `node-runtime-other` | 4.5% | 4.5% |
| client | `writev` | `writev` | `node-runtime-other` | 41.9% | 41.9% |
| client | `(program)` | `(program)` | `node-runtime-other` | 11.8% | 11.8% |
| client | `parse` | `typeferry-ts/dist/ejson/parse.js:5` | `ejson-decode` | 6.2% | 7.5% |
| client | `createFastTextFrame` | `node:internal/deps/undici/undici:14641` | `transport-http` | 3.4% | 4.8% |
| client | `handleRpcResponse` | `typeferry-ts/dist/client/client-socket.js:289` | `transport-ws` | 2.7% | 3.5% |

### `ws-cache-miss-seq` — WS Anonymous Cache Miss (Sequential)

- Server profile: 110.0 ms active (89.0% idle, 11 samples) -> `.benchmarks/profiles/2026-12-13-204348/ws-cache-miss-seq.server.pprof`
- Client profile: 65.5 ms active (92.1% idle, 2,542 samples) -> `.benchmarks/profiles/2026-12-13-204348/ws-cache-miss-seq.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `syscall.rawsyscalln` | `syscall.rawsyscalln` | `node-runtime-other` | 36.4% | 36.4% |
| server | `context.(*afterFuncCtx).cancel` | `context.(*afterFuncCtx).cancel` | `node-runtime-other` | 9.1% | 9.1% |
| server | `internal/runtime/atomic.(*Uint32).Add` | `internal/runtime/atomic.(*Uint32).Add` | `node-runtime-other` | 9.1% | 9.1% |
| server | `internal/runtime/atomic.(*Uint8).Load` | `internal/runtime/atomic.(*Uint8).Load` | `node-runtime-other` | 9.1% | 9.1% |
| server | `runtime.pthread_cond_timedwait_relative_np` | `runtime.pthread_cond_timedwait_relative_np` | `node-runtime-other` | 9.1% | 9.1% |
| client | `writev` | `writev` | `node-runtime-other` | 34.2% | 34.2% |
| client | `(program)` | `(program)` | `node-runtime-other` | 13.1% | 13.1% |
| client | `runMicrotasks` | `runMicrotasks` | `node-runtime-other` | 8.2% | 76.1% |
| client | `(anonymous)` | `typeferry-ts/dist/client/client-socket.js:240` | `transport-ws` | 7.0% | 66.5% |
| client | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 6.0% | 9.2% |

### `ws-void-burst` — WS Fire-and-Forget Void Burst

- Server profile: 160.0 ms active (66.0% idle, 16 samples) -> `.benchmarks/profiles/2026-12-13-204348/ws-void-burst.server.pprof`
- Client profile: 130.6 ms active (48.3% idle, 828 samples) -> `.benchmarks/profiles/2026-12-13-204348/ws-void-burst.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `syscall.rawsyscalln` | `syscall.rawsyscalln` | `node-runtime-other` | 81.3% | 81.3% |
| server | `runtime.memmove` | `runtime.memmove` | `node-runtime-other` | 6.3% | 6.3% |
| server | `runtime.selectgo` | `runtime.selectgo` | `node-runtime-other` | 6.3% | 6.3% |
| server | `runtime.stealWork` | `runtime.stealWork` | `node-runtime-other` | 6.3% | 25.0% |
| client | `writev` | `writev` | `node-runtime-other` | 67.3% | 67.3% |
| client | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 3.8% | 11.2% |
| client | `writevGeneric` | `node:internal/stream_base_commons:121` | `node-runtime-other` | 3.0% | 71.4% |
| client | `encodeNode` | `typeferry-ts/dist/ejson/to-json-value.js:126` | `ejson-encode` | 2.6% | 7.4% |
| client | `send` | `node:internal/deps/undici/undici:15532` | `transport-http` | 2.0% | 78.2% |

### `http-void-burst` — HTTP Fire-and-Forget Void Burst

- Server profile: 130.0 ms active (74.1% idle, 13 samples) -> `.benchmarks/profiles/2026-12-13-204348/http-void-burst.server.pprof`
- Client profile: 90.2 ms active (73.3% idle, 781 samples) -> `.benchmarks/profiles/2026-12-13-204348/http-void-burst.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `syscall.rawsyscalln` | `syscall.rawsyscalln` | `node-runtime-other` | 100.0% | 100.0% |
| client | `(garbage collector)` | `(garbage collector)` | `gc` | 11.6% | 11.6% |
| client | `writev` | `writev` | `node-runtime-other` | 5.2% | 5.2% |
| client | `(program)` | `(program)` | `node-runtime-other` | 3.8% | 3.8% |
| client | `_Request` | `node:internal/deps/undici/undici:12055` | `transport-http` | 3.6% | 9.9% |
| client | `createReadableStreamState` | `node:internal/webstreams/readablestream:1388` | `node-runtime-other` | 3.0% | 3.0% |

### `ws-crud-concurrent` — WS Auth + Zod + Middleware CRUD (16 Clients x 4 In-Flight)

- Server profile: 1360.0 ms active (65.9% idle, 136 samples) -> `.benchmarks/profiles/2026-12-13-204348/ws-crud-concurrent.server.pprof`
- Client profile: 354.8 ms active (38.3% idle, 1,607 samples) -> `.benchmarks/profiles/2026-12-13-204348/ws-crud-concurrent.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `syscall.rawsyscalln` | `syscall.rawsyscalln` | `node-runtime-other` | 83.8% | 83.8% |
| server | `runtime.pthread_cond_timedwait_relative_np` | `runtime.pthread_cond_timedwait_relative_np` | `node-runtime-other` | 2.2% | 2.2% |
| server | `runtime.typePointers.next` | `runtime.typePointers.next` | `node-runtime-other` | 2.2% | 2.2% |
| server | `runtime.gcDrain` | `runtime.gcDrain` | `gc` | 1.5% | 30.1% |
| server | `runtime.step` | `runtime.step` | `node-runtime-other` | 1.5% | 2.2% |
| client | `writev` | `writev` | `node-runtime-other` | 42.3% | 42.3% |
| client | `parse` | `typeferry-ts/dist/ejson/parse.js:5` | `ejson-decode` | 7.1% | 9.1% |
| client | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 5.6% | 8.8% |
| client | `(program)` | `(program)` | `node-runtime-other` | 4.8% | 4.8% |
| client | `runMicrotasks` | `runMicrotasks` | `node-runtime-other` | 2.5% | 73.2% |

### `http-crud-concurrent` — HTTP Auth + Zod + Middleware CRUD (16 Concurrent Workers)

- Server profile: 140.0 ms active (65.4% idle, 14 samples) -> `.benchmarks/profiles/2026-12-13-204348/http-crud-concurrent.server.pprof`
- Client profile: 143.4 ms active (25.2% idle, 489 samples) -> `.benchmarks/profiles/2026-12-13-204348/http-crud-concurrent.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `syscall.rawsyscalln` | `syscall.rawsyscalln` | `node-runtime-other` | 71.4% | 71.4% |
| server | `internal/runtime/atomic.(*Uint32).Add` | `internal/runtime/atomic.(*Uint32).Add` | `node-runtime-other` | 7.1% | 7.1% |
| server | `runtime.(*sweepLocked).sweep` | `runtime.(*sweepLocked).sweep` | `node-runtime-other` | 7.1% | 7.1% |
| server | `runtime.scanObjectsSmall` | `runtime.scanObjectsSmall` | `gc` | 7.1% | 7.1% |
| server | `time.Time.Sub` | `time.Time.Sub` | `node-runtime-other` | 7.1% | 7.1% |
| client | `writev` | `writev` | `node-runtime-other` | 11.9% | 11.9% |
| client | `(garbage collector)` | `(garbage collector)` | `gc` | 5.9% | 5.9% |
| client | `__name` | `node:internal/deps/undici/undici:4` | `transport-http` | 4.2% | 6.1% |
| client | `(program)` | `(program)` | `node-runtime-other` | 3.9% | 3.9% |
| client | `createReadableStreamState` | `node:internal/webstreams/readablestream:1388` | `node-runtime-other` | 3.7% | 3.7% |

## Reproducibility

```sh
# Quick local feedback loop (~10-20s, writes to .benchmarks/latest/)
just bench-ts-quick

# Full reference run (writes dated Markdown + JSON under docs/benchmarks/)
just bench-ts

# Compare a new JSON snapshot against this baseline
just bench-compare docs/benchmarks/2026-12-13-ts-method-call-baseline.json <candidate.json>
```
