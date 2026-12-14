# TypeFerry TypeScript Method Call Benchmark & CPU Profile Report (2026-12-13)

Reference baseline measuring end-to-end TypeScript client + server (`typeferry-ts`) method call throughput, latency percentiles, isolated server micro-phase costs, and separate-process V8 CPU phase profiles.

## Run Metadata

| Field | Value |
| --- | --- |
| Date | `2026-12-13` (`2026-12-14T01:00:45.126Z`) |
| Mode | `full` |
| Git Commit | `0ffb7dd` (dirty) |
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

- Peak measured throughput: **ws-void-burst** at **124,472 calls/s** (p50 0.25 ms); lowest throughput: **http-large-ejson-seq** at **288 calls/s** (p50 3.40 ms).
- Sequential echo: WebSocket achieved **42.71x** HTTP throughput (19,798 vs 464 calls/s); server top CPU phases — WS: node-runtime-other (100.0%); HTTP: node-runtime-other (96.8%), gc (3.2%).
- Authenticated Zod CRUD: WebSocket achieved **33.17x** sequential HTTP throughput (15,745 vs 475 calls/s) because WS authenticates once at handshake while HTTP verifies JWT and builds a ClientNode on every POST.
- Concurrent CRUD scaling: WS (16x4=64 in-flight) reached **56,519 calls/s** (p99 3.66 ms); HTTP (16 workers) reached **8,875 calls/s** (p99 3.90 ms).
- Anonymous method cache: **1.55x** throughput on cache hits vs misses (21,551 vs 13,917 calls/s); server `method-cache` self CPU: 0.0% (hit) vs 0.0% (miss).
- Large ~20 KB EJSON payload: EJSON encode+decode accounted for **0.0%** of active server CPU and **83.5%** of active client CPU on WS (2,099 calls/s WS vs 288 calls/s HTTP).
- Note: Go server (typeferry-go) and TypeScript client (typeferry-ts) ran in separate processes; Go CPU profiles were collected via runtime/pprof and attributed via go tool pprof.
- Note: http-void-burst passes an AbortController signal so client.void() awaits HTTP POST completion instead of resolving before the fetch completes.

## Scenario Throughput & Latency Summary

| Scenario | Transport | Conc. | Calls | Throughput (calls/s) | p50 (ms) | p95 (ms) | p99 (ms) | max (ms) | Errors | Req / Res (B) | Server CPU (ms/1k) | Client CPU (ms/1k) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: |
| `ws-echo-seq` | WS | 1 | 5,000 | **19,798** | 0.05 | 0.07 | 0.11 | 0.27 | 0 | 111 / 104 | 37.06 | 34.37 |
| `http-echo-seq` | HTTP | 1 | 1,500 | **464** | 2.13 | 2.84 | 3.75 | 11.74 | 0 | 111 / 104 | 360.17 | 931.32 |
| `ws-crud-auth-seq` | WS | 1 | 5,000 | **15,745** | 0.06 | 0.10 | 0.17 | 1.76 | 0 | 197 / 222 | 54.89 | 38.49 |
| `http-crud-auth-seq` | HTTP | 1 | 1,500 | **475** | 2.09 | 2.73 | 3.43 | 10.94 | 0 | 197 / 222 | 393.52 | 751.72 |
| `ws-large-ejson-seq` | WS | 1 | 1,000 | **2,099** | 0.43 | 0.71 | 0.80 | 1.73 | 0 | 19954 / 19999 | 457.19 | 247.19 |
| `http-large-ejson-seq` | HTTP | 1 | 1,000 | **288** | 3.40 | 4.78 | 5.58 | 16.07 | 0 | 19954 / 19999 | 1446.33 | 1559.21 |
| `ws-cache-hit-seq` | WS | 1 | 5,000 | **21,551** | 0.04 | 0.07 | 0.09 | 0.84 | 0 | 128 / 118 | 37.60 | 24.65 |
| `ws-cache-miss-seq` | WS | 1 | 5,000 | **13,917** | 0.07 | 0.10 | 0.13 | 0.49 | 0 | 126 / 116 | 71.24 | 25.62 |
| `ws-void-burst` | WS | 32 | 12,800 | **124,472** | 0.25 | 0.38 | 0.57 | 0.82 | 0 | 115 / 0 | 16.18 | 6.67 |
| `http-void-burst` | HTTP | 8 | 1,500 | **5,129** | 1.80 | 2.03 | 2.64 | 4.31 | 0 | 117 / 0 | 83.42 | 125.96 |
| `ws-crud-concurrent` | WS | 64 | 12,800 | **56,519** | 0.89 | 2.60 | 3.66 | 6.34 | 0 | 197 / 222 | 136.93 | 16.05 |
| `http-crud-concurrent` | HTTP | 16 | 1,500 | **8,875** | 1.76 | 2.73 | 3.90 | 4.34 | 0 | 197 / 222 | 127.55 | 109.43 |

