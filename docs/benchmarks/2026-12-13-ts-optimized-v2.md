# TypeFerry TypeScript Method Call Benchmark & CPU Profile Report (2026-12-13)

Reference baseline measuring end-to-end TypeScript client + server (`typeferry-ts`) method call throughput, latency percentiles, isolated server micro-phase costs, and separate-process V8 CPU phase profiles.

## Run Metadata

| Field | Value |
| --- | --- |
| Date | `2026-12-13` (`2026-12-14T01:06:47.573Z`) |
| Mode | `full` |
| Git Commit | `03bc799` (dirty) |
| Host Machine | Mac Studio (Apple M3 Ultra) |
| CPU | Apple M3 Ultra (28 logical cores) |
| OS | `darwin 27.2.0` |
| Node.js | `v24.19.0` |
| TypeFerry Package | `typeferry@0.40.2` |
| Server Runtime | `Node.js v24.19.0 (typeferry-ts)` |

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

- Peak measured throughput: **ws-void-burst** at **197,145 calls/s** (p50 0.15 ms); lowest throughput: **http-large-ejson-seq** at **289 calls/s** (p50 3.44 ms).
- Sequential echo: WebSocket achieved **45.45x** HTTP throughput (20,211 vs 445 calls/s); server top CPU phases — WS: node-runtime-other (61.1%), transport-ws (15.6%), ejson-encode (11.5%); HTTP: node-runtime-other (51.3%), transport-http (36.4%), ejson-encode (3.8%).
- Authenticated Zod CRUD: WebSocket achieved **37.66x** sequential HTTP throughput (17,002 vs 452 calls/s) because WS authenticates once at handshake while HTTP verifies JWT and builds a ClientNode on every POST.
- Concurrent CRUD scaling: WS (16x4=64 in-flight) reached **87,650 calls/s** (p99 1.44 ms); HTTP (16 workers) reached **8,674 calls/s** (p99 4.68 ms).
- Anonymous method cache: **0.93x** throughput on cache hits vs misses (23,023 vs 24,664 calls/s); server `method-cache` self CPU: 0.0% (hit) vs 6.9% (miss).
- Large ~19 KB EJSON payload: EJSON encode+decode accounted for **49.6%** of active server CPU and **79.5%** of active client CPU on WS (1,982 calls/s WS vs 289 calls/s HTTP).
- Note: Server and client ran in separate Node.js processes with 100 µs V8 CPU sampling profiles captured in a dedicated second pass after unprofiled throughput/latency measurement.
- Note: http-void-burst calls client.void(..., { http: true }) directly and awaits HTTP POST completion.

## Scenario Throughput & Latency Summary

| Scenario | Transport | Conc. | Calls | Throughput (calls/s) | p50 (ms) | p95 (ms) | p99 (ms) | max (ms) | Errors | Req / Res (B) | Server CPU (ms/1k) | Client CPU (ms/1k) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: |
| `ws-echo-seq` | WS | 1 | 5,000 | **20,211** | 0.05 | 0.07 | 0.10 | 0.57 | 0 | 111 / 104 | 26.73 | 33.68 |
| `http-echo-seq` | HTTP | 1 | 1,500 | **445** | 2.24 | 3.01 | 4.11 | 16.28 | 0 | 111 / 104 | 397.46 | 965.92 |
| `ws-crud-auth-seq` | WS | 1 | 5,000 | **17,002** | 0.05 | 0.09 | 0.11 | 1.91 | 0 | 197 / 222 | 33.51 | 40.99 |
| `http-crud-auth-seq` | HTTP | 1 | 1,500 | **452** | 2.26 | 3.05 | 3.63 | 14.20 | 0 | 197 / 222 | 400.23 | 763.81 |
| `ws-large-ejson-seq` | WS | 1 | 1,000 | **1,982** | 0.50 | 0.56 | 0.61 | 0.70 | 0 | 19954 / 19956 | 269.63 | 238.59 |
| `http-large-ejson-seq` | HTTP | 1 | 1,000 | **289** | 3.44 | 4.57 | 5.79 | 8.03 | 0 | 19954 / 19956 | 954.32 | 1416.91 |
| `ws-cache-hit-seq` | WS | 1 | 5,000 | **23,023** | 0.04 | 0.06 | 0.08 | 0.55 | 0 | 128 / 118 | 21.68 | 22.84 |
| `ws-cache-miss-seq` | WS | 1 | 5,000 | **24,664** | 0.04 | 0.06 | 0.08 | 0.44 | 0 | 126 / 116 | 20.97 | 21.61 |
| `ws-void-burst` | WS | 32 | 12,800 | **197,145** | 0.15 | 0.25 | 0.27 | 0.60 | 0 | 115 / 0 | 5.12 | 5.22 |
| `http-void-burst` | HTTP | 8 | 1,500 | **5,246** | 1.77 | 2.07 | 2.65 | 3.67 | 0 | 117 / 0 | 54.87 | 126.56 |
| `ws-crud-concurrent` | WS | 64 | 12,800 | **87,650** | 0.66 | 1.24 | 1.44 | 2.18 | 0 | 197 / 222 | 11.73 | 11.78 |
| `http-crud-concurrent` | HTTP | 16 | 1,500 | **8,674** | 2.22 | 2.76 | 4.68 | 4.85 | 0 | 197 / 222 | 63.86 | 117.10 |

