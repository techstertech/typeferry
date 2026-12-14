# TypeFerry TypeScript Method Call Benchmark & CPU Profile Report (2026-12-13)

Reference baseline measuring end-to-end TypeScript client + server (`typeferry-ts`) method call throughput, latency percentiles, isolated server micro-phase costs, and separate-process V8 CPU phase profiles.

## Run Metadata

| Field | Value |
| --- | --- |
| Date | `2026-12-13` (`2026-12-14T00:38:08.192Z`) |
| Mode | `full` |
| Git Commit | `f3f35eb` (dirty) |
| Host Machine | Mac Studio (Apple M3 Ultra) |
| CPU | Apple M3 Ultra (28 logical cores) |
| OS | `darwin 27.2.0` |
| Node.js | `v24.19.0` |
| TypeFerry Package | `typeferry@0.40.2` |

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

- Peak measured throughput: **ws-void-burst** at **193,085 calls/s** (p50 0.15 ms); lowest throughput: **http-large-ejson-seq** at **285 calls/s** (p50 3.48 ms).
- Sequential echo: WebSocket achieved **43.77x** HTTP throughput (20,288 vs 463 calls/s); server top CPU phases — WS: node-runtime-other (61.8%), transport-ws (16.4%), ejson-encode (7.2%); HTTP: node-runtime-other (53.8%), transport-http (36.0%), ejson-encode (3.1%).
- Authenticated Zod CRUD: WebSocket achieved **40.33x** sequential HTTP throughput (17,136 vs 425 calls/s) because WS authenticates once at handshake while HTTP verifies JWT and builds a ClientNode on every POST.
- Concurrent CRUD scaling: WS (16x4=64 in-flight) reached **91,558 calls/s** (p99 1.95 ms); HTTP (16 workers) reached **9,158 calls/s** (p99 4.49 ms).
- Anonymous method cache: **1.11x** throughput on cache hits vs misses (23,070 vs 20,782 calls/s); server `method-cache` self CPU: 0.0% (hit) vs 26.7% (miss).
- Large ~19 KB EJSON payload: EJSON encode+decode accounted for **62.6%** of active server CPU and **81.2%** of active client CPU on WS (1,928 calls/s WS vs 285 calls/s HTTP).
- Note: Server and client ran in separate Node.js processes with 100 µs V8 CPU sampling profiles captured in a dedicated second pass after unprofiled throughput/latency measurement.
- Note: http-void-burst passes an AbortController signal so client.void() awaits HTTP POST completion instead of resolving before the fetch completes.

## Scenario Throughput & Latency Summary

| Scenario | Transport | Conc. | Calls | Throughput (calls/s) | p50 (ms) | p95 (ms) | p99 (ms) | max (ms) | Errors | Req / Res (B) | Server CPU (ms/1k) | Client CPU (ms/1k) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: |
| `ws-echo-seq` | WS | 1 | 5,000 | **20,288** | 0.05 | 0.07 | 0.09 | 0.52 | 0 | 111 / 104 | 26.97 | 33.06 |
| `http-echo-seq` | HTTP | 1 | 1,500 | **463** | 2.15 | 2.89 | 3.80 | 12.80 | 0 | 111 / 104 | 382.87 | 896.30 |
| `ws-crud-auth-seq` | WS | 1 | 5,000 | **17,136** | 0.06 | 0.08 | 0.11 | 1.76 | 0 | 197 / 222 | 33.89 | 35.38 |
| `http-crud-auth-seq` | HTTP | 1 | 1,500 | **425** | 2.34 | 3.22 | 3.76 | 12.68 | 0 | 197 / 222 | 473.72 | 855.99 |
| `ws-large-ejson-seq` | WS | 1 | 1,000 | **1,928** | 0.52 | 0.59 | 0.65 | 1.01 | 0 | 19954 / 19956 | 256.79 | 243.37 |
| `http-large-ejson-seq` | HTTP | 1 | 1,000 | **285** | 3.48 | 4.74 | 5.68 | 8.57 | 0 | 19954 / 19956 | 983.67 | 1427.26 |
| `ws-cache-hit-seq` | WS | 1 | 5,000 | **23,070** | 0.04 | 0.07 | 0.08 | 1.25 | 0 | 128 / 118 | 22.08 | 23.27 |
| `ws-cache-miss-seq` | WS | 1 | 5,000 | **20,782** | 0.05 | 0.07 | 0.11 | 0.38 | 0 | 126 / 116 | 28.37 | 22.68 |
| `ws-void-burst` | WS | 32 | 12,800 | **193,085** | 0.15 | 0.25 | 0.28 | 0.48 | 0 | 115 / 0 | 5.24 | 5.40 |
| `http-void-burst` | HTTP | 8 | 1,500 | **5,366** | 1.77 | 2.01 | 2.23 | 3.66 | 0 | 117 / 0 | 52.74 | 122.12 |
| `ws-crud-concurrent` | WS | 64 | 12,800 | **91,558** | 0.62 | 1.18 | 1.95 | 3.48 | 0 | 197 / 222 | 11.05 | 12.21 |
| `http-crud-concurrent` | HTTP | 16 | 1,500 | **9,158** | 1.40 | 2.65 | 4.49 | 5.86 | 0 | 197 / 222 | 64.08 | 115.91 |