## Isolated Server Micro-Phase Costs

Single-process server microbenchmarks isolating individual pipeline phases without socket/HTTP I/O:

| Micro-Phase | Iterations | Mean (µs/op) | Throughput (ops/s) | Payload (B) |
| --- | ---: | ---: | ---: | ---: |
| EJSON.stringify (small echo) (`ejson.encode.small`) | 50,000 | 0.13 | 7,899,779 | 24 |
| EJSON.parse (small echo) (`ejson.decode.small`) | 50,000 | 0.28 | 3,574,578 | 24 |
| EJSON.stringify (CRUD payload) (`ejson.encode.crud`) | 25,000 | 0.22 | 4,537,823 | 99 |
| EJSON.parse (CRUD payload) (`ejson.decode.crud`) | 25,000 | 0.77 | 1,300,757 | 99 |
| EJSON.stringify (large nested EJSON) (`ejson.encode.large`) | 1,500 | 33.72 | 29,657 | 19906 |
| EJSON.parse (large nested EJSON) (`ejson.decode.large`) | 1,500 | 99.25 | 10,075 | 19906 |
| JWT VerifyAccessToken (HS256) (`auth.verifyAccessToken`) | 25,000 | 1.16 | 863,769 | 200 |
| Go CRUD validator (`schema.zodSafeParse`) | 25,000 | 0.21 | 4,736,381 | 99 |
| Go CRUD middlewares (2 steps) (`method.middlewareChain`) | 15,000 | 0.71 | 1,409,460 | 99 |
| Server.Call (CRUD auth+validate+middleware) (`method.invokeDirect`) | 15,000 | 1.89 | 529,394 | 99 |

## Server CPU Phase Breakdown (Active Self %)

Percentages are normalized against active (non-idle) V8 CPU samples so event-loop I/O wait does not obscure execution bottlenecks.

| Scenario | Active ms | Idle % | transport-ws | transport-http | ejson-decode | ejson-encode | auth-and-context | schema-validation | middleware-and-dispatch | method-cache | telemetry-and-events | handler-work | gc | node-runtime-other |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `ws-echo-seq` | 150.0 | 75.1% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 100.0% |
| `http-echo-seq` | 310.0 | 91.4% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 3.2% | 96.8% |
| `ws-crud-auth-seq` | 150.0 | 78.6% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 6.7% | 93.3% |
| `http-crud-auth-seq` | 280.0 | 92.0% | 0.0% | 0.0% | 7.1% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 3.6% | 89.3% |
| `ws-large-ejson-seq` | 140.0 | 84.5% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 21.4% | 78.6% |
| `http-large-ejson-seq` | 710.0 | 82.7% | 0.0% | 1.4% | 7.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 14.1% | 77.5% |
| `ws-cache-hit-seq` | 110.0 | 84.4% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 100.0% |
| `ws-cache-miss-seq` | 120.0 | 86.7% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 8.3% | 91.7% |
| `ws-void-burst` | 130.0 | 67.8% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 7.7% | 92.3% |
| `http-void-burst` | 60.0 | 88.1% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 100.0% |
| `ws-crud-concurrent` | 860.0 | 56.6% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 5.8% | 94.2% |
| `http-crud-concurrent` | 100.0 | 75.2% | 0.0% | 0.0% | 10.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 20.0% | 70.0% |

## Server CPU Phase Breakdown (Active Inclusive %)

Inclusive percentages show the share of active server CPU samples where each phase appears anywhere on the call stack (non-additive across nested callers):