## Isolated Server Micro-Phase Costs

Single-process server microbenchmarks isolating individual pipeline phases without socket/HTTP I/O:

| Micro-Phase | Iterations | Mean (µs/op) | Throughput (ops/s) | Payload (B) |
| --- | ---: | ---: | ---: | ---: |
| EJSON.stringify (small echo) (`ejson.encode.small`) | 50,000 | 0.21 | 4,770,442 | 24 |
| EJSON.parse (small echo) (`ejson.decode.small`) | 50,000 | 0.22 | 4,623,369 | 24 |
| EJSON.stringify (CRUD payload) (`ejson.encode.crud`) | 25,000 | 0.40 | 2,500,677 | 103 |
| EJSON.parse (CRUD payload) (`ejson.decode.crud`) | 25,000 | 0.38 | 2,645,981 | 103 |
| EJSON.stringify (large nested EJSON) (`ejson.encode.large`) | 1,500 | 67.35 | 14,848 | 19858 |
| EJSON.parse (large nested EJSON) (`ejson.decode.large`) | 1,500 | 83.90 | 11,918 | 19858 |
| JWT verifyAccessToken (HS256) (`auth.verifyAccessToken`) | 25,000 | 3.68 | 271,841 | 200 |
| Zod crudSchema.safeParse (`schema.zodSafeParse`) | 25,000 | 0.33 | 3,026,894 | 103 |
| Method.runMiddleware (2 interceptors) (`method.middlewareChain`) | 15,000 | 0.52 | 1,922,532 | 103 |
| Server.invoke (CRUD auth+schema+middleware) (`method.invokeDirect`) | 15,000 | 1.79 | 558,326 | 103 |

## Server CPU Phase Breakdown (Active Self %)

Percentages are normalized against active (non-idle) V8 CPU samples so event-loop I/O wait does not obscure execution bottlenecks.