## Isolated Server Micro-Phase Costs

Single-process server microbenchmarks isolating individual pipeline phases without socket/HTTP I/O:

| Micro-Phase | Iterations | Mean (µs/op) | Throughput (ops/s) | Payload (B) |
| --- | ---: | ---: | ---: | ---: |
| EJSON.stringify (small echo) (`ejson.encode.small`) | 50,000 | 0.18 | 5,678,108 | 24 |
| EJSON.parse (small echo) (`ejson.decode.small`) | 50,000 | 0.20 | 5,077,581 | 24 |
| EJSON.stringify (CRUD payload) (`ejson.encode.crud`) | 25,000 | 0.39 | 2,547,198 | 103 |
| EJSON.parse (CRUD payload) (`ejson.decode.crud`) | 25,000 | 0.37 | 2,697,429 | 103 |
| EJSON.stringify (large nested EJSON) (`ejson.encode.large`) | 1,500 | 65.54 | 15,259 | 19858 |
| EJSON.parse (large nested EJSON) (`ejson.decode.large`) | 1,500 | 78.57 | 12,727 | 19858 |
| JWT verifyAccessToken (HS256) (`auth.verifyAccessToken`) | 25,000 | 3.61 | 276,797 | 200 |
| Zod crudSchema.safeParse (`schema.zodSafeParse`) | 25,000 | 0.33 | 2,987,721 | 103 |
| Method.runMiddleware (2 interceptors) (`method.middlewareChain`) | 15,000 | 0.55 | 1,813,337 | 103 |
| Server.invoke (CRUD auth+schema+middleware) (`method.invokeDirect`) | 15,000 | 1.97 | 506,515 | 103 |

## Server CPU Phase Breakdown (Active Self %)

Percentages are normalized against active (non-idle) V8 CPU samples so event-loop I/O wait does not obscure execution bottlenecks.

