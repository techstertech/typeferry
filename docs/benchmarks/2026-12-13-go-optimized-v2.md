# TypeFerry TypeScript Method Call Benchmark & CPU Profile Report (2026-12-13)

Reference baseline measuring end-to-end TypeScript client + server (`typeferry-ts`) method call throughput, latency percentiles, isolated server micro-phase costs, and separate-process V8 CPU phase profiles.

## Run Metadata

| Field | Value |
| --- | --- |
| Date | `2026-12-13` (`2026-12-14T01:30:55.937Z`) |
| Mode | `full` |
| Git Commit | `a84a825` (dirty) |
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

- Peak measured throughput: **ws-void-burst** at **138,309 calls/s** (p50 0.22 ms); lowest throughput: **http-large-ejson-seq** at **286 calls/s** (p50 3.43 ms).
- Sequential echo: WebSocket achieved **35.58x** HTTP throughput (18,543 vs 521 calls/s); server top CPU phases — WS: node-runtime-other (100.0%); HTTP: node-runtime-other (90.9%), ejson-decode (4.5%), gc (4.5%).
- Authenticated Zod CRUD: WebSocket achieved **41.33x** sequential HTTP throughput (20,814 vs 504 calls/s) because WS authenticates once at handshake while HTTP verifies JWT and builds a ClientNode on every POST.
- Concurrent CRUD scaling: WS (16x4=64 in-flight) reached **68,685 calls/s** (p99 3.22 ms); HTTP (16 workers) reached **8,412 calls/s** (p99 4.32 ms).
- Anonymous method cache: **0.98x** throughput on cache hits vs misses (22,981 vs 23,441 calls/s); server `method-cache` self CPU: 0.0% (hit) vs 0.0% (miss).
- Large ~20 KB EJSON payload: EJSON encode+decode accounted for **0.0%** of active server CPU and **82.5%** of active client CPU on WS (2,185 calls/s WS vs 286 calls/s HTTP).
- Note: Go server (typeferry-go) and TypeScript client (typeferry-ts) ran in separate processes; Go CPU profiles were collected via runtime/pprof and attributed via go tool pprof.
- Note: http-void-burst calls client.void(..., { http: true }) directly and awaits HTTP POST completion.

## Scenario Throughput & Latency Summary

| Scenario | Transport | Conc. | Calls | Throughput (calls/s) | p50 (ms) | p95 (ms) | p99 (ms) | max (ms) | Errors | Req / Res (B) | Server CPU (ms/1k) | Client CPU (ms/1k) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: |
| `ws-echo-seq` | WS | 1 | 5,000 | **18,543** | 0.05 | 0.08 | 0.11 | 0.61 | 0 | 111 / 104 | 38.30 | 38.35 |
| `http-echo-seq` | HTTP | 1 | 1,500 | **521** | 1.92 | 2.44 | 2.92 | 7.58 | 0 | 111 / 104 | 219.16 | 713.68 |
| `ws-crud-auth-seq` | WS | 1 | 5,000 | **20,814** | 0.04 | 0.07 | 0.14 | 1.82 | 0 | 197 / 222 | 38.47 | 33.84 |
| `http-crud-auth-seq` | HTTP | 1 | 1,500 | **504** | 2.03 | 2.59 | 2.91 | 14.09 | 0 | 197 / 222 | 365.19 | 687.97 |
| `ws-large-ejson-seq` | WS | 1 | 1,000 | **2,185** | 0.41 | 0.68 | 0.78 | 0.98 | 0 | 19954 / 19999 | 394.73 | 250.11 |
| `http-large-ejson-seq` | HTTP | 1 | 1,000 | **286** | 3.43 | 4.79 | 5.91 | 11.40 | 0 | 19954 / 19999 | 1424.08 | 1679.88 |
| `ws-cache-hit-seq` | WS | 1 | 5,000 | **22,981** | 0.04 | 0.07 | 0.09 | 0.40 | 0 | 128 / 118 | 30.25 | 27.57 |
| `ws-cache-miss-seq` | WS | 1 | 5,000 | **23,441** | 0.04 | 0.07 | 0.09 | 0.35 | 0 | 126 / 116 | 34.42 | 25.08 |
| `ws-void-burst` | WS | 32 | 12,800 | **138,309** | 0.22 | 0.33 | 0.43 | 0.76 | 0 | 115 / 0 | 12.90 | 6.67 |
| `http-void-burst` | HTTP | 8 | 1,500 | **5,097** | 1.81 | 2.06 | 2.92 | 3.75 | 0 | 117 / 0 | 79.76 | 125.55 |
| `ws-crud-concurrent` | WS | 64 | 12,800 | **68,685** | 0.73 | 2.16 | 3.22 | 4.11 | 0 | 197 / 222 | 98.25 | 15.32 |
| `http-crud-concurrent` | HTTP | 16 | 1,500 | **8,412** | 1.88 | 2.88 | 4.32 | 4.69 | 0 | 197 / 222 | 124.22 | 120.26 |