| Scenario | Active ms | Idle % | transport-ws | transport-http | ejson-decode | ejson-encode | auth-and-context | schema-validation | middleware-and-dispatch | method-cache | telemetry-and-events | handler-work | gc | node-runtime-other |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `ws-echo-seq` | 184.1 | 63.6% | 15.6% | 1.0% | 4.1% | 11.5% | 0.0% | 0.0% | 6.7% | 0.0% | 0.0% | 0.0% | 0.1% | 61.1% |
| `http-echo-seq` | 339.4 | 89.5% | 0.0% | 36.4% | 3.4% | 3.8% | 2.6% | 0.0% | 1.1% | 0.0% | 0.9% | 0.0% | 0.5% | 51.3% |
| `ws-crud-auth-seq` | 160.7 | 68.5% | 11.9% | 0.7% | 4.4% | 13.5% | 0.0% | 5.1% | 7.0% | 0.0% | 0.0% | 2.0% | 1.4% | 54.1% |
| `http-crud-auth-seq` | 467.7 | 87.1% | 0.0% | 28.5% | 3.6% | 4.8% | 8.6% | 1.5% | 1.3% | 0.0% | 0.5% | 1.1% | 1.1% | 49.0% |
| `ws-large-ejson-seq` | 333.8 | 61.4% | 38.3% | 0.0% | 30.6% | 19.0% | 0.0% | 0.0% | 0.3% | 0.0% | 0.0% | 0.0% | 1.0% | 10.9% |
| `http-large-ejson-seq` | 704.0 | 81.3% | 0.0% | 32.3% | 10.8% | 27.4% | 0.3% | 0.0% | 0.4% | 0.0% | 0.2% | 0.0% | 1.1% | 27.5% |
| `ws-cache-hit-seq` | 148.1 | 67.9% | 4.2% | 0.1% | 5.4% | 19.7% | 0.0% | 0.0% | 9.3% | 0.0% | 0.0% | 0.0% | 0.1% | 61.1% |
| `ws-cache-miss-seq` | 150.6 | 69.4% | 6.6% | 0.1% | 7.6% | 11.7% | 0.0% | 0.0% | 10.7% | 6.9% | 0.0% | 0.0% | 0.2% | 56.2% |
| `ws-void-burst` | 44.1 | 74.3% | 15.5% | 0.0% | 22.8% | 0.0% | 0.0% | 0.0% | 6.0% | 0.0% | 0.7% | 0.0% | 0.6% | 54.5% |
| `http-void-burst` | 43.6 | 88.4% | 0.0% | 32.8% | 8.2% | 2.5% | 2.1% | 0.0% | 10.4% | 0.0% | 0.6% | 0.0% | 0.0% | 43.4% |
| `ws-crud-concurrent` | 229.6 | 26.1% | 8.6% | 0.4% | 8.5% | 11.6% | 0.0% | 2.4% | 9.8% | 0.0% | 0.0% | 0.8% | 1.4% | 56.5% |
| `http-crud-concurrent` | 70.5 | 69.7% | 0.0% | 22.3% | 3.3% | 6.4% | 6.6% | 2.4% | 3.5% | 0.0% | 0.4% | 0.7% | 0.0% | 54.5% |

## Server CPU Phase Breakdown (Active Inclusive %)

Inclusive percentages show the share of active server CPU samples where each phase appears anywhere on the call stack (non-additive across nested callers):

| Scenario | transport-ws | transport-http | ejson-decode | ejson-encode | auth-and-context | schema-validation | middleware-and-dispatch | method-cache | telemetry-and-events | handler-work |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `ws-echo-seq` | 71.4% | 28.4% | 5.6% | 11.5% | 0.0% | 0.0% | 9.1% | 0.0% | 0.0% | 0.0% |
| `http-echo-seq` | 0.0% | 79.4% | 5.2% | 3.8% | 7.0% | 0.0% | 3.1% | 0.0% | 0.9% | 0.0% |
| `ws-crud-auth-seq` | 76.5% | 30.5% | 6.3% | 13.5% | 0.0% | 6.0% | 17.3% | 0.0% | 0.0% | 2.0% |
| `http-crud-auth-seq` | 0.0% | 85.0% | 4.5% | 4.8% | 19.1% | 1.6% | 4.9% | 0.0% | 0.5% | 16.8% |
| `ws-large-ejson-seq` | 96.2% | 3.9% | 32.5% | 20.8% | 0.0% | 0.0% | 0.3% | 0.0% | 0.0% | 0.0% |
| `http-large-ejson-seq` | 0.0% | 93.8% | 13.0% | 29.0% | 1.1% | 0.0% | 0.4% | 0.0% | 0.2% | 0.0% |
| `ws-cache-hit-seq` | 80.9% | 36.2% | 8.2% | 19.7% | 0.0% | 0.0% | 24.8% | 0.0% | 0.0% | 0.0% |
| `ws-cache-miss-seq` | 86.9% | 34.8% | 11.0% | 11.7% | 0.0% | 0.0% | 25.5% | 6.9% | 0.0% | 0.0% |
| `ws-void-burst` | 70.4% | 11.9% | 29.0% | 0.0% | 0.0% | 0.0% | 12.9% | 0.0% | 0.7% | 0.0% |
| `http-void-burst` | 0.0% | 94.1% | 9.2% | 2.5% | 4.2% | 0.0% | 13.3% | 0.0% | 0.6% | 0.0% |
| `ws-crud-concurrent` | 88.4% | 43.6% | 9.4% | 11.6% | 0.0% | 2.8% | 14.9% | 0.0% | 0.0% | 0.8% |
| `http-crud-concurrent` | 0.0% | 84.3% | 3.6% | 6.4% | 22.0% | 2.4% | 6.9% | 0.0% | 0.4% | 21.0% |