| Scenario | Active ms | Idle % | transport-ws | transport-http | ejson-decode | ejson-encode | auth-and-context | schema-validation | middleware-and-dispatch | method-cache | telemetry-and-events | handler-work | gc | node-runtime-other |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `ws-echo-seq` | 178.0 | 64.6% | 16.4% | 1.9% | 3.6% | 7.2% | 0.0% | 0.0% | 6.5% | 0.0% | 1.2% | 0.0% | 1.5% | 61.8% |
| `http-echo-seq` | 282.4 | 90.6% | 0.0% | 36.0% | 2.6% | 3.1% | 1.4% | 0.0% | 1.9% | 0.0% | 0.6% | 0.0% | 0.6% | 53.8% |
| `ws-crud-auth-seq` | 200.8 | 63.6% | 14.7% | 0.5% | 3.4% | 12.1% | 0.0% | 7.7% | 10.8% | 0.0% | 0.7% | 3.3% | 0.7% | 46.0% |
| `http-crud-auth-seq` | 360.0 | 88.8% | 0.0% | 29.7% | 1.7% | 5.9% | 8.2% | 2.4% | 2.8% | 0.0% | 0.8% | 0.9% | 0.9% | 46.7% |
| `ws-large-ejson-seq` | 258.6 | 66.3% | 20.8% | 0.3% | 42.1% | 20.4% | 0.0% | 0.0% | 0.4% | 0.0% | 0.0% | 0.0% | 1.0% | 14.9% |
| `http-large-ejson-seq` | 563.6 | 83.2% | 0.0% | 32.8% | 10.8% | 26.8% | 0.7% | 0.0% | 0.7% | 0.0% | 0.2% | 0.0% | 2.0% | 26.0% |
| `ws-cache-hit-seq` | 155.8 | 68.2% | 6.9% | 0.3% | 6.3% | 12.7% | 0.0% | 0.0% | 6.6% | 0.0% | 1.2% | 0.0% | 0.9% | 65.0% |
| `ws-cache-miss-seq` | 171.7 | 68.7% | 6.2% | 0.8% | 2.2% | 7.7% | 0.0% | 0.0% | 22.5% | 26.7% | 0.0% | 0.0% | 3.3% | 30.5% |
| `ws-void-burst` | 57.8 | 66.4% | 10.7% | 0.0% | 19.2% | 0.5% | 0.0% | 0.0% | 7.6% | 0.0% | 3.2% | 1.5% | 1.4% | 55.9% |
| `http-void-burst` | 36.1 | 90.8% | 0.0% | 34.9% | 6.2% | 2.2% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 56.7% |
| `ws-crud-concurrent` | 278.6 | 23.2% | 8.2% | 0.0% | 9.0% | 9.8% | 0.0% | 3.9% | 7.4% | 0.0% | 0.3% | 3.8% | 1.1% | 56.5% |
| `http-crud-concurrent` | 67.5 | 73.6% | 0.0% | 26.5% | 4.6% | 4.3% | 8.5% | 0.0% | 4.9% | 0.0% | 0.0% | 0.0% | 2.7% | 48.5% |

## Server CPU Phase Breakdown (Active Inclusive %)

Inclusive percentages show the share of active server CPU samples where each phase appears anywhere on the call stack (non-additive across nested callers):

| Scenario | transport-ws | transport-http | ejson-decode | ejson-encode | auth-and-context | schema-validation | middleware-and-dispatch | method-cache | telemetry-and-events | handler-work |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `ws-echo-seq` | 73.9% | 34.4% | 9.1% | 7.2% | 0.0% | 0.0% | 14.2% | 0.0% | 1.2% | 0.0% |
| `http-echo-seq` | 0.0% | 77.0% | 3.7% | 3.1% | 4.8% | 0.0% | 3.3% | 0.0% | 0.6% | 0.0% |
| `ws-crud-auth-seq` | 76.8% | 23.1% | 5.6% | 12.1% | 0.0% | 8.1% | 27.1% | 0.0% | 0.7% | 3.3% |
| `http-crud-auth-seq` | 0.0% | 85.5% | 2.1% | 5.9% | 18.0% | 3.2% | 7.9% | 0.0% | 0.8% | 14.1% |
| `ws-large-ejson-seq` | 96.7% | 6.3% | 44.5% | 22.6% | 0.0% | 0.0% | 0.4% | 0.0% | 0.0% | 0.0% |
| `http-large-ejson-seq` | 0.0% | 90.8% | 12.6% | 29.2% | 1.2% | 0.0% | 1.6% | 0.0% | 0.3% | 0.0% |
| `ws-cache-hit-seq` | 71.0% | 38.6% | 8.2% | 12.7% | 0.0% | 0.0% | 17.4% | 0.0% | 1.2% | 0.0% |
| `ws-cache-miss-seq` | 32.6% | 12.3% | 3.7% | 7.7% | 0.0% | 0.0% | 56.5% | 26.7% | 0.1% | 0.0% |
| `ws-void-burst` | 71.9% | 18.8% | 25.2% | 0.5% | 0.0% | 0.0% | 20.4% | 0.0% | 3.2% | 1.5% |
| `http-void-burst` | 0.0% | 85.8% | 6.2% | 2.2% | 3.2% | 0.0% | 0.3% | 0.0% | 0.0% | 0.0% |
| `ws-crud-concurrent` | 84.4% | 43.1% | 9.5% | 9.8% | 0.0% | 4.2% | 17.3% | 0.0% | 0.3% | 3.8% |
| `http-crud-concurrent` | 0.0% | 80.4% | 5.4% | 4.3% | 15.7% | 0.0% | 6.2% | 0.0% | 0.0% | 15.7% |