## Isolated Server Micro-Phase Costs

Single-process server microbenchmarks isolating individual pipeline phases without socket/HTTP I/O:

| Micro-Phase | Iterations | Mean (µs/op) | Throughput (ops/s) | Payload (B) |
| --- | ---: | ---: | ---: | ---: |
| EJSON.stringify (small echo) (`ejson.encode.small`) | 50,000 | 0.27 | 3,647,461 | 24 |
| EJSON.parse (small echo) (`ejson.decode.small`) | 50,000 | 0.28 | 3,563,495 | 24 |
| EJSON.stringify (CRUD payload) (`ejson.encode.crud`) | 25,000 | 0.22 | 4,599,323 | 99 |
| EJSON.parse (CRUD payload) (`ejson.decode.crud`) | 25,000 | 0.80 | 1,255,075 | 99 |
| EJSON.stringify (large nested EJSON) (`ejson.encode.large`) | 1,500 | 34.88 | 28,669 | 19906 |
| EJSON.parse (large nested EJSON) (`ejson.decode.large`) | 1,500 | 98.21 | 10,182 | 19906 |
| JWT VerifyAccessToken (HS256) (`auth.verifyAccessToken`) | 25,000 | 1.12 | 890,105 | 200 |
| Go CRUD validator (`schema.zodSafeParse`) | 25,000 | 0.20 | 5,113,041 | 99 |
| Go CRUD middlewares (2 steps) (`method.middlewareChain`) | 15,000 | 0.73 | 1,374,450 | 99 |
| Server.Call (CRUD auth+validate+middleware) (`method.invokeDirect`) | 15,000 | 1.65 | 606,480 | 99 |

## Server CPU Phase Breakdown (Active Self %)

Percentages are normalized against active (non-idle) V8 CPU samples so event-loop I/O wait does not obscure execution bottlenecks.

| Scenario | Active ms | Idle % | transport-ws | transport-http | ejson-decode | ejson-encode | auth-and-context | schema-validation | middleware-and-dispatch | method-cache | telemetry-and-events | handler-work | gc | node-runtime-other |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `ws-echo-seq` | 90.0 | 85.1% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 100.0% |
| `http-echo-seq` | 220.0 | 93.4% | 0.0% | 0.0% | 4.5% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 4.5% | 90.9% |
| `ws-crud-auth-seq` | 140.0 | 80.1% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 14.3% | 85.7% |
| `http-crud-auth-seq` | 250.0 | 92.7% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 4.0% | 0.0% | 0.0% | 0.0% | 0.0% | 96.0% |
| `ws-large-ejson-seq` | 80.0 | 91.1% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 12.5% | 87.5% |
| `http-large-ejson-seq` | 530.0 | 85.3% | 0.0% | 0.0% | 3.8% | 5.7% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 7.5% | 83.0% |
| `ws-cache-hit-seq` | 110.0 | 81.7% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 100.0% |
| `ws-cache-miss-seq` | 70.0 | 88.4% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 100.0% |
| `ws-void-burst` | 90.0 | 70.3% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 100.0% |
| `http-void-burst` | 30.0 | 94.1% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 100.0% |
| `ws-crud-concurrent` | 610.0 | 54.1% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 3.3% | 96.7% |
| `http-crud-concurrent` | 120.0 | 70.3% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 100.0% |

## Server CPU Phase Breakdown (Active Inclusive %)

Inclusive percentages show the share of active server CPU samples where each phase appears anywhere on the call stack (non-additive across nested callers):