| Scenario | transport-ws | transport-http | ejson-decode | ejson-encode | auth-and-context | schema-validation | middleware-and-dispatch | method-cache | telemetry-and-events | handler-work |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `ws-echo-seq` | 40.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% |
| `http-echo-seq` | 0.0% | 83.9% | 0.0% | 0.0% | 6.5% | 0.0% | 6.5% | 0.0% | 0.0% | 0.0% |
| `ws-crud-auth-seq` | 73.3% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% |
| `http-crud-auth-seq` | 0.0% | 82.1% | 7.1% | 0.0% | 14.3% | 0.0% | 17.9% | 0.0% | 0.0% | 14.3% |
| `ws-large-ejson-seq` | 21.4% | 7.1% | 7.1% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% |
| `http-large-ejson-seq` | 0.0% | 67.6% | 9.9% | 1.4% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% |
| `ws-cache-hit-seq` | 81.8% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% |
| `ws-cache-miss-seq` | 50.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% |
| `ws-void-burst` | 53.8% | 0.0% | 0.0% | 0.0% | 23.1% | 0.0% | 23.1% | 0.0% | 0.0% | 0.0% |
| `http-void-burst` | 0.0% | 100.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% |
| `ws-crud-concurrent` | 52.3% | 2.3% | 4.7% | 0.0% | 4.7% | 1.2% | 15.1% | 0.0% | 0.0% | 4.7% |
| `http-crud-concurrent` | 0.0% | 40.0% | 10.0% | 0.0% | 10.0% | 0.0% | 10.0% | 0.0% | 0.0% | 10.0% |

## Client CPU Phase Breakdown (Active Self %)

| Scenario | Active ms | Idle % | client-dispatch | ejson-encode | ejson-decode | transport-ws | transport-http | events-and-promises | gc | node-runtime-other |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `ws-echo-seq` | 123.6 | 73.3% | 6.6% | 6.6% | 4.1% | 8.4% | 6.3% | 0.2% | 0.8% | 67.0% |
| `http-echo-seq` | 653.9 | 80.8% | 0.5% | 1.9% | 3.6% | 0.4% | 44.8% | 0.2% | 4.8% | 43.7% |
| `ws-crud-auth-seq` | 97.2 | 82.3% | 2.4% | 8.5% | 8.0% | 6.0% | 8.6% | 0.2% | 0.4% | 65.9% |
| `http-crud-auth-seq` | 535.2 | 83.5% | 1.0% | 3.0% | 3.9% | 0.0% | 41.6% | 0.0% | 8.7% | 41.8% |
| `ws-large-ejson-seq` | 268.1 | 59.9% | 0.5% | 22.3% | 61.3% | 0.0% | 3.2% | 0.0% | 1.0% | 11.7% |
| `http-large-ejson-seq` | 1173.3 | 69.6% | 0.3% | 20.6% | 22.2% | 0.1% | 24.6% | 0.0% | 4.4% | 27.7% |
| `ws-cache-hit-seq` | 121.1 | 74.8% | 2.3% | 11.0% | 6.0% | 5.6% | 9.1% | 0.0% | 0.5% | 65.5% |
| `ws-cache-miss-seq` | 25.2 | 96.3% | 5.1% | 12.8% | 0.7% | 5.5% | 1.7% | 0.0% | 0.0% | 74.3% |
| `ws-void-burst` | 110.0 | 39.3% | 3.9% | 10.0% | 1.0% | 1.2% | 3.7% | 0.0% | 0.4% | 79.8% |
| `http-void-burst` | 40.6 | 87.0% | 0.5% | 1.5% | 0.0% | 0.9% | 32.4% | 0.0% | 24.6% | 39.9% |
| `ws-crud-concurrent` | 290.7 | 14.3% | 1.9% | 8.1% | 9.2% | 5.3% | 6.7% | 0.1% | 1.0% | 67.8% |
| `http-crud-concurrent` | 138.0 | 24.2% | 0.7% | 2.2% | 6.9% | 0.0% | 31.7% | 0.1% | 8.9% | 49.6% |

## Top CPU Hotspots by Scenario

### `ws-echo-seq` — WS Echo (Sequential)