## Client CPU Phase Breakdown (Active Self %)

| Scenario | Active ms | Idle % | client-dispatch | ejson-encode | ejson-decode | transport-ws | transport-http | events-and-promises | gc | node-runtime-other |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `ws-echo-seq` | 186.6 | 60.0% | 6.2% | 5.7% | 3.2% | 10.8% | 2.7% | 0.0% | 0.5% | 70.9% |
| `http-echo-seq` | 540.5 | 83.0% | 1.3% | 2.7% | 2.9% | 0.7% | 39.4% | 0.1% | 5.8% | 47.3% |
| `ws-crud-auth-seq` | 182.5 | 60.1% | 3.2% | 11.4% | 5.4% | 11.3% | 6.5% | 0.1% | 0.5% | 61.4% |
| `http-crud-auth-seq` | 703.2 | 80.2% | 1.2% | 2.7% | 4.4% | 0.0% | 42.6% | 0.0% | 5.6% | 43.5% |
| `ws-large-ejson-seq` | 276.3 | 65.8% | 0.2% | 28.4% | 51.1% | 0.7% | 6.7% | 0.0% | 0.2% | 12.8% |
| `http-large-ejson-seq` | 1142.3 | 68.9% | 0.6% | 18.4% | 23.1% | 0.0% | 22.6% | 0.1% | 3.6% | 31.7% |
| `ws-cache-hit-seq` | 154.6 | 63.3% | 5.3% | 10.7% | 3.8% | 6.1% | 2.4% | 0.2% | 0.1% | 71.5% |
| `ws-cache-miss-seq` | 168.1 | 61.5% | 6.5% | 9.8% | 5.5% | 4.7% | 4.4% | 0.1% | 0.7% | 68.3% |
| `ws-void-burst` | 95.2 | 27.2% | 2.3% | 11.3% | 1.3% | 0.5% | 3.0% | 0.2% | 0.0% | 81.4% |
| `http-void-burst` | 51.7 | 83.7% | 0.0% | 2.7% | 0.0% | 1.8% | 26.3% | 0.0% | 28.1% | 41.0% |
| `ws-crud-concurrent` | 229.4 | 10.9% | 1.7% | 9.8% | 12.8% | 4.3% | 5.6% | 0.0% | 1.0% | 64.9% |
| `http-crud-concurrent` | 113.3 | 34.2% | 0.8% | 4.6% | 4.7% | 0.3% | 38.2% | 0.0% | 8.7% | 42.7% |

## Top CPU Hotspots by Scenario

### `ws-echo-seq` — WS Echo (Sequential)

- Server profile: 184.1 ms active (63.6% idle, 1,151 samples) -> `.benchmarks/profiles/2026-12-13-210647/ws-echo-seq.server.cpuprofile`
- Client profile: 186.6 ms active (60.0% idle, 1,149 samples) -> `.benchmarks/profiles/2026-12-13-210647/ws-echo-seq.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `writev` | `writev` | `node-runtime-other` | 23.6% | 23.6% |
| server | `(program)` | `(program)` | `node-runtime-other` | 11.0% | 11.0% |
| server | `nextTick` | `node:internal/process/task_queues:113` | `node-runtime-other` | 7.6% | 7.8% |
| server | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 5.2% | 11.5% |
| server | `handleMessage` | `typeferry-ts/dist/server/transports/websocket-transport.js:163` | `transport-ws` | 4.2% | 19.7% |
| client | `writev` | `writev` | `node-runtime-other` | 25.5% | 25.5% |
| client | `(program)` | `(program)` | `node-runtime-other` | 9.8% | 9.8% |
| client | `runMicrotasks` | `runMicrotasks` | `node-runtime-other` | 5.8% | 70.6% |
| client | `handleMessage` | `typeferry-ts/dist/client/client-socket.js:266` | `transport-ws` | 4.2% | 7.7% |
| client | `(anonymous)` | `(anonymous)` | `node-runtime-other` | 3.6% | 3.6% |

### `http-echo-seq` — HTTP Echo (Sequential)

- Server profile: 339.4 ms active (89.5% idle, 5,125 samples) -> `.benchmarks/profiles/2026-12-13-210647/http-echo-seq.server.cpuprofile`
- Client profile: 540.5 ms active (83.0% idle, 5,101 samples) -> `.benchmarks/profiles/2026-12-13-210647/http-echo-seq.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `writev` | `writev` | `node-runtime-other` | 11.9% | 11.9% |
| server | `(program)` | `(program)` | `node-runtime-other` | 11.7% | 11.7% |
| server | `parseTransport` | `typeferry-ts/dist/server/transports/node-hono-transport.js:503` | `transport-http` | 5.0% | 5.7% |
| server | `handleFastNodeRpc` | `typeferry-ts/dist/server/transports/node-hono-transport.js:261` | `transport-http` | 3.4% | 46.5% |
| server | `setTrackingProperties` | `typeferry-ts/dist/server/client-node.js:65` | `node-runtime-other` | 3.0% | 3.0% |
| client | `(program)` | `(program)` | `node-runtime-other` | 6.4% | 6.4% |
| client | `(garbage collector)` | `(garbage collector)` | `gc` | 5.8% | 5.8% |
| client | `writev` | `writev` | `node-runtime-other` | 2.1% | 2.1% |
| client | `runMicrotasks` | `runMicrotasks` | `node-runtime-other` | 2.0% | 54.8% |
| client | `set TextDecoder` | `set TextDecoder` | `node-runtime-other` | 2.0% | 2.0% |