| Scenario | transport-ws | transport-http | ejson-decode | ejson-encode | auth-and-context | schema-validation | middleware-and-dispatch | method-cache | telemetry-and-events | handler-work |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `ws-echo-seq` | 55.6% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% |
| `http-echo-seq` | 0.0% | 86.4% | 4.5% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% |
| `ws-crud-auth-seq` | 50.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% |
| `http-crud-auth-seq` | 0.0% | 84.0% | 4.0% | 4.0% | 0.0% | 4.0% | 4.0% | 0.0% | 0.0% | 0.0% |
| `ws-large-ejson-seq` | 25.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% |
| `http-large-ejson-seq` | 0.0% | 73.6% | 11.3% | 5.7% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% |
| `ws-cache-hit-seq` | 54.5% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% |
| `ws-cache-miss-seq` | 57.1% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% |
| `ws-void-burst` | 100.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% |
| `http-void-burst` | 0.0% | 66.7% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% |
| `ws-crud-concurrent` | 57.4% | 0.0% | 1.6% | 0.0% | 0.0% | 0.0% | 6.6% | 0.0% | 0.0% | 3.3% |
| `http-crud-concurrent` | 0.0% | 75.0% | 0.0% | 0.0% | 8.3% | 0.0% | 8.3% | 0.0% | 0.0% | 8.3% |

## Client CPU Phase Breakdown (Active Self %)

| Scenario | Active ms | Idle % | client-dispatch | ejson-encode | ejson-decode | transport-ws | transport-http | events-and-promises | gc | node-runtime-other |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `ws-echo-seq` | 130.0 | 68.7% | 3.7% | 8.8% | 2.8% | 9.2% | 6.9% | 0.3% | 0.8% | 67.5% |
| `http-echo-seq` | 564.9 | 82.2% | 1.2% | 1.4% | 2.1% | 0.2% | 46.9% | 0.0% | 4.8% | 43.4% |
| `ws-crud-auth-seq` | 125.4 | 74.9% | 2.0% | 7.9% | 9.3% | 8.9% | 6.5% | 0.2% | 0.9% | 64.4% |
| `http-crud-auth-seq` | 520.6 | 83.9% | 0.4% | 2.7% | 3.2% | 0.0% | 45.5% | 0.0% | 9.5% | 38.8% |
| `ws-large-ejson-seq` | 281.3 | 56.6% | 0.2% | 25.7% | 56.7% | 0.4% | 4.9% | 0.0% | 0.3% | 11.7% |
| `http-large-ejson-seq` | 899.3 | 73.4% | 0.6% | 15.8% | 17.4% | 0.5% | 20.9% | 0.0% | 13.6% | 31.1% |
| `ws-cache-hit-seq` | 112.4 | 72.7% | 2.3% | 12.7% | 5.8% | 3.7% | 6.8% | 0.0% | 0.0% | 68.8% |
| `ws-cache-miss-seq` | 114.3 | 72.8% | 3.8% | 6.1% | 6.2% | 3.7% | 6.7% | 0.0% | 0.0% | 73.5% |
| `ws-void-burst` | 106.4 | 35.6% | 0.6% | 14.3% | 0.0% | 1.2% | 4.3% | 0.1% | 0.3% | 79.2% |
| `http-void-burst` | 57.5 | 82.3% | 0.5% | 1.5% | 2.3% | 0.0% | 34.4% | 0.0% | 16.1% | 45.1% |
| `ws-crud-concurrent` | 285.9 | 11.7% | 3.2% | 8.6% | 11.1% | 5.5% | 4.5% | 0.1% | 0.6% | 66.4% |
| `http-crud-concurrent` | 131.1 | 28.2% | 0.0% | 2.3% | 4.3% | 0.7% | 38.7% | 0.0% | 5.7% | 48.4% |

## Top CPU Hotspots by Scenario

### `ws-echo-seq` — WS Echo (Sequential)