- Server profile: 150.0 ms active (75.1% idle, 15 samples) -> `.benchmarks/profiles/2026-12-13-210045/ws-echo-seq.server.pprof`
- Client profile: 123.6 ms active (73.3% idle, 1,973 samples) -> `.benchmarks/profiles/2026-12-13-210045/ws-echo-seq.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `syscall.rawsyscalln` | `syscall.rawsyscalln` | `node-runtime-other` | 80.0% | 80.0% |
| server | `runtime.pcvalue` | `runtime.pcvalue` | `node-runtime-other` | 6.7% | 6.7% |
| server | `runtime.pthread_cond_timedwait_relative_np` | `runtime.pthread_cond_timedwait_relative_np` | `node-runtime-other` | 6.7% | 6.7% |
| server | `runtime.typePointers.next` | `runtime.typePointers.next` | `node-runtime-other` | 6.7% | 6.7% |
| client | `writev` | `writev` | `node-runtime-other` | 23.2% | 23.2% |
| client | `(program)` | `(program)` | `node-runtime-other` | 12.1% | 12.1% |
| client | `onStreamRead` | `node:internal/stream_base_commons:166` | `node-runtime-other` | 3.3% | 28.0% |
| client | `handleMessage` | `typeferry-ts/dist/client/client-socket.js:266` | `transport-ws` | 3.1% | 10.1% |
| client | `runMicrotasks` | `runMicrotasks` | `node-runtime-other` | 2.7% | 56.2% |

### `http-echo-seq` — HTTP Echo (Sequential)

- Server profile: 310.0 ms active (91.4% idle, 31 samples) -> `.benchmarks/profiles/2026-12-13-210045/http-echo-seq.server.pprof`
- Client profile: 653.9 ms active (80.8% idle, 6,033 samples) -> `.benchmarks/profiles/2026-12-13-210045/http-echo-seq.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `syscall.rawsyscalln` | `syscall.rawsyscalln` | `node-runtime-other` | 80.6% | 80.6% |
| server | `net.(*conn).Read` | `net.(*conn).Read` | `node-runtime-other` | 3.2% | 29.0% |
| server | `runtime.(*unwinder).initAt` | `runtime.(*unwinder).initAt` | `node-runtime-other` | 3.2% | 3.2% |
| server | `runtime.getMCache` | `runtime.getMCache` | `node-runtime-other` | 3.2% | 3.2% |
| server | `runtime.pidleput` | `runtime.pidleput` | `node-runtime-other` | 3.2% | 3.2% |
| client | `(garbage collector)` | `(garbage collector)` | `gc` | 4.8% | 4.8% |
| client | `(program)` | `(program)` | `node-runtime-other` | 3.6% | 3.6% |
| client | `search` | `node:internal/deps/undici/undici:1155` | `transport-http` | 2.9% | 2.9% |
| client | `runMicrotasks` | `runMicrotasks` | `node-runtime-other` | 2.9% | 54.9% |
| client | `append` | `node:internal/deps/undici/undici:11210` | `transport-http` | 2.7% | 2.7% |

### `ws-crud-auth-seq` — WS Auth + Zod + Middleware CRUD (Sequential)

- Server profile: 150.0 ms active (78.6% idle, 15 samples) -> `.benchmarks/profiles/2026-12-13-210045/ws-crud-auth-seq.server.pprof`
- Client profile: 97.2 ms active (82.3% idle, 2,074 samples) -> `.benchmarks/profiles/2026-12-13-210045/ws-crud-auth-seq.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `syscall.rawsyscalln` | `syscall.rawsyscalln` | `node-runtime-other` | 86.7% | 86.7% |
| server | `runtime.(*timers).wakeTime` | `runtime.(*timers).wakeTime` | `node-runtime-other` | 6.7% | 6.7% |
| server | `runtime.scanObjectSmall` | `runtime.scanObjectSmall` | `gc` | 6.7% | 6.7% |
| client | `writev` | `writev` | `node-runtime-other` | 23.2% | 23.2% |
| client | `(program)` | `(program)` | `node-runtime-other` | 13.7% | 13.7% |
| client | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 4.8% | 8.5% |
| client | `parse` | `typeferry-ts/dist/ejson/parse.js:5` | `ejson-decode` | 3.9% | 4.6% |
| client | `handleMessage` | `typeferry-ts/dist/client/client-socket.js:266` | `transport-ws` | 3.6% | 10.4% |

### `http-crud-auth-seq` — HTTP Auth + Zod + Middleware CRUD (Sequential)

- Server profile: 280.0 ms active (92.0% idle, 28 samples) -> `.benchmarks/profiles/2026-12-13-210045/http-crud-auth-seq.server.pprof`
- Client profile: 535.2 ms active (83.5% idle, 5,784 samples) -> `.benchmarks/profiles/2026-12-13-210045/http-crud-auth-seq.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `syscall.rawsyscalln` | `syscall.rawsyscalln` | `node-runtime-other` | 60.7% | 60.7% |
| server | `encoding/base64.(*Encoding).DecodeString` | `encoding/base64.(*Encoding).DecodeString` | `ejson-decode` | 3.6% | 3.6% |
| server | `encoding/json/internal/jsonwire.ConsumeSimpleString` | `encoding/json/internal/jsonwire.ConsumeSimpleString` | `ejson-decode` | 3.6% | 3.6% |
| server | `internal/runtime/maps.(*Iter).Next` | `internal/runtime/maps.(*Iter).Next` | `node-runtime-other` | 3.6% | 3.6% |
| server | `runtime.(*pageCache).alloc` | `runtime.(*pageCache).alloc` | `node-runtime-other` | 3.6% | 3.6% |
| client | `(garbage collector)` | `(garbage collector)` | `gc` | 8.7% | 8.7% |
| client | `onHeaders` | `node:internal/deps/undici/undici:13883` | `transport-http` | 4.7% | 9.1% |
| client | `(program)` | `(program)` | `node-runtime-other` | 2.6% | 2.6% |
| client | `set filename` | `set filename` | `node-runtime-other` | 2.3% | 2.3% |
| client | `createReadableStreamState` | `node:internal/webstreams/readablestream:1388` | `node-runtime-other` | 2.2% | 2.2% |