### `ws-crud-auth-seq` — WS Auth + Zod + Middleware CRUD (Sequential)

- Server profile: 160.7 ms active (68.5% idle, 1,208 samples) -> `.benchmarks/profiles/2026-12-13-210647/ws-crud-auth-seq.server.cpuprofile`
- Client profile: 182.5 ms active (60.1% idle, 1,179 samples) -> `.benchmarks/profiles/2026-12-13-210647/ws-crud-auth-seq.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `writev` | `writev` | `node-runtime-other` | 26.6% | 26.6% |
| server | `(program)` | `(program)` | `node-runtime-other` | 8.6% | 8.6% |
| server | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 5.9% | 13.5% |
| server | `send` | `typeferry-ts/node_modules/ws/lib/sender.js:354` | `transport-ws` | 4.5% | 35.0% |
| server | `runMicrotasks` | `runMicrotasks` | `node-runtime-other` | 4.1% | 58.5% |
| client | `writev` | `writev` | `node-runtime-other` | 30.9% | 30.9% |
| client | `handleMessage` | `typeferry-ts/dist/client/client-socket.js:266` | `transport-ws` | 7.8% | 14.3% |
| client | `(program)` | `(program)` | `node-runtime-other` | 7.4% | 7.4% |
| client | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 6.3% | 11.1% |
| client | `createFastTextFrame` | `node:internal/deps/undici/undici:14641` | `transport-http` | 4.0% | 4.8% |

### `http-crud-auth-seq` — HTTP Auth + Zod + Middleware CRUD (Sequential)

- Server profile: 467.7 ms active (87.1% idle, 5,612 samples) -> `.benchmarks/profiles/2026-12-13-210647/http-crud-auth-seq.server.cpuprofile`
- Client profile: 703.2 ms active (80.2% idle, 5,541 samples) -> `.benchmarks/profiles/2026-12-13-210647/http-crud-auth-seq.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `(program)` | `(program)` | `node-runtime-other` | 9.1% | 9.1% |
| server | `writev` | `writev` | `node-runtime-other` | 8.8% | 8.8% |
| server | `parseTransport` | `typeferry-ts/dist/server/transports/node-hono-transport.js:503` | `transport-http` | 4.8% | 5.7% |
| server | `init` | `init` | `node-runtime-other` | 3.2% | 3.2% |
| server | `setTrackingProperties` | `typeferry-ts/dist/server/client-node.js:65` | `node-runtime-other` | 3.1% | 3.1% |
| client | `(program)` | `(program)` | `node-runtime-other` | 5.8% | 5.8% |
| client | `(garbage collector)` | `(garbage collector)` | `gc` | 5.6% | 5.6% |
| client | `decode` | `typeferry-ts/dist/utils/presentation.js:24` | `ejson-decode` | 2.5% | 2.8% |
| client | `set TextDecoder` | `set TextDecoder` | `node-runtime-other` | 2.5% | 2.5% |
| client | `onHeaders` | `node:internal/deps/undici/undici:13883` | `transport-http` | 2.3% | 4.7% |