## Client CPU Phase Breakdown (Active Self %)

| Scenario | Active ms | Idle % | client-dispatch | ejson-encode | ejson-decode | transport-ws | transport-http | events-and-promises | gc | node-runtime-other |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `ws-echo-seq` | 164.3 | 64.5% | 5.3% | 9.5% | 2.1% | 10.1% | 6.6% | 0.2% | 0.7% | 65.4% |
| `http-echo-seq` | 425.5 | 85.6% | 1.2% | 1.8% | 4.1% | 0.2% | 40.3% | 0.3% | 4.0% | 48.0% |
| `ws-crud-auth-seq` | 179.8 | 62.9% | 4.5% | 12.4% | 8.3% | 8.9% | 5.7% | 0.0% | 0.8% | 59.5% |
| `http-crud-auth-seq` | 419.3 | 86.5% | 1.3% | 2.0% | 3.3% | 0.3% | 39.2% | 0.1% | 9.1% | 44.7% |
| `ws-large-ejson-seq` | 221.7 | 69.0% | 0.5% | 32.0% | 49.2% | 0.5% | 6.4% | 0.0% | 1.0% | 10.5% |
| `http-large-ejson-seq` | 832.0 | 74.6% | 0.6% | 19.1% | 24.3% | 0.0% | 25.8% | 0.0% | 4.2% | 25.9% |
| `ws-cache-hit-seq` | 157.5 | 63.2% | 6.4% | 8.1% | 3.2% | 3.9% | 6.3% | 0.3% | 1.1% | 70.7% |
| `ws-cache-miss-seq` | 205.8 | 58.2% | 4.5% | 9.6% | 2.1% | 3.8% | 6.5% | 0.6% | 0.4% | 72.4% |
| `ws-void-burst` | 89.7 | 29.6% | 4.1% | 14.4% | 3.3% | 2.6% | 3.8% | 0.0% | 0.0% | 71.9% |
| `http-void-burst` | 52.8 | 83.4% | 2.0% | 1.6% | 1.9% | 0.0% | 27.0% | 1.5% | 24.1% | 41.9% |
| `ws-crud-concurrent` | 256.7 | 15.1% | 2.5% | 9.9% | 11.9% | 6.4% | 8.2% | 0.4% | 1.3% | 59.3% |
| `http-crud-concurrent` | 110.2 | 39.6% | 0.8% | 3.0% | 1.0% | 0.0% | 42.2% | 0.0% | 12.8% | 40.2% |

## Top CPU Hotspots by Scenario

### `ws-echo-seq` — WS Echo (Sequential)

- Server profile: 178.0 ms active (64.6% idle, 1,295 samples) -> `.benchmarks/profiles/2026-12-13-203808/ws-echo-seq.server.cpuprofile`
- Client profile: 164.3 ms active (64.5% idle, 1,208 samples) -> `.benchmarks/profiles/2026-12-13-203808/ws-echo-seq.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `writev` | `writev` | `node-runtime-other` | 28.1% | 28.1% |
| server | `(program)` | `(program)` | `node-runtime-other` | 8.6% | 8.6% |
| server | `send` | `typeferry-ts/node_modules/ws/lib/sender.js:354` | `transport-ws` | 4.9% | 40.1% |
| server | `nextTick` | `node:internal/process/task_queues:113` | `node-runtime-other` | 4.9% | 4.9% |
| server | `writevGeneric` | `node:internal/stream_base_commons:121` | `node-runtime-other` | 4.0% | 32.5% |
| client | `writev` | `writev` | `node-runtime-other` | 24.0% | 24.0% |
| client | `(program)` | `(program)` | `node-runtime-other` | 10.9% | 10.9% |
| client | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 4.6% | 8.6% |
| client | `runMicrotasks` | `runMicrotasks` | `node-runtime-other` | 4.5% | 65.2% |
| client | `(anonymous)` | `typeferry-ts/dist/client/client-socket.js:240` | `transport-ws` | 4.3% | 53.0% |

### `http-echo-seq` — HTTP Echo (Sequential)

- Server profile: 282.4 ms active (90.6% idle, 4,824 samples) -> `.benchmarks/profiles/2026-12-13-203808/http-echo-seq.server.cpuprofile`
- Client profile: 425.5 ms active (85.6% idle, 4,846 samples) -> `.benchmarks/profiles/2026-12-13-203808/http-echo-seq.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `(program)` | `(program)` | `node-runtime-other` | 15.7% | 15.7% |
| server | `writev` | `writev` | `node-runtime-other` | 12.2% | 12.2% |
| server | `parseTransport` | `typeferry-ts/dist/server/transports/node-hono-transport.js:503` | `transport-http` | 4.1% | 4.7% |
| server | `parserOnHeadersComplete` | `node:_http_common:77` | `transport-http` | 3.8% | 26.5% |
| server | `setTrackingProperties` | `typeferry-ts/dist/server/client-node.js:65` | `node-runtime-other` | 3.5% | 4.1% |
| client | `(program)` | `(program)` | `node-runtime-other` | 7.3% | 7.3% |
| client | `(garbage collector)` | `(garbage collector)` | `gc` | 4.0% | 4.0% |
| client | `runMicrotasks` | `runMicrotasks` | `node-runtime-other` | 2.4% | 55.9% |
| client | `wasm-function[20]` | `wasm://wasm/00034eea:1` | `node-runtime-other` | 2.3% | 13.3% |
| client | `parse` | `parse` | `ejson-decode` | 2.2% | 2.2% |