- Server profile: 90.0 ms active (85.1% idle, 9 samples) -> `.benchmarks/profiles/2026-12-13-213055/ws-echo-seq.server.pprof`
- Client profile: 130.0 ms active (68.7% idle, 1,686 samples) -> `.benchmarks/profiles/2026-12-13-213055/ws-echo-seq.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `syscall.rawsyscalln` | `syscall.rawsyscalln` | `node-runtime-other` | 77.8% | 77.8% |
| server | `runtime.(*guintptr).cas` | `runtime.(*guintptr).cas` | `node-runtime-other` | 11.1% | 11.1% |
| server | `runtime.selectgo` | `runtime.selectgo` | `node-runtime-other` | 11.1% | 22.2% |
| client | `writev` | `writev` | `node-runtime-other` | 31.9% | 31.9% |
| client | `(program)` | `(program)` | `node-runtime-other` | 10.7% | 10.7% |
| client | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 4.1% | 8.8% |
| client | `handleMessage` | `typeferry-ts/dist/client/client-socket.js:266` | `transport-ws` | 2.7% | 6.5% |
| client | `runMicrotasks` | `runMicrotasks` | `node-runtime-other` | 2.7% | 69.4% |

### `http-echo-seq` — HTTP Echo (Sequential)

- Server profile: 220.0 ms active (93.4% idle, 22 samples) -> `.benchmarks/profiles/2026-12-13-213055/http-echo-seq.server.pprof`
- Client profile: 564.9 ms active (82.2% idle, 5,510 samples) -> `.benchmarks/profiles/2026-12-13-213055/http-echo-seq.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `syscall.rawsyscalln` | `syscall.rawsyscalln` | `node-runtime-other` | 68.2% | 68.2% |
| server | `runtime.pthread_cond_timedwait_relative_np` | `runtime.pthread_cond_timedwait_relative_np` | `node-runtime-other` | 9.1% | 9.1% |
| server | `github.com/leonardoventurini/typeferry/typeferry-go/ejson.(*jsonParser).parseString` | `github.com/leonardoventurini/typeferry/typeferry-go/ejson.(*jsonParser).parseString` | `ejson-decode` | 4.5% | 4.5% |
| server | `runtime.gdestroy` | `runtime.gdestroy` | `node-runtime-other` | 4.5% | 4.5% |
| server | `runtime.getMCache` | `runtime.getMCache` | `node-runtime-other` | 4.5% | 4.5% |
| client | `(garbage collector)` | `(garbage collector)` | `gc` | 4.8% | 4.8% |
| client | `makeResponse` | `node:internal/deps/undici/undici:11784` | `transport-http` | 3.7% | 3.7% |
| client | `search` | `node:internal/deps/undici/undici:1155` | `transport-http` | 3.7% | 3.7% |
| client | `onHeaders` | `node:internal/deps/undici/undici:13883` | `transport-http` | 3.4% | 11.6% |
| client | `(program)` | `(program)` | `node-runtime-other` | 2.8% | 2.8% |

### `ws-crud-auth-seq` — WS Auth + Zod + Middleware CRUD (Sequential)

- Server profile: 140.0 ms active (80.1% idle, 14 samples) -> `.benchmarks/profiles/2026-12-13-213055/ws-crud-auth-seq.server.pprof`
- Client profile: 125.4 ms active (74.9% idle, 1,856 samples) -> `.benchmarks/profiles/2026-12-13-213055/ws-crud-auth-seq.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `syscall.rawsyscalln` | `syscall.rawsyscalln` | `node-runtime-other` | 78.6% | 78.6% |
| server | `runtime.(*mspan).countAlloc` | `runtime.(*mspan).countAlloc` | `gc` | 7.1% | 7.1% |
| server | `runtime.(*randomEnum).position` | `runtime.(*randomEnum).position` | `node-runtime-other` | 7.1% | 7.1% |
| server | `runtime.scanObject` | `runtime.scanObject` | `gc` | 7.1% | 7.1% |
| client | `writev` | `writev` | `node-runtime-other` | 20.3% | 20.3% |
| client | `(program)` | `(program)` | `node-runtime-other` | 12.1% | 12.1% |
| client | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 5.5% | 7.5% |
| client | `handleMessage` | `typeferry-ts/dist/client/client-socket.js:266` | `transport-ws` | 4.8% | 14.1% |
| client | `FastBuffer` | `node:internal/buffer:960` | `node-runtime-other` | 3.4% | 3.4% |

### `http-crud-auth-seq` — HTTP Auth + Zod + Middleware CRUD (Sequential)

- Server profile: 250.0 ms active (92.7% idle, 25 samples) -> `.benchmarks/profiles/2026-12-13-213055/http-crud-auth-seq.server.pprof`
- Client profile: 520.6 ms active (83.9% idle, 5,647 samples) -> `.benchmarks/profiles/2026-12-13-213055/http-crud-auth-seq.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `syscall.rawsyscalln` | `syscall.rawsyscalln` | `node-runtime-other` | 64.0% | 64.0% |
| server | `bytes.(*Buffer).WriteString` | `bytes.(*Buffer).WriteString` | `node-runtime-other` | 4.0% | 4.0% |
| server | `context.(*cancelCtx).Done` | `context.(*cancelCtx).Done` | `node-runtime-other` | 4.0% | 4.0% |
| server | `github.com/leonardoventurini/typeferry/typeferry-go/runtime.(*Server).AuthenticateValue` | `github.com/leonardoventurini/typeferry/typeferry-go/runtime.(*Server).AuthenticateValue` | `middleware-and-dispatch` | 4.0% | 4.0% |
| server | `internal/runtime/atomic.(*Uint32).Add` | `internal/runtime/atomic.(*Uint32).Add` | `node-runtime-other` | 4.0% | 4.0% |
| client | `(garbage collector)` | `(garbage collector)` | `gc` | 9.5% | 9.5% |
| client | `onHeaders` | `node:internal/deps/undici/undici:13883` | `transport-http` | 6.1% | 11.0% |
| client | `makeResponse` | `node:internal/deps/undici/undici:11784` | `transport-http` | 3.3% | 3.3% |
| client | `set filename` | `set filename` | `node-runtime-other` | 2.1% | 2.1% |
| client | `append` | `node:internal/deps/undici/undici:11210` | `transport-http` | 2.0% | 2.0% |