### `ws-large-ejson-seq` — WS Large Nested EJSON (Sequential)

- Server profile: 140.0 ms active (84.5% idle, 14 samples) -> `.benchmarks/profiles/2026-12-13-210045/ws-large-ejson-seq.server.pprof`
- Client profile: 268.1 ms active (59.9% idle, 1,611 samples) -> `.benchmarks/profiles/2026-12-13-210045/ws-large-ejson-seq.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `syscall.rawsyscalln` | `syscall.rawsyscalln` | `node-runtime-other` | 35.7% | 35.7% |
| server | `runtime.scanObject` | `runtime.scanObject` | `gc` | 14.3% | 35.7% |
| server | `runtime.typePointers.next` | `runtime.typePointers.next` | `node-runtime-other` | 14.3% | 14.3% |
| server | `runtime.(*lfstack).push` | `runtime.(*lfstack).push` | `node-runtime-other` | 7.1% | 7.1% |
| server | `runtime.deductAssistCredit` | `runtime.deductAssistCredit` | `node-runtime-other` | 7.1% | 7.1% |
| client | `parse` | `typeferry-ts/dist/ejson/parse.js:5` | `ejson-decode` | 49.1% | 62.0% |
| client | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 8.1% | 24.3% |
| client | `decodeBase64` | `typeferry-ts/dist/ejson/base64.js:61` | `ejson-decode` | 4.1% | 5.1% |
| client | `fromJSONValue` | `typeferry-ts/dist/ejson/built-in-converters.js:41` | `ejson-decode` | 2.5% | 2.5% |
| client | `createFastTextFrame` | `node:internal/deps/undici/undici:14641` | `transport-http` | 2.5% | 2.5% |

### `http-large-ejson-seq` — HTTP Large Nested EJSON (Sequential)

- Server profile: 710.0 ms active (82.7% idle, 71 samples) -> `.benchmarks/profiles/2026-12-13-210045/http-large-ejson-seq.server.pprof`
- Client profile: 1173.3 ms active (69.6% idle, 7,134 samples) -> `.benchmarks/profiles/2026-12-13-210045/http-large-ejson-seq.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `syscall.rawsyscalln` | `syscall.rawsyscalln` | `node-runtime-other` | 47.9% | 47.9% |
| server | `runtime.pthread_cond_timedwait_relative_np` | `runtime.pthread_cond_timedwait_relative_np` | `node-runtime-other` | 7.0% | 7.0% |
| server | `runtime.typePointers.next` | `runtime.typePointers.next` | `node-runtime-other` | 7.0% | 7.0% |
| server | `runtime.scanObject` | `runtime.scanObject` | `gc` | 5.6% | 14.1% |
| server | `runtime.scanObjectsSmall` | `runtime.scanObjectsSmall` | `gc` | 4.2% | 7.0% |
| client | `decode` | `typeferry-ts/dist/utils/presentation.js:24` | `ejson-decode` | 12.3% | 23.0% |
| client | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 9.9% | 21.7% |
| client | `(garbage collector)` | `(garbage collector)` | `gc` | 4.4% | 4.4% |
| client | `decodeBase64` | `typeferry-ts/dist/ejson/base64.js:61` | `ejson-decode` | 2.2% | 3.7% |
| client | `(program)` | `(program)` | `node-runtime-other` | 2.1% | 2.1% |