### `ws-crud-auth-seq` — WS Auth + Zod + Middleware CRUD (Sequential)

- Server profile: 200.8 ms active (63.6% idle, 1,207 samples) -> `.benchmarks/profiles/2026-12-13-203808/ws-crud-auth-seq.server.cpuprofile`
- Client profile: 179.8 ms active (62.9% idle, 1,071 samples) -> `.benchmarks/profiles/2026-12-13-203808/ws-crud-auth-seq.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `writev` | `writev` | `node-runtime-other` | 19.6% | 19.6% |
| server | `handleMessage` | `typeferry-ts/dist/server/transports/websocket-transport.js:163` | `transport-ws` | 6.6% | 32.7% |
| server | `(program)` | `(program)` | `node-runtime-other` | 6.0% | 6.0% |
| server | `runMicrotasks` | `runMicrotasks` | `node-runtime-other` | 4.3% | 52.8% |
| server | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 3.6% | 12.1% |
| client | `writev` | `writev` | `node-runtime-other` | 21.0% | 21.0% |
| client | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 7.0% | 12.4% |
| client | `(program)` | `(program)` | `node-runtime-other` | 6.6% | 6.6% |
| client | `handleMessage` | `typeferry-ts/dist/client/client-socket.js:266` | `transport-ws` | 4.9% | 12.7% |
| client | `runMicrotasks` | `runMicrotasks` | `node-runtime-other` | 4.2% | 65.2% |

### `http-crud-auth-seq` — HTTP Auth + Zod + Middleware CRUD (Sequential)

- Server profile: 360.0 ms active (88.8% idle, 5,102 samples) -> `.benchmarks/profiles/2026-12-13-203808/http-crud-auth-seq.server.cpuprofile`
- Client profile: 419.3 ms active (86.5% idle, 5,043 samples) -> `.benchmarks/profiles/2026-12-13-203808/http-crud-auth-seq.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `writev` | `writev` | `node-runtime-other` | 11.3% | 11.3% |
| server | `(program)` | `(program)` | `node-runtime-other` | 6.3% | 6.3% |
| server | `parseTransport` | `typeferry-ts/dist/server/transports/node-hono-transport.js:503` | `transport-http` | 3.6% | 4.0% |
| server | `setTrackingProperties` | `typeferry-ts/dist/server/client-node.js:65` | `node-runtime-other` | 2.9% | 3.2% |
| server | `verifyAccessToken` | `typeferry-ts/dist/auth/server/jwt-utils.js:95` | `auth-and-context` | 2.9% | 13.0% |
| client | `(garbage collector)` | `(garbage collector)` | `gc` | 9.1% | 9.1% |
| client | `(program)` | `(program)` | `node-runtime-other` | 6.7% | 6.7% |
| client | `onHeaders` | `node:internal/deps/undici/undici:13883` | `transport-http` | 2.7% | 4.8% |
| client | `wasm-function[20]` | `wasm://wasm/00034eea:1` | `node-runtime-other` | 2.7% | 15.2% |
| client | `set TextDecoder` | `set TextDecoder` | `node-runtime-other` | 2.3% | 2.3% |