### `ws-large-ejson-seq` — WS Large Nested EJSON (Sequential)

- Server profile: 80.0 ms active (91.1% idle, 8 samples) -> `.benchmarks/profiles/2026-12-13-213055/ws-large-ejson-seq.server.pprof`
- Client profile: 281.3 ms active (56.6% idle, 1,554 samples) -> `.benchmarks/profiles/2026-12-13-213055/ws-large-ejson-seq.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `syscall.rawsyscalln` | `syscall.rawsyscalln` | `node-runtime-other` | 37.5% | 37.5% |
| server | `runtime.pthread_cond_timedwait_relative_np` | `runtime.pthread_cond_timedwait_relative_np` | `node-runtime-other` | 25.0% | 25.0% |
| server | `runtime.scanObject` | `runtime.scanObject` | `gc` | 12.5% | 25.0% |
| server | `runtime.scanSpan` | `runtime.scanSpan` | `node-runtime-other` | 12.5% | 12.5% |
| server | `runtime.typePointers.next` | `runtime.typePointers.next` | `node-runtime-other` | 12.5% | 12.5% |
| client | `parse` | `typeferry-ts/dist/ejson/parse.js:5` | `ejson-decode` | 43.3% | 58.2% |
| client | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 9.0% | 27.1% |
| client | `fromJSONValue` | `typeferry-ts/dist/ejson/built-in-converters.js:41` | `ejson-decode` | 5.0% | 5.0% |
| client | `createFastTextFrame` | `node:internal/deps/undici/undici:14641` | `transport-http` | 4.9% | 4.9% |
| client | `writev` | `writev` | `node-runtime-other` | 3.9% | 3.9% |

### `http-large-ejson-seq` — HTTP Large Nested EJSON (Sequential)

- Server profile: 530.0 ms active (85.3% idle, 53 samples) -> `.benchmarks/profiles/2026-12-13-213055/http-large-ejson-seq.server.pprof`
- Client profile: 899.3 ms active (73.4% idle, 6,108 samples) -> `.benchmarks/profiles/2026-12-13-213055/http-large-ejson-seq.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `syscall.rawsyscalln` | `syscall.rawsyscalln` | `node-runtime-other` | 49.1% | 49.1% |
| server | `runtime.typePointers.next` | `runtime.typePointers.next` | `node-runtime-other` | 9.4% | 9.4% |
| server | `github.com/leonardoventurini/typeferry/typeferry-go/ejson.writeString` | `github.com/leonardoventurini/typeferry/typeferry-go/ejson.writeString` | `ejson-encode` | 5.7% | 5.7% |
| server | `runtime.scanObject` | `runtime.scanObject` | `gc` | 5.7% | 15.1% |
| server | `runtime.(*pallocBits).summarize` | `runtime.(*pallocBits).summarize` | `node-runtime-other` | 3.8% | 3.8% |
| client | `(garbage collector)` | `(garbage collector)` | `gc` | 13.6% | 13.6% |
| client | `decode` | `typeferry-ts/dist/utils/presentation.js:24` | `ejson-decode` | 9.4% | 17.8% |
| client | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 6.9% | 16.8% |
| client | `decodeBase64` | `typeferry-ts/dist/ejson/base64.js:61` | `ejson-decode` | 2.1% | 3.0% |
| client | `fromJSONValue` | `typeferry-ts/dist/ejson/built-in-converters.js:41` | `ejson-decode` | 1.8% | 1.8% |