### `ws-cache-hit-seq` — WS Anonymous Cache Hit (Sequential)

- Server profile: 110.0 ms active (84.4% idle, 11 samples) -> `.benchmarks/profiles/2026-12-13-210045/ws-cache-hit-seq.server.pprof`
- Client profile: 121.1 ms active (74.8% idle, 1,966 samples) -> `.benchmarks/profiles/2026-12-13-210045/ws-cache-hit-seq.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `syscall.rawsyscalln` | `syscall.rawsyscalln` | `node-runtime-other` | 90.9% | 90.9% |
| server | `runtime.(*sweepLocked).sweep` | `runtime.(*sweepLocked).sweep` | `node-runtime-other` | 9.1% | 9.1% |
| client | `writev` | `writev` | `node-runtime-other` | 25.8% | 25.8% |
| client | `(program)` | `(program)` | `node-runtime-other` | 13.3% | 13.3% |
| client | `parse` | `typeferry-ts/dist/ejson/parse.js:5` | `ejson-decode` | 4.8% | 6.0% |
| client | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 4.3% | 11.0% |
| client | `encodeNode` | `typeferry-ts/dist/ejson/to-json-value.js:126` | `ejson-encode` | 3.7% | 6.4% |

### `ws-cache-miss-seq` — WS Anonymous Cache Miss (Sequential)

- Server profile: 120.0 ms active (86.7% idle, 12 samples) -> `.benchmarks/profiles/2026-12-13-210045/ws-cache-miss-seq.server.pprof`
- Client profile: 25.2 ms active (96.3% idle, 2,760 samples) -> `.benchmarks/profiles/2026-12-13-210045/ws-cache-miss-seq.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `syscall.rawsyscalln` | `syscall.rawsyscalln` | `node-runtime-other` | 91.7% | 91.7% |
| server | `runtime.scanObjectsSmall` | `runtime.scanObjectsSmall` | `gc` | 8.3% | 8.3% |
| client | `writev` | `writev` | `node-runtime-other` | 41.7% | 41.7% |
| client | `(program)` | `(program)` | `node-runtime-other` | 11.1% | 11.1% |
| client | `call` | `typeferry-ts/dist/client/client.js:445` | `client-dispatch` | 5.1% | 79.1% |
| client | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 5.0% | 12.8% |
| client | `(anonymous)` | `typeferry-ts/dist/client/client-socket.js:240` | `transport-ws` | 4.8% | 74.0% |

### `ws-void-burst` — WS Fire-and-Forget Void Burst

- Server profile: 130.0 ms active (67.8% idle, 13 samples) -> `.benchmarks/profiles/2026-12-13-210045/ws-void-burst.server.pprof`
- Client profile: 110.0 ms active (39.3% idle, 702 samples) -> `.benchmarks/profiles/2026-12-13-210045/ws-void-burst.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `syscall.rawsyscalln` | `syscall.rawsyscalln` | `node-runtime-other` | 84.6% | 84.6% |
| server | `runtime.greyobject` | `runtime.greyobject` | `node-runtime-other` | 7.7% | 7.7% |
| server | `runtime.scanObject` | `runtime.scanObject` | `gc` | 7.7% | 15.4% |
| client | `writev` | `writev` | `node-runtime-other` | 64.5% | 64.5% |
| client | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 4.2% | 10.0% |
| client | `void` | `typeferry-ts/dist/client/client.js:254` | `client-dispatch` | 3.6% | 86.8% |
| client | `encodePlainObject` | `typeferry-ts/dist/ejson/to-json-value.js:66` | `ejson-encode` | 3.1% | 4.8% |
| client | `createFastTextFrame` | `node:internal/deps/undici/undici:14641` | `transport-http` | 2.7% | 4.0% |

### `http-void-burst` — HTTP Fire-and-Forget Void Burst

- Server profile: 60.0 ms active (88.1% idle, 6 samples) -> `.benchmarks/profiles/2026-12-13-210045/http-void-burst.server.pprof`
- Client profile: 40.6 ms active (87.0% idle, 535 samples) -> `.benchmarks/profiles/2026-12-13-210045/http-void-burst.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `syscall.rawsyscalln` | `syscall.rawsyscalln` | `node-runtime-other` | 100.0% | 100.0% |
| client | `(garbage collector)` | `(garbage collector)` | `gc` | 24.6% | 24.6% |
| client | `(program)` | `(program)` | `node-runtime-other` | 6.8% | 6.8% |
| client | `writev` | `writev` | `node-runtime-other` | 6.0% | 6.0% |
| client | `_resume` | `node:internal/deps/undici/undici:9598` | `transport-http` | 3.9% | 8.2% |
| client | `createReadableStreamState` | `node:internal/webstreams/readablestream:1388` | `node-runtime-other` | 2.5% | 2.5% |