### `ws-large-ejson-seq` — WS Large Nested EJSON (Sequential)

- Server profile: 258.6 ms active (66.3% idle, 1,320 samples) -> `.benchmarks/profiles/2026-12-13-203808/ws-large-ejson-seq.server.cpuprofile`
- Client profile: 221.7 ms active (69.0% idle, 1,290 samples) -> `.benchmarks/profiles/2026-12-13-203808/ws-large-ejson-seq.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `parse` | `typeferry-ts/dist/ejson/parse.js:5` | `ejson-decode` | 26.0% | 44.5% |
| server | `getData` | `typeferry-ts/node_modules/ws/lib/receiver.js:496` | `transport-ws` | 13.6% | 66.3% |
| server | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 8.1% | 22.6% |
| server | `_unmask` | `typeferry-ts/node_modules/ws/lib/buffer-util.js:63` | `transport-ws` | 6.7% | 6.7% |
| server | `writev` | `writev` | `node-runtime-other` | 6.0% | 6.0% |
| client | `parse` | `typeferry-ts/dist/ejson/parse.js:5` | `ejson-decode` | 26.6% | 51.8% |
| client | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 8.3% | 33.9% |
| client | `decodeBase64` | `typeferry-ts/dist/ejson/base64.js:61` | `ejson-decode` | 7.4% | 9.8% |
| client | `createFastTextFrame` | `node:internal/deps/undici/undici:14641` | `transport-http` | 6.2% | 6.2% |
| client | `fromJSONValue` | `typeferry-ts/dist/ejson/built-in-converters.js:41` | `ejson-decode` | 5.2% | 5.2% |

### `http-large-ejson-seq` — HTTP Large Nested EJSON (Sequential)

- Server profile: 563.6 ms active (83.2% idle, 4,956 samples) -> `.benchmarks/profiles/2026-12-13-203808/http-large-ejson-seq.server.cpuprofile`
- Client profile: 832.0 ms active (74.6% idle, 4,891 samples) -> `.benchmarks/profiles/2026-12-13-203808/http-large-ejson-seq.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `parseTransport` | `typeferry-ts/dist/server/transports/node-hono-transport.js:503` | `transport-http` | 22.3% | 33.6% |
| server | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 11.7% | 29.2% |
| server | `writev` | `writev` | `node-runtime-other` | 8.4% | 8.4% |
| server | `(program)` | `(program)` | `node-runtime-other` | 4.2% | 4.2% |
| server | `fromJSONValue` | `typeferry-ts/dist/ejson/built-in-converters.js:41` | `ejson-decode` | 2.6% | 2.6% |
| client | `decode` | `typeferry-ts/dist/utils/presentation.js:24` | `ejson-decode` | 15.4% | 24.9% |
| client | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 6.5% | 20.2% |
| client | `(garbage collector)` | `(garbage collector)` | `gc` | 4.2% | 4.2% |
| client | `decodeBase64` | `typeferry-ts/dist/ejson/base64.js:61` | `ejson-decode` | 2.6% | 4.0% |
| client | `onHeaders` | `node:internal/deps/undici/undici:13883` | `transport-http` | 1.9% | 3.3% |

### `ws-cache-hit-seq` — WS Anonymous Cache Hit (Sequential)