### `ws-large-ejson-seq` — WS Large Nested EJSON (Sequential)

- Server profile: 333.8 ms active (61.4% idle, 1,420 samples) -> `.benchmarks/profiles/2026-12-13-210647/ws-large-ejson-seq.server.cpuprofile`
- Client profile: 276.3 ms active (65.8% idle, 1,352 samples) -> `.benchmarks/profiles/2026-12-13-210647/ws-large-ejson-seq.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `getData` | `typeferry-ts/node_modules/ws/lib/receiver.js:496` | `transport-ws` | 37.4% | 70.7% |
| server | `parse` | `typeferry-ts/dist/ejson/parse.js:5` | `ejson-decode` | 16.1% | 32.5% |
| server | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 6.6% | 20.5% |
| server | `writev` | `writev` | `node-runtime-other` | 3.6% | 3.6% |
| server | `decodeBase64` | `typeferry-ts/dist/ejson/base64.js:61` | `ejson-decode` | 3.2% | 5.2% |
| client | `parse` | `typeferry-ts/dist/ejson/parse.js:5` | `ejson-decode` | 35.3% | 54.3% |
| client | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 10.7% | 29.3% |
| client | `createFastTextFrame` | `node:internal/deps/undici/undici:14641` | `transport-http` | 6.2% | 6.2% |
| client | `decodeBase64` | `typeferry-ts/dist/ejson/base64.js:61` | `ejson-decode` | 4.9% | 8.1% |
| client | `fromJSONValue` | `typeferry-ts/dist/ejson/built-in-converters.js:41` | `ejson-decode` | 3.1% | 3.1% |

### `http-large-ejson-seq` — HTTP Large Nested EJSON (Sequential)

- Server profile: 704.0 ms active (81.3% idle, 5,553 samples) -> `.benchmarks/profiles/2026-12-13-210647/http-large-ejson-seq.server.cpuprofile`
- Client profile: 1142.3 ms active (68.9% idle, 5,594 samples) -> `.benchmarks/profiles/2026-12-13-210647/http-large-ejson-seq.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `parseTransport` | `typeferry-ts/dist/server/transports/node-hono-transport.js:503` | `transport-http` | 20.9% | 32.7% |
| server | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 12.0% | 28.7% |
| server | `writev` | `writev` | `node-runtime-other` | 9.1% | 9.1% |
| server | `(program)` | `(program)` | `node-runtime-other` | 3.1% | 3.1% |
| server | `fromJSONValue` | `typeferry-ts/dist/ejson/built-in-converters.js:41` | `ejson-decode` | 2.7% | 2.7% |
| client | `decode` | `typeferry-ts/dist/utils/presentation.js:24` | `ejson-decode` | 13.5% | 23.8% |
| client | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 7.5% | 20.2% |
| client | `(garbage collector)` | `(garbage collector)` | `gc` | 3.6% | 3.6% |
| client | `decodeBase64` | `typeferry-ts/dist/ejson/base64.js:61` | `ejson-decode` | 2.8% | 4.1% |
| client | `onHeaders` | `node:internal/deps/undici/undici:13883` | `transport-http` | 2.7% | 4.0% |

### `ws-cache-hit-seq` — WS Anonymous Cache Hit (Sequential)