### `ws-crud-concurrent` — WS Auth + Zod + Middleware CRUD (16 Clients x 4 In-Flight)

- Server profile: 860.0 ms active (56.6% idle, 86 samples) -> `.benchmarks/profiles/2026-12-13-210045/ws-crud-concurrent.server.pprof`
- Client profile: 290.7 ms active (14.3% idle, 983 samples) -> `.benchmarks/profiles/2026-12-13-210045/ws-crud-concurrent.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `syscall.rawsyscalln` | `syscall.rawsyscalln` | `node-runtime-other` | 70.9% | 70.9% |
| server | `runtime.typePointers.next` | `runtime.typePointers.next` | `node-runtime-other` | 4.7% | 4.7% |
| server | `runtime.memclrNoHeapPointers` | `runtime.memclrNoHeapPointers` | `node-runtime-other` | 2.3% | 2.3% |
| server | `runtime.scanObjectsSmall` | `runtime.scanObjectsSmall` | `gc` | 2.3% | 3.5% |
| server | `internal/runtime/atomic.(*Uint32).CompareAndSwap` | `internal/runtime/atomic.(*Uint32).CompareAndSwap` | `node-runtime-other` | 1.2% | 1.2% |
| client | `writev` | `writev` | `node-runtime-other` | 50.1% | 50.1% |
| client | `parse` | `typeferry-ts/dist/ejson/parse.js:5` | `ejson-decode` | 7.4% | 9.1% |
| client | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 3.9% | 7.8% |
| client | `(anonymous)` | `typeferry-ts/dist/client/client-socket.js:240` | `transport-ws` | 2.8% | 70.6% |
| client | `createFastTextFrame` | `node:internal/deps/undici/undici:14641` | `transport-http` | 2.4% | 2.8% |

### `http-crud-concurrent` — HTTP Auth + Zod + Middleware CRUD (16 Concurrent Workers)

- Server profile: 100.0 ms active (75.2% idle, 10 samples) -> `.benchmarks/profiles/2026-12-13-210045/http-crud-concurrent.server.pprof`
- Client profile: 138.0 ms active (24.2% idle, 412 samples) -> `.benchmarks/profiles/2026-12-13-210045/http-crud-concurrent.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `syscall.rawsyscalln` | `syscall.rawsyscalln` | `node-runtime-other` | 40.0% | 40.0% |
| server | `encoding/base64.(*Encoding).Decode` | `encoding/base64.(*Encoding).Decode` | `ejson-decode` | 10.0% | 10.0% |
| server | `runtime.(*sweepLocked).sweep` | `runtime.(*sweepLocked).sweep` | `node-runtime-other` | 10.0% | 10.0% |
| server | `runtime.execute` | `runtime.execute` | `node-runtime-other` | 10.0% | 10.0% |
| server | `runtime.gcDrain` | `runtime.gcDrain` | `gc` | 10.0% | 40.0% |
| client | `writev` | `writev` | `node-runtime-other` | 21.1% | 21.1% |
| client | `(garbage collector)` | `(garbage collector)` | `gc` | 8.9% | 8.9% |
| client | `parse` | `typeferry-ts/dist/ejson/parse.js:5` | `ejson-decode` | 4.3% | 4.6% |
| client | `set TextDecoder` | `set TextDecoder` | `node-runtime-other` | 3.2% | 3.2% |
| client | `pullWithDefaultReader` | `node:internal/webstreams/readablestream:1878` | `node-runtime-other` | 3.0% | 4.3% |

## Reproducibility

```sh
# Quick local feedback loop (~10-20s, writes to .benchmarks/latest/)
just bench-ts-quick

# Full reference run (writes dated Markdown + JSON under docs/benchmarks/)
just bench-ts

# Compare a new JSON snapshot against this baseline
just bench-compare docs/benchmarks/2026-12-13-ts-method-call-baseline.json <candidate.json>
```