- Server profile: 155.8 ms active (68.2% idle, 1,231 samples) -> `.benchmarks/profiles/2026-12-13-203808/ws-cache-hit-seq.server.cpuprofile`
- Client profile: 157.5 ms active (63.2% idle, 1,133 samples) -> `.benchmarks/profiles/2026-12-13-203808/ws-cache-hit-seq.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `writev` | `writev` | `node-runtime-other` | 33.7% | 33.7% |
| server | `(program)` | `(program)` | `node-runtime-other` | 10.9% | 10.9% |
| server | `parse` | `typeferry-ts/dist/ejson/parse.js:5` | `ejson-decode` | 6.3% | 6.3% |
| server | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 4.7% | 12.7% |
| server | `now` | `now` | `node-runtime-other` | 3.2% | 3.2% |
| client | `writev` | `writev` | `node-runtime-other` | 35.0% | 35.0% |
| client | `(program)` | `(program)` | `node-runtime-other` | 9.9% | 9.9% |
| client | `createFastTextFrame` | `node:internal/deps/undici/undici:14641` | `transport-http` | 3.6% | 3.6% |
| client | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 3.5% | 8.1% |
| client | `(anonymous)` | `typeferry-ts/dist/client/client-socket.js:240` | `transport-ws` | 2.6% | 64.6% |

### `ws-cache-miss-seq` — WS Anonymous Cache Miss (Sequential)

- Server profile: 171.7 ms active (68.7% idle, 1,248 samples) -> `.benchmarks/profiles/2026-12-13-203808/ws-cache-miss-seq.server.cpuprofile`
- Client profile: 205.8 ms active (58.2% idle, 1,183 samples) -> `.benchmarks/profiles/2026-12-13-203808/ws-cache-miss-seq.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `storeMemoizedEntry` | `typeferry-ts/dist/server/method.js:18` | `method-cache` | 26.7% | 26.7% |
| server | `(anonymous)` | `typeferry-ts/dist/server/method.js:37` | `middleware-and-dispatch` | 18.8% | 50.3% |
| server | `writev` | `writev` | `node-runtime-other` | 10.5% | 10.5% |
| server | `(program)` | `(program)` | `node-runtime-other` | 8.5% | 8.5% |
| server | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 4.5% | 7.7% |
| client | `writev` | `writev` | `node-runtime-other` | 30.9% | 30.9% |
| client | `(program)` | `(program)` | `node-runtime-other` | 7.0% | 7.0% |
| client | `executeSingleOperation` | `scripts/benchmarks/client-worker.ts:92` | `node-runtime-other` | 4.8% | 74.2% |
| client | `insert` | `node:internal/timers:387` | `node-runtime-other` | 4.8% | 5.0% |
| client | `createFastTextFrame` | `node:internal/deps/undici/undici:14641` | `transport-http` | 3.5% | 3.7% |

### `ws-void-burst` — WS Fire-and-Forget Void Burst

- Server profile: 57.8 ms active (66.4% idle, 356 samples) -> `.benchmarks/profiles/2026-12-13-203808/ws-void-burst.server.cpuprofile`
- Client profile: 89.7 ms active (29.6% idle, 302 samples) -> `.benchmarks/profiles/2026-12-13-203808/ws-void-burst.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `writev` | `writev` | `node-runtime-other` | 17.5% | 17.5% |
| server | `parse` | `typeferry-ts/dist/ejson/parse.js:5` | `ejson-decode` | 16.5% | 18.2% |
| server | `runMicrotasks` | `runMicrotasks` | `node-runtime-other` | 12.3% | 40.3% |
| server | `(program)` | `(program)` | `node-runtime-other` | 8.2% | 8.2% |
| server | `utf8Slice` | `utf8Slice` | `node-runtime-other` | 3.9% | 3.9% |
| client | `writev` | `writev` | `node-runtime-other` | 51.9% | 51.9% |
| client | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 4.3% | 13.5% |
| client | `void` | `typeferry-ts/dist/client/client.js:254` | `client-dispatch` | 3.5% | 79.0% |
| client | `parse` | `typeferry-ts/dist/ejson/parse.js:5` | `ejson-decode` | 3.3% | 3.3% |
| client | `FastBuffer` | `node:internal/buffer:960` | `node-runtime-other` | 3.0% | 3.0% |

### `http-void-burst` — HTTP Fire-and-Forget Void Burst

- Server profile: 36.1 ms active (90.8% idle, 624 samples) -> `.benchmarks/profiles/2026-12-13-203808/http-void-burst.server.cpuprofile`
- Client profile: 52.8 ms active (83.4% idle, 524 samples) -> `.benchmarks/profiles/2026-12-13-203808/http-void-burst.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `writev` | `writev` | `node-runtime-other` | 26.7% | 26.7% |
| server | `(program)` | `(program)` | `node-runtime-other` | 12.9% | 12.9% |
| server | `setTrackingProperties` | `typeferry-ts/dist/server/client-node.js:65` | `node-runtime-other` | 10.6% | 10.6% |
| server | `_addHeaderLine` | `node:_http_incoming:405` | `transport-http` | 9.5% | 9.5% |
| server | `parseTransport` | `typeferry-ts/dist/server/transports/node-hono-transport.js:503` | `transport-http` | 6.6% | 9.1% |
| client | `(garbage collector)` | `(garbage collector)` | `gc` | 24.1% | 24.1% |
| client | `(program)` | `(program)` | `node-runtime-other` | 8.0% | 8.0% |
| client | `set filename` | `set filename` | `node-runtime-other` | 3.7% | 3.7% |
| client | `writev` | `writev` | `node-runtime-other` | 3.1% | 3.1% |
| client | `request` | `typeferry-ts/dist/client/client-http.js:63` | `transport-http` | 3.0% | 25.3% |