- Server profile: 148.1 ms active (67.9% idle, 1,316 samples) -> `.benchmarks/profiles/2026-12-13-210647/ws-cache-hit-seq.server.cpuprofile`
- Client profile: 154.6 ms active (63.3% idle, 1,207 samples) -> `.benchmarks/profiles/2026-12-13-210647/ws-cache-hit-seq.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `writev` | `writev` | `node-runtime-other` | 30.6% | 30.6% |
| server | `(program)` | `(program)` | `node-runtime-other` | 10.2% | 10.2% |
| server | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 8.2% | 19.5% |
| server | `encodeNode` | `typeferry-ts/dist/ejson/to-json-value.js:126` | `ejson-encode` | 4.0% | 10.9% |
| server | `parse` | `typeferry-ts/dist/ejson/parse.js:5` | `ejson-decode` | 3.7% | 3.7% |
| client | `writev` | `writev` | `node-runtime-other` | 30.0% | 30.0% |
| client | `(program)` | `(program)` | `node-runtime-other` | 8.1% | 8.1% |
| client | `runMicrotasks` | `runMicrotasks` | `node-runtime-other` | 5.7% | 81.0% |
| client | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 5.3% | 10.7% |
| client | `(anonymous)` | `typeferry-ts/dist/client/client-socket.js:240` | `transport-ws` | 3.7% | 64.6% |

### `ws-cache-miss-seq` — WS Anonymous Cache Miss (Sequential)

- Server profile: 150.6 ms active (69.4% idle, 1,273 samples) -> `.benchmarks/profiles/2026-12-13-210647/ws-cache-miss-seq.server.cpuprofile`
- Client profile: 168.1 ms active (61.5% idle, 1,223 samples) -> `.benchmarks/profiles/2026-12-13-210647/ws-cache-miss-seq.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `writev` | `writev` | `node-runtime-other` | 31.6% | 31.6% |
| server | `(program)` | `(program)` | `node-runtime-other` | 9.5% | 9.5% |
| server | `(anonymous)` | `typeferry-ts/dist/server/method.js:37` | `middleware-and-dispatch` | 7.1% | 17.8% |
| server | `storeMemoizedEntry` | `typeferry-ts/dist/server/method.js:17` | `method-cache` | 6.9% | 6.9% |
| server | `parse` | `typeferry-ts/dist/ejson/parse.js:5` | `ejson-decode` | 6.9% | 7.0% |
| client | `writev` | `writev` | `node-runtime-other` | 35.7% | 35.7% |
| client | `(program)` | `(program)` | `node-runtime-other` | 5.9% | 5.9% |
| client | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 5.8% | 9.6% |
| client | `runMicrotasks` | `runMicrotasks` | `node-runtime-other` | 3.5% | 78.7% |
| client | `parse` | `typeferry-ts/dist/ejson/parse.js:5` | `ejson-decode` | 3.2% | 3.9% |

### `ws-void-burst` — WS Fire-and-Forget Void Burst

- Server profile: 44.1 ms active (74.3% idle, 382 samples) -> `.benchmarks/profiles/2026-12-13-210647/ws-void-burst.server.cpuprofile`
- Client profile: 95.2 ms active (27.2% idle, 319 samples) -> `.benchmarks/profiles/2026-12-13-210647/ws-void-burst.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `parse` | `typeferry-ts/dist/ejson/parse.js:5` | `ejson-decode` | 20.6% | 22.8% |
| server | `(program)` | `(program)` | `node-runtime-other` | 13.0% | 13.0% |
| server | `runMicrotasks` | `runMicrotasks` | `node-runtime-other` | 12.0% | 30.6% |
| server | `writev` | `writev` | `node-runtime-other` | 9.3% | 9.3% |
| server | `getData` | `typeferry-ts/node_modules/ws/lib/receiver.js:496` | `transport-ws` | 5.8% | 50.9% |
| client | `writev` | `writev` | `node-runtime-other` | 62.3% | 62.3% |
| client | `(program)` | `(program)` | `node-runtime-other` | 4.3% | 4.3% |
| client | `encodePlainObject` | `typeferry-ts/dist/ejson/to-json-value.js:66` | `ejson-encode` | 2.7% | 5.7% |
| client | `encodeNode` | `typeferry-ts/dist/ejson/to-json-value.js:126` | `ejson-encode` | 2.5% | 9.1% |
| client | `writevGeneric` | `node:internal/stream_base_commons:121` | `node-runtime-other` | 2.1% | 69.1% |

### `http-void-burst` — HTTP Fire-and-Forget Void Burst

- Server profile: 43.6 ms active (88.4% idle, 565 samples) -> `.benchmarks/profiles/2026-12-13-210647/http-void-burst.server.cpuprofile`
- Client profile: 51.7 ms active (83.7% idle, 489 samples) -> `.benchmarks/profiles/2026-12-13-210647/http-void-burst.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `writev` | `writev` | `node-runtime-other` | 25.6% | 25.6% |
| server | `parseTransport` | `typeferry-ts/dist/server/transports/node-hono-transport.js:503` | `transport-http` | 8.1% | 12.3% |
| server | `exec` | `typeferry-ts/dist/server/method.js:146` | `middleware-and-dispatch` | 6.3% | 13.3% |
| server | `setHeader` | `node:_http_outgoing:680` | `transport-http` | 4.2% | 4.2% |
| server | `adjustTypesFromJSONValue` | `typeferry-ts/dist/ejson/adjust-types-from-json-value.js:6` | `ejson-decode` | 4.2% | 4.2% |
| client | `(garbage collector)` | `(garbage collector)` | `gc` | 28.1% | 28.1% |
| client | `writev` | `writev` | `node-runtime-other` | 5.7% | 5.7% |
| client | `makeResponse` | `node:internal/deps/undici/undici:11784` | `transport-http` | 5.1% | 5.1% |
| client | `(program)` | `(program)` | `node-runtime-other` | 4.8% | 4.8% |
| client | `set filename` | `set filename` | `node-runtime-other` | 3.1% | 3.1% |