### `ws-cache-hit-seq` — WS Anonymous Cache Hit (Sequential)

- Server profile: 110.0 ms active (81.7% idle, 11 samples) -> `.benchmarks/profiles/2026-12-13-213055/ws-cache-hit-seq.server.pprof`
- Client profile: 112.4 ms active (72.7% idle, 1,663 samples) -> `.benchmarks/profiles/2026-12-13-213055/ws-cache-hit-seq.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `syscall.rawsyscalln` | `syscall.rawsyscalln` | `node-runtime-other` | 100.0% | 100.0% |
| client | `writev` | `writev` | `node-runtime-other` | 29.1% | 29.1% |
| client | `(program)` | `(program)` | `node-runtime-other` | 10.8% | 10.8% |
| client | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 5.3% | 12.7% |
| client | `parse` | `typeferry-ts/dist/ejson/parse.js:5` | `ejson-decode` | 4.6% | 5.5% |
| client | `writevGeneric` | `node:internal/stream_base_commons:121` | `node-runtime-other` | 3.9% | 34.0% |

### `ws-cache-miss-seq` — WS Anonymous Cache Miss (Sequential)

- Server profile: 70.0 ms active (88.4% idle, 7 samples) -> `.benchmarks/profiles/2026-12-13-213055/ws-cache-miss-seq.server.pprof`
- Client profile: 114.3 ms active (72.8% idle, 1,638 samples) -> `.benchmarks/profiles/2026-12-13-213055/ws-cache-miss-seq.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `syscall.rawsyscalln` | `syscall.rawsyscalln` | `node-runtime-other` | 100.0% | 100.0% |
| client | `writev` | `writev` | `node-runtime-other` | 30.5% | 30.5% |
| client | `(program)` | `(program)` | `node-runtime-other` | 11.2% | 11.2% |
| client | `runMicrotasks` | `runMicrotasks` | `node-runtime-other` | 6.4% | 72.1% |
| client | `parse` | `typeferry-ts/dist/ejson/parse.js:5` | `ejson-decode` | 5.0% | 5.9% |
| client | `createFastTextFrame` | `node:internal/deps/undici/undici:14641` | `transport-http` | 4.5% | 4.7% |

### `ws-void-burst` — WS Fire-and-Forget Void Burst

- Server profile: 90.0 ms active (70.3% idle, 9 samples) -> `.benchmarks/profiles/2026-12-13-213055/ws-void-burst.server.pprof`
- Client profile: 106.4 ms active (35.6% idle, 593 samples) -> `.benchmarks/profiles/2026-12-13-213055/ws-void-burst.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `syscall.rawsyscalln` | `syscall.rawsyscalln` | `node-runtime-other` | 100.0% | 100.0% |
| client | `writev` | `writev` | `node-runtime-other` | 65.0% | 65.0% |
| client | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 5.5% | 14.3% |
| client | `encodePlainObject` | `typeferry-ts/dist/ejson/to-json-value.js:66` | `ejson-encode` | 4.0% | 6.7% |
| client | `(program)` | `(program)` | `node-runtime-other` | 3.5% | 3.5% |
| client | `createFastTextFrame` | `node:internal/deps/undici/undici:14641` | `transport-http` | 2.8% | 3.8% |

### `http-void-burst` — HTTP Fire-and-Forget Void Burst

- Server profile: 30.0 ms active (94.1% idle, 3 samples) -> `.benchmarks/profiles/2026-12-13-213055/http-void-burst.server.pprof`
- Client profile: 57.5 ms active (82.3% idle, 600 samples) -> `.benchmarks/profiles/2026-12-13-213055/http-void-burst.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `syscall.rawsyscalln` | `syscall.rawsyscalln` | `node-runtime-other` | 100.0% | 100.0% |
| client | `(garbage collector)` | `(garbage collector)` | `gc` | 16.1% | 16.1% |
| client | `writev` | `writev` | `node-runtime-other` | 8.9% | 8.9% |
| client | `(program)` | `(program)` | `node-runtime-other` | 3.7% | 3.7% |
| client | `runMicrotasks` | `runMicrotasks` | `node-runtime-other` | 3.1% | 50.5% |
| client | `append` | `node:internal/deps/undici/undici:11210` | `transport-http` | 2.5% | 2.5% |