### `ws-crud-concurrent` — WS Auth + Zod + Middleware CRUD (16 Clients x 4 In-Flight)

- Server profile: 278.6 ms active (23.2% idle, 514 samples) -> `.benchmarks/profiles/2026-12-13-203808/ws-crud-concurrent.server.cpuprofile`
- Client profile: 256.7 ms active (15.1% idle, 449 samples) -> `.benchmarks/profiles/2026-12-13-203808/ws-crud-concurrent.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `writev` | `writev` | `node-runtime-other` | 41.1% | 41.1% |
| server | `parse` | `typeferry-ts/dist/ejson/parse.js:5` | `ejson-decode` | 7.3% | 8.3% |
| server | `(program)` | `(program)` | `node-runtime-other` | 4.3% | 4.3% |
| server | `getData` | `typeferry-ts/node_modules/ws/lib/receiver.js:496` | `transport-ws` | 3.5% | 26.7% |
| server | `server.addMethod.protected` | `scripts/benchmarks/server-worker.ts:214` | `handler-work` | 2.9% | 2.9% |
| client | `writev` | `writev` | `node-runtime-other` | 39.1% | 39.1% |
| client | `parse` | `typeferry-ts/dist/ejson/parse.js:5` | `ejson-decode` | 10.3% | 11.6% |
| client | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 4.4% | 9.5% |
| client | `(program)` | `(program)` | `node-runtime-other` | 3.4% | 3.4% |
| client | `createFastTextFrame` | `node:internal/deps/undici/undici:14641` | `transport-http` | 2.9% | 3.1% |

### `http-crud-concurrent` — HTTP Auth + Zod + Middleware CRUD (16 Concurrent Workers)

- Server profile: 67.5 ms active (73.6% idle, 348 samples) -> `.benchmarks/profiles/2026-12-13-203808/http-crud-concurrent.server.cpuprofile`
- Client profile: 110.2 ms active (39.6% idle, 261 samples) -> `.benchmarks/profiles/2026-12-13-203808/http-crud-concurrent.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `writev` | `writev` | `node-runtime-other` | 11.3% | 11.3% |
| server | `(program)` | `(program)` | `node-runtime-other` | 10.2% | 10.2% |
| server | `parseTransport` | `typeferry-ts/dist/server/transports/node-hono-transport.js:503` | `transport-http` | 8.1% | 9.6% |
| server | `setHeader` | `node:_http_outgoing:680` | `transport-http` | 4.7% | 4.7% |
| server | `_addHeaderLine` | `node:_http_incoming:405` | `transport-http` | 4.1% | 4.1% |
| client | `(garbage collector)` | `(garbage collector)` | `gc` | 12.8% | 12.8% |
| client | `writev` | `writev` | `node-runtime-other` | 8.4% | 8.4% |
| client | `runMicrotasks` | `runMicrotasks` | `node-runtime-other` | 4.2% | 71.1% |
| client | `createReadableStreamState` | `node:internal/webstreams/readablestream:1388` | `node-runtime-other` | 4.0% | 4.0% |
| client | `onHeaders` | `node:internal/deps/undici/undici:13883` | `transport-http` | 3.3% | 5.5% |

## Reproducibility

```sh
# Quick local feedback loop (~10-20s, writes to .benchmarks/latest/)
just bench-ts-quick

# Full reference run (writes dated Markdown + JSON under docs/benchmarks/)
just bench-ts

# Compare a new JSON snapshot against this baseline
just bench-compare docs/benchmarks/2026-12-13-ts-method-call-baseline.json <candidate.json>
```