### `ws-crud-concurrent` — WS Auth + Zod + Middleware CRUD (16 Clients x 4 In-Flight)

- Server profile: 229.6 ms active (26.1% idle, 465 samples) -> `.benchmarks/profiles/2026-12-13-210647/ws-crud-concurrent.server.cpuprofile`
- Client profile: 229.4 ms active (10.9% idle, 367 samples) -> `.benchmarks/profiles/2026-12-13-210647/ws-crud-concurrent.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `writev` | `writev` | `node-runtime-other` | 39.2% | 39.2% |
| server | `parse` | `typeferry-ts/dist/ejson/parse.js:5` | `ejson-decode` | 7.0% | 8.3% |
| server | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 4.4% | 11.6% |
| server | `getData` | `typeferry-ts/node_modules/ws/lib/receiver.js:496` | `transport-ws` | 4.2% | 27.1% |
| server | `(anonymous)` | `typeferry-ts/dist/utils/intercept.js:8` | `middleware-and-dispatch` | 4.0% | 4.8% |
| client | `writev` | `writev` | `node-runtime-other` | 38.2% | 38.2% |
| client | `parse` | `typeferry-ts/dist/ejson/parse.js:5` | `ejson-decode` | 10.1% | 11.6% |
| client | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 5.4% | 9.8% |
| client | `(program)` | `(program)` | `node-runtime-other` | 4.3% | 4.3% |
| client | `(anonymous)` | `typeferry-ts/dist/client/client-socket.js:240` | `transport-ws` | 2.6% | 64.4% |

### `http-crud-concurrent` — HTTP Auth + Zod + Middleware CRUD (16 Concurrent Workers)

- Server profile: 70.5 ms active (69.7% idle, 341 samples) -> `.benchmarks/profiles/2026-12-13-210647/http-crud-concurrent.server.cpuprofile`
- Client profile: 113.3 ms active (34.2% idle, 271 samples) -> `.benchmarks/profiles/2026-12-13-210647/http-crud-concurrent.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `writev` | `writev` | `node-runtime-other` | 16.7% | 16.7% |
| server | `(program)` | `(program)` | `node-runtime-other` | 4.6% | 4.6% |
| server | `parseTransport` | `typeferry-ts/dist/server/transports/node-hono-transport.js:503` | `transport-http` | 4.4% | 7.0% |
| server | `runMicrotasks` | `runMicrotasks` | `node-runtime-other` | 4.0% | 81.3% |
| server | `init` | `init` | `node-runtime-other` | 4.0% | 4.0% |
| client | `(garbage collector)` | `(garbage collector)` | `gc` | 8.7% | 8.7% |
| client | `onHeaders` | `node:internal/deps/undici/undici:13883` | `transport-http` | 5.3% | 7.8% |
| client | `set filename` | `set filename` | `node-runtime-other` | 5.0% | 5.0% |
| client | `writev` | `writev` | `node-runtime-other` | 4.5% | 4.5% |
| client | `runMicrotasks` | `runMicrotasks` | `node-runtime-other` | 4.3% | 61.9% |

## Reproducibility

```sh
# Quick local feedback loop (~10-20s, writes to .benchmarks/latest/)
just bench-ts-quick

# Full reference run (writes dated Markdown + JSON under docs/benchmarks/)
just bench-ts

# Compare a new JSON snapshot against this baseline
just bench-compare docs/benchmarks/2026-12-13-ts-method-call-baseline.json <candidate.json>
```