### `ws-crud-concurrent` — WS Auth + Zod + Middleware CRUD (16 Clients x 4 In-Flight)

- Server profile: 610.0 ms active (54.1% idle, 61 samples) -> `.benchmarks/profiles/2026-12-13-213055/ws-crud-concurrent.server.pprof`
- Client profile: 285.9 ms active (11.7% idle, 970 samples) -> `.benchmarks/profiles/2026-12-13-213055/ws-crud-concurrent.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `syscall.rawsyscalln` | `syscall.rawsyscalln` | `node-runtime-other` | 82.0% | 82.0% |
| server | `gcWriteBarrier` | `gcWriteBarrier` | `node-runtime-other` | 1.6% | 1.6% |
| server | `internal/runtime/atomic.(*Int64).Add` | `internal/runtime/atomic.(*Int64).Add` | `node-runtime-other` | 1.6% | 1.6% |
| server | `runtime.(*sysMemStat).load` | `runtime.(*sysMemStat).load` | `node-runtime-other` | 1.6% | 1.6% |
| server | `runtime.bulkBarrierPreWrite` | `runtime.bulkBarrierPreWrite` | `node-runtime-other` | 1.6% | 1.6% |
| client | `writev` | `writev` | `node-runtime-other` | 45.5% | 45.5% |
| client | `parse` | `typeferry-ts/dist/ejson/parse.js:5` | `ejson-decode` | 8.4% | 9.8% |
| client | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 4.2% | 8.6% |
| client | `(anonymous)` | `typeferry-ts/dist/client/client-socket.js:240` | `transport-ws` | 3.0% | 67.5% |
| client | `runMicrotasks` | `runMicrotasks` | `node-runtime-other` | 2.7% | 76.6% |

### `http-crud-concurrent` — HTTP Auth + Zod + Middleware CRUD (16 Concurrent Workers)

- Server profile: 120.0 ms active (70.3% idle, 12 samples) -> `.benchmarks/profiles/2026-12-13-213055/http-crud-concurrent.server.pprof`
- Client profile: 131.1 ms active (28.2% idle, 393 samples) -> `.benchmarks/profiles/2026-12-13-213055/http-crud-concurrent.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `syscall.rawsyscalln` | `syscall.rawsyscalln` | `node-runtime-other` | 75.0% | 75.0% |
| server | `runtime.alignDown` | `runtime.alignDown` | `node-runtime-other` | 8.3% | 8.3% |
| server | `runtime.memmove` | `runtime.memmove` | `node-runtime-other` | 8.3% | 8.3% |
| server | `runtime.typePointers.next` | `runtime.typePointers.next` | `node-runtime-other` | 8.3% | 8.3% |
| client | `writev` | `writev` | `node-runtime-other` | 12.6% | 12.6% |
| client | `(garbage collector)` | `(garbage collector)` | `gc` | 5.7% | 5.7% |
| client | `parse` | `typeferry-ts/dist/ejson/parse.js:5` | `ejson-decode` | 3.5% | 3.5% |
| client | `runMicrotasks` | `runMicrotasks` | `node-runtime-other` | 3.2% | 65.9% |
| client | `writeH1` | `node:internal/deps/undici/undici:7945` | `transport-http` | 3.0% | 7.6% |

## Reproducibility

```sh
# Quick local feedback loop (~10-20s, writes to .benchmarks/latest/)
just bench-ts-quick

# Full reference run (writes dated Markdown + JSON under docs/benchmarks/)
just bench-ts

# Compare a new JSON snapshot against this baseline
just bench-compare docs/benchmarks/2026-12-13-ts-method-call-baseline.json <candidate.json>
```
