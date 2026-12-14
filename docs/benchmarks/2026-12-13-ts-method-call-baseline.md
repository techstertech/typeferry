# TypeFerry TypeScript Method Call Benchmark & CPU Profile Report (2026-12-13)

Reference baseline measuring end-to-end TypeScript client + server (`typeferry-ts`) method call throughput, latency percentiles, isolated server micro-phase costs, and separate-process V8 CPU phase profiles.

## Run Metadata

| Field | Value |
| --- | --- |
| Date | `2026-12-13` (`2026-12-14T00:17:05.428Z`) |
| Mode | `full` |
| Git Commit | `044ea77` (dirty) |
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

- Peak measured throughput: **ws-void-burst** at **122,325 calls/s** (p50 0.25 ms); lowest throughput: **http-large-ejson-seq** at **235 calls/s** (p50 4.49 ms).
- Sequential echo: WebSocket achieved **44.65x** HTTP throughput (16,746 vs 375 calls/s); server top CPU phases — WS: node-runtime-other (43.7%), ejson-encode (20.5%), transport-ws (14.5%); HTTP: transport-http (55.8%), node-runtime-other (32.5%), ejson-decode (4.9%).
- Authenticated Zod CRUD: WebSocket achieved **38.67x** sequential HTTP throughput (13,722 vs 355 calls/s) because WS authenticates once at handshake while HTTP verifies JWT and builds a ClientNode on every POST.
- Concurrent CRUD scaling: WS (16x4=64 in-flight) reached **63,704 calls/s** (p99 1.90 ms); HTTP (16 workers) reached **10,422 calls/s** (p99 6.03 ms).
- Anonymous method cache: **1.02x** throughput on cache hits vs misses (17,513 vs 17,157 calls/s); server `method-cache` self CPU: 0.0% (hit) vs 15.3% (miss).
- Large ~19 KB EJSON payload: EJSON encode+decode accounted for **77.8%** of active server CPU and **93.7%** of active client CPU on WS (883 calls/s WS vs 235 calls/s HTTP).
- Note: Server and client ran in separate Node.js processes with 100 µs V8 CPU sampling profiles captured in a dedicated second pass after unprofiled throughput/latency measurement.
- Note: http-void-burst passes an AbortController signal so client.void() awaits HTTP POST completion instead of resolving before the fetch completes.

## Scenario Throughput & Latency Summary

| Scenario | Transport | Conc. | Calls | Throughput (calls/s) | p50 (ms) | p95 (ms) | p99 (ms) | max (ms) | Errors | Req / Res (B) | Server CPU (ms/1k) | Client CPU (ms/1k) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: |
| `ws-echo-seq` | WS | 1 | 5,000 | **16,746** | 0.06 | 0.09 | 0.12 | 0.66 | 0 | 111 / 104 | 32.16 | 43.13 |
| `http-echo-seq` | HTTP | 1 | 1,500 | **375** | 2.65 | 3.64 | 4.57 | 10.73 | 0 | 111 / 104 | 916.61 | 952.08 |
| `ws-crud-auth-seq` | WS | 1 | 5,000 | **13,722** | 0.07 | 0.10 | 0.13 | 2.55 | 0 | 197 / 222 | 41.12 | 50.74 |
| `http-crud-auth-seq` | HTTP | 1 | 1,500 | **355** | 2.82 | 3.89 | 4.94 | 12.30 | 0 | 197 / 222 | 908.31 | 884.59 |
| `ws-large-ejson-seq` | WS | 1 | 1,000 | **883** | 1.12 | 1.24 | 1.31 | 1.71 | 0 | 19954 / 19956 | 574.96 | 541.23 |
| `http-large-ejson-seq` | HTTP | 1 | 1,000 | **235** | 4.49 | 5.47 | 6.05 | 6.64 | 0 | 19954 / 19956 | 1527.31 | 1680.85 |
| `ws-cache-hit-seq` | WS | 1 | 5,000 | **17,513** | 0.06 | 0.08 | 0.10 | 0.62 | 0 | 128 / 118 | 28.28 | 32.74 |
| `ws-cache-miss-seq` | WS | 1 | 5,000 | **17,157** | 0.05 | 0.08 | 0.12 | 1.52 | 0 | 126 / 116 | 38.21 | 27.00 |
| `ws-void-burst` | WS | 32 | 12,800 | **122,325** | 0.25 | 0.35 | 0.43 | 0.50 | 0 | 115 / 0 | 7.78 | 8.04 |
| `http-void-burst` | HTTP | 8 | 1,500 | **4,187** | 2.05 | 2.38 | 3.98 | 5.24 | 0 | 117 / 0 | 182.30 | 142.23 |
| `ws-crud-concurrent` | WS | 64 | 12,800 | **63,704** | 0.98 | 1.53 | 1.90 | 3.90 | 0 | 197 / 222 | 17.28 | 18.20 |
| `http-crud-concurrent` | HTTP | 16 | 1,500 | **10,422** | 1.39 | 2.36 | 6.03 | 6.73 | 0 | 197 / 222 | 109.38 | 124.31 |

## Isolated Server Micro-Phase Costs

Single-process server microbenchmarks isolating individual pipeline phases without socket/HTTP I/O:

| Micro-Phase | Iterations | Mean (µs/op) | Throughput (ops/s) | Payload (B) |
| --- | ---: | ---: | ---: | ---: |
| EJSON.stringify (small echo) (`ejson.encode.small`) | 50,000 | 0.73 | 1,367,175 | 24 |
| EJSON.parse (small echo) (`ejson.decode.small`) | 50,000 | 0.56 | 1,780,635 | 24 |
| EJSON.stringify (CRUD payload) (`ejson.encode.crud`) | 25,000 | 1.61 | 619,335 | 103 |
| EJSON.parse (CRUD payload) (`ejson.decode.crud`) | 25,000 | 1.43 | 701,476 | 103 |
| EJSON.stringify (large nested EJSON) (`ejson.encode.large`) | 1,500 | 194.69 | 5,136 | 19858 |
| EJSON.parse (large nested EJSON) (`ejson.decode.large`) | 1,500 | 233.21 | 4,288 | 19858 |
| JWT verifyAccessToken (HS256) (`auth.verifyAccessToken`) | 25,000 | 3.27 | 306,183 | 200 |
| Zod crudSchema.safeParse (`schema.zodSafeParse`) | 25,000 | 0.31 | 3,215,038 | 103 |
| Method.runMiddleware (2 interceptors) (`method.middlewareChain`) | 15,000 | 0.54 | 1,866,000 | 103 |
| Server.invoke (CRUD auth+schema+middleware) (`method.invokeDirect`) | 15,000 | 1.90 | 525,225 | 103 |

## Server CPU Phase Breakdown (Active Self %)

Percentages are normalized against active (non-idle) V8 CPU samples so event-loop I/O wait does not obscure execution bottlenecks.

| Scenario | Active ms | Idle % | transport-ws | transport-http | ejson-decode | ejson-encode | auth-and-context | schema-validation | middleware-and-dispatch | method-cache | telemetry-and-events | handler-work | gc | node-runtime-other |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `ws-echo-seq` | 204.9 | 64.4% | 14.5% | 0.6% | 14.2% | 20.5% | 0.0% | 0.0% | 4.7% | 0.0% | 0.4% | 0.0% | 1.5% | 43.7% |
| `http-echo-seq` | 693.8 | 82.6% | 0.0% | 55.8% | 4.9% | 2.3% | 1.0% | 0.0% | 1.2% | 0.0% | 0.2% | 0.3% | 1.9% | 32.5% |
| `ws-crud-auth-seq` | 247.7 | 64.7% | 13.0% | 0.2% | 21.8% | 17.2% | 0.0% | 2.3% | 6.7% | 0.0% | 0.0% | 1.8% | 1.2% | 35.9% |
| `http-crud-auth-seq` | 851.8 | 79.9% | 0.0% | 48.3% | 4.1% | 3.6% | 4.0% | 0.6% | 1.3% | 0.0% | 0.1% | 0.9% | 4.6% | 32.5% |
| `ws-large-ejson-seq` | 726.4 | 58.4% | 16.7% | 0.1% | 32.0% | 45.8% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.1% | 0.5% | 4.8% |
| `http-large-ejson-seq` | 1142.9 | 73.5% | 0.0% | 20.1% | 29.2% | 39.0% | 0.3% | 0.0% | 0.4% | 0.0% | 0.2% | 0.0% | 1.1% | 9.7% |
| `ws-cache-hit-seq` | 209.9 | 64.9% | 9.4% | 1.4% | 22.0% | 20.0% | 0.0% | 0.0% | 7.0% | 0.0% | 0.0% | 0.0% | 0.1% | 40.1% |
| `ws-cache-miss-seq` | 252.0 | 61.2% | 3.5% | 0.2% | 21.4% | 13.1% | 0.0% | 0.0% | 12.8% | 15.3% | 0.0% | 0.2% | 1.5% | 31.8% |
| `ws-void-burst` | 90.7 | 63.1% | 7.4% | 0.5% | 30.0% | 5.4% | 0.0% | 0.0% | 11.8% | 0.0% | 0.2% | 0.0% | 0.0% | 44.7% |
| `http-void-burst` | 123.3 | 70.5% | 0.0% | 46.2% | 5.0% | 2.5% | 0.0% | 0.0% | 0.1% | 0.0% | 0.7% | 0.5% | 6.0% | 39.0% |
| `ws-crud-concurrent` | 365.6 | 21.2% | 3.8% | 0.5% | 19.8% | 25.0% | 0.0% | 2.2% | 3.3% | 0.0% | 0.0% | 3.6% | 0.6% | 41.2% |
| `http-crud-concurrent` | 178.6 | 37.8% | 0.0% | 47.5% | 2.3% | 5.1% | 4.0% | 0.7% | 0.8% | 0.0% | 0.3% | 1.8% | 2.2% | 35.4% |

## Server CPU Phase Breakdown (Active Inclusive %)

Inclusive percentages show the share of active server CPU samples where each phase appears anywhere on the call stack (non-additive across nested callers):

| Scenario | transport-ws | transport-http | ejson-decode | ejson-encode | auth-and-context | schema-validation | middleware-and-dispatch | method-cache | telemetry-and-events | handler-work |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `ws-echo-seq` | 79.2% | 19.4% | 17.2% | 20.5% | 0.0% | 0.0% | 11.0% | 0.0% | 0.6% | 0.0% |
| `http-echo-seq` | 0.0% | 86.8% | 4.9% | 2.3% | 5.7% | 0.0% | 2.1% | 0.0% | 0.2% | 0.3% |
| `ws-crud-auth-seq` | 78.9% | 13.6% | 24.5% | 17.2% | 0.0% | 2.4% | 15.8% | 0.0% | 0.0% | 1.8% |
| `http-crud-auth-seq` | 0.0% | 85.7% | 4.6% | 3.6% | 11.9% | 0.9% | 3.9% | 0.0% | 0.2% | 8.4% |
| `ws-large-ejson-seq` | 97.0% | 1.8% | 32.0% | 45.8% | 0.0% | 0.0% | 0.2% | 0.0% | 0.0% | 0.1% |
| `http-large-ejson-seq` | 0.0% | 95.7% | 29.3% | 39.0% | 1.2% | 0.0% | 0.6% | 0.0% | 0.2% | 0.0% |
| `ws-cache-hit-seq` | 73.5% | 20.0% | 25.9% | 20.0% | 0.0% | 0.0% | 21.2% | 0.0% | 0.0% | 0.0% |
| `ws-cache-miss-seq` | 55.9% | 16.5% | 24.8% | 13.1% | 0.0% | 0.0% | 40.5% | 15.3% | 0.0% | 0.2% |
| `ws-void-burst` | 79.4% | 15.3% | 35.5% | 5.4% | 0.0% | 0.0% | 18.5% | 0.0% | 0.2% | 0.0% |
| `http-void-burst` | 0.0% | 77.8% | 5.0% | 2.5% | 4.6% | 0.0% | 2.7% | 0.0% | 0.7% | 0.5% |
| `ws-crud-concurrent` | 90.5% | 31.2% | 21.5% | 25.0% | 0.0% | 2.5% | 12.3% | 0.0% | 0.0% | 3.6% |
| `http-crud-concurrent` | 0.0% | 83.5% | 3.3% | 5.1% | 13.2% | 0.7% | 5.4% | 0.0% | 0.3% | 10.1% |

## Client CPU Phase Breakdown (Active Self %)

| Scenario | Active ms | Idle % | client-dispatch | ejson-encode | ejson-decode | transport-ws | transport-http | events-and-promises | gc | node-runtime-other |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `ws-echo-seq` | 207.3 | 60.8% | 1.8% | 20.0% | 14.6% | 8.6% | 4.6% | 0.2% | 1.6% | 48.6% |
| `http-echo-seq` | 794.6 | 79.8% | 0.9% | 3.5% | 6.5% | 0.3% | 37.6% | 0.5% | 4.4% | 46.3% |
| `ws-crud-auth-seq` | 217.2 | 66.1% | 2.4% | 14.5% | 31.9% | 8.2% | 3.5% | 0.5% | 0.8% | 38.2% |
| `http-crud-auth-seq` | 798.8 | 80.6% | 0.7% | 5.4% | 7.6% | 0.2% | 40.1% | 0.1% | 5.0% | 40.8% |
| `ws-large-ejson-seq` | 675.5 | 59.8% | 0.0% | 50.9% | 42.8% | 0.1% | 2.2% | 0.0% | 0.4% | 3.6% |
| `http-large-ejson-seq` | 1293.0 | 69.5% | 0.3% | 29.2% | 46.6% | 0.2% | 9.7% | 0.0% | 2.4% | 11.6% |
| `ws-cache-hit-seq` | 212.6 | 61.1% | 2.7% | 16.5% | 22.7% | 4.8% | 7.7% | 0.2% | 0.0% | 45.5% |
| `ws-cache-miss-seq` | 197.1 | 66.8% | 4.9% | 17.2% | 21.6% | 6.5% | 3.6% | 0.0% | 0.5% | 45.7% |
| `ws-void-burst` | 142.2 | 23.7% | 0.5% | 25.6% | 10.6% | 1.1% | 3.9% | 1.1% | 0.8% | 56.3% |
| `http-void-burst` | 55.8 | 83.7% | 1.7% | 5.5% | 1.6% | 0.0% | 22.0% | 1.9% | 20.5% | 46.6% |
| `ws-crud-concurrent` | 358.7 | 6.3% | 2.3% | 17.0% | 25.2% | 5.0% | 5.3% | 0.0% | 0.8% | 44.5% |
| `http-crud-concurrent` | 164.0 | 18.6% | 0.0% | 6.7% | 10.9% | 0.0% | 38.7% | 0.0% | 8.6% | 35.2% |

## Top CPU Hotspots by Scenario

### `ws-echo-seq` — WS Echo (Sequential)

- Server profile: 204.9 ms active (64.4% idle, 1,257 samples) -> `.benchmarks/profiles/2026-12-13-201705/ws-echo-seq.server.cpuprofile`
- Client profile: 207.3 ms active (60.8% idle, 1,218 samples) -> `.benchmarks/profiles/2026-12-13-201705/ws-echo-seq.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `writev` | `writev` | `node-runtime-other` | 16.6% | 16.6% |
| server | `defineOwnProperty` | `typeferry-ts/dist/ejson/utils.js:14` | `ejson-decode` | 12.6% | 12.6% |
| server | `(program)` | `(program)` | `node-runtime-other` | 8.3% | 8.3% |
| server | `handleMessage` | `typeferry-ts/dist/server/transports/websocket-transport.js:163` | `transport-ws` | 6.3% | 31.8% |
| server | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 4.5% | 19.3% |
| client | `defineOwnProperty` | `typeferry-ts/dist/ejson/utils.js:14` | `ejson-decode` | 15.2% | 15.2% |
| client | `writev` | `writev` | `node-runtime-other` | 11.4% | 11.4% |
| client | `(program)` | `(program)` | `node-runtime-other` | 8.7% | 8.7% |
| client | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 3.8% | 20.0% |
| client | `(anonymous)` | `typeferry-ts/dist/client/client-socket.js:240` | `transport-ws` | 2.8% | 46.1% |

### `http-echo-seq` — HTTP Echo (Sequential)

- Server profile: 693.8 ms active (82.6% idle, 6,202 samples) -> `.benchmarks/profiles/2026-12-13-201705/http-echo-seq.server.cpuprofile`
- Client profile: 794.6 ms active (79.8% idle, 6,182 samples) -> `.benchmarks/profiles/2026-12-13-201705/http-echo-seq.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `writev` | `writev` | `node-runtime-other` | 7.1% | 7.1% |
| server | `(program)` | `(program)` | `node-runtime-other` | 5.7% | 5.7% |
| server | `append` | `node:internal/deps/undici/undici:11210` | `transport-http` | 2.6% | 2.6% |
| server | `runMicrotasks` | `runMicrotasks` | `node-runtime-other` | 2.4% | 49.8% |
| server | `(garbage collector)` | `(garbage collector)` | `gc` | 1.9% | 1.9% |
| client | `(program)` | `(program)` | `node-runtime-other` | 5.4% | 5.4% |
| client | `(garbage collector)` | `(garbage collector)` | `gc` | 4.4% | 4.4% |
| client | `onHeaders` | `node:internal/deps/undici/undici:13883` | `transport-http` | 2.4% | 6.3% |
| client | `runMicrotasks` | `runMicrotasks` | `node-runtime-other` | 2.3% | 56.5% |
| client | `decode` | `typeferry-ts/dist/utils/presentation.js:24` | `ejson-decode` | 2.2% | 5.2% |

### `ws-crud-auth-seq` — WS Auth + Zod + Middleware CRUD (Sequential)

- Server profile: 247.7 ms active (64.7% idle, 1,453 samples) -> `.benchmarks/profiles/2026-12-13-201705/ws-crud-auth-seq.server.cpuprofile`
- Client profile: 217.2 ms active (66.1% idle, 1,420 samples) -> `.benchmarks/profiles/2026-12-13-201705/ws-crud-auth-seq.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `defineOwnProperty` | `typeferry-ts/dist/ejson/utils.js:14` | `ejson-decode` | 17.6% | 17.6% |
| server | `writev` | `writev` | `node-runtime-other` | 11.2% | 11.2% |
| server | `(program)` | `(program)` | `node-runtime-other` | 9.3% | 9.3% |
| server | `handleMessage` | `typeferry-ts/dist/server/transports/websocket-transport.js:163` | `transport-ws` | 5.5% | 40.8% |
| server | `internalClone` | `typeferry-ts/dist/ejson/clone.js:59` | `ejson-encode` | 2.7% | 27.0% |
| client | `defineOwnProperty` | `typeferry-ts/dist/ejson/utils.js:14` | `ejson-encode` | 20.8% | 20.8% |
| client | `writev` | `writev` | `node-runtime-other` | 11.3% | 11.3% |
| client | `(program)` | `(program)` | `node-runtime-other` | 6.9% | 6.9% |
| client | `handleRpcResponse` | `typeferry-ts/dist/client/client-socket.js:289` | `transport-ws` | 3.8% | 4.9% |
| client | `handleMessage` | `typeferry-ts/dist/client/client-socket.js:266` | `transport-ws` | 2.4% | 37.0% |

### `http-crud-auth-seq` — HTTP Auth + Zod + Middleware CRUD (Sequential)

- Server profile: 851.8 ms active (79.9% idle, 6,474 samples) -> `.benchmarks/profiles/2026-12-13-201705/http-crud-auth-seq.server.cpuprofile`
- Client profile: 798.8 ms active (80.6% idle, 6,277 samples) -> `.benchmarks/profiles/2026-12-13-201705/http-crud-auth-seq.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `writev` | `writev` | `node-runtime-other` | 8.1% | 8.1% |
| server | `(garbage collector)` | `(garbage collector)` | `gc` | 4.6% | 4.6% |
| server | `(program)` | `(program)` | `node-runtime-other` | 3.7% | 3.7% |
| server | `runMicrotasks` | `runMicrotasks` | `node-runtime-other` | 2.5% | 56.8% |
| server | `init` | `init` | `node-runtime-other` | 2.5% | 2.5% |
| client | `(program)` | `(program)` | `node-runtime-other` | 6.5% | 6.5% |
| client | `(garbage collector)` | `(garbage collector)` | `gc` | 5.0% | 5.0% |
| client | `onHeaders` | `node:internal/deps/undici/undici:13883` | `transport-http` | 3.1% | 5.5% |
| client | `defineOwnProperty` | `typeferry-ts/dist/ejson/utils.js:14` | `ejson-decode` | 2.3% | 2.3% |
| client | `wasm-function[20]` | `wasm://wasm/00034eea:1` | `node-runtime-other` | 2.2% | 17.4% |

### `ws-large-ejson-seq` — WS Large Nested EJSON (Sequential)

- Server profile: 726.4 ms active (58.4% idle, 2,432 samples) -> `.benchmarks/profiles/2026-12-13-201705/ws-large-ejson-seq.server.cpuprofile`
- Client profile: 675.5 ms active (59.8% idle, 2,337 samples) -> `.benchmarks/profiles/2026-12-13-201705/ws-large-ejson-seq.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `defineOwnProperty` | `typeferry-ts/dist/ejson/utils.js:14` | `ejson-encode` | 39.3% | 39.3% |
| server | `getData` | `typeferry-ts/node_modules/ws/lib/receiver.js:496` | `transport-ws` | 16.5% | 48.8% |
| server | `parse` | `typeferry-ts/dist/ejson/parse.js:7` | `ejson-decode` | 6.1% | 32.0% |
| server | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 4.2% | 45.6% |
| server | `newBinary` | `typeferry-ts/dist/ejson/utils.js:43` | `ejson-encode` | 3.1% | 3.1% |
| client | `defineOwnProperty` | `typeferry-ts/dist/ejson/utils.js:14` | `ejson-encode` | 40.3% | 40.3% |
| client | `parse` | `typeferry-ts/dist/ejson/parse.js:7` | `ejson-decode` | 14.2% | 42.3% |
| client | `(anonymous)` | `typeferry-ts/dist/ejson/clone.js:49` | `ejson-decode` | 5.1% | 58.8% |
| client | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 3.4% | 50.9% |
| client | `newBinary` | `typeferry-ts/dist/ejson/utils.js:43` | `ejson-encode` | 3.0% | 3.0% |

### `http-large-ejson-seq` — HTTP Large Nested EJSON (Sequential)

- Server profile: 1142.9 ms active (73.5% idle, 5,908 samples) -> `.benchmarks/profiles/2026-12-13-201705/http-large-ejson-seq.server.cpuprofile`
- Client profile: 1293.0 ms active (69.5% idle, 5,875 samples) -> `.benchmarks/profiles/2026-12-13-201705/http-large-ejson-seq.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `defineOwnProperty` | `typeferry-ts/dist/ejson/utils.js:14` | `ejson-encode` | 27.9% | 27.9% |
| server | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 7.4% | 39.0% |
| server | `parseTransport` | `typeferry-ts/dist/server/transports/node-hono-transport.js:360` | `transport-http` | 4.9% | 33.8% |
| server | `newBinary` | `typeferry-ts/dist/ejson/utils.js:43` | `ejson-decode` | 3.1% | 3.1% |
| server | `cloneSpecialTypes` | `typeferry-ts/dist/ejson/clone.js:14` | `ejson-encode` | 2.1% | 4.0% |
| client | `defineOwnProperty` | `typeferry-ts/dist/ejson/utils.js:14` | `ejson-encode` | 31.2% | 31.2% |
| client | `decode` | `typeferry-ts/dist/utils/presentation.js:24` | `ejson-decode` | 6.8% | 46.1% |
| client | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 5.9% | 29.2% |
| client | `cloneSpecialTypes` | `typeferry-ts/dist/ejson/clone.js:14` | `ejson-decode` | 3.1% | 4.0% |
| client | `(anonymous)` | `typeferry-ts/dist/ejson/clone.js:49` | `ejson-decode` | 2.7% | 42.2% |

### `ws-cache-hit-seq` — WS Anonymous Cache Hit (Sequential)

- Server profile: 209.9 ms active (64.9% idle, 1,250 samples) -> `.benchmarks/profiles/2026-12-13-201705/ws-cache-hit-seq.server.cpuprofile`
- Client profile: 212.6 ms active (61.1% idle, 1,195 samples) -> `.benchmarks/profiles/2026-12-13-201705/ws-cache-hit-seq.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `defineOwnProperty` | `typeferry-ts/dist/ejson/utils.js:14` | `ejson-encode` | 19.2% | 19.2% |
| server | `writev` | `writev` | `node-runtime-other` | 15.6% | 15.6% |
| server | `(program)` | `(program)` | `node-runtime-other` | 8.3% | 8.3% |
| server | `parse` | `typeferry-ts/dist/ejson/parse.js:7` | `ejson-decode` | 5.9% | 20.4% |
| server | `(anonymous)` | `typeferry-ts/dist/server/method.js:37` | `middleware-and-dispatch` | 2.7% | 12.2% |
| client | `defineOwnProperty` | `typeferry-ts/dist/ejson/utils.js:14` | `ejson-decode` | 17.8% | 17.8% |
| client | `writev` | `writev` | `node-runtime-other` | 14.7% | 14.7% |
| client | `(program)` | `(program)` | `node-runtime-other` | 8.1% | 8.1% |
| client | `parse` | `typeferry-ts/dist/ejson/parse.js:7` | `ejson-decode` | 4.0% | 21.5% |
| client | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 2.9% | 15.1% |

### `ws-cache-miss-seq` — WS Anonymous Cache Miss (Sequential)

- Server profile: 252.0 ms active (61.2% idle, 1,208 samples) -> `.benchmarks/profiles/2026-12-13-201705/ws-cache-miss-seq.server.cpuprofile`
- Client profile: 197.1 ms active (66.8% idle, 1,194 samples) -> `.benchmarks/profiles/2026-12-13-201705/ws-cache-miss-seq.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `storeMemoizedEntry` | `typeferry-ts/dist/server/method.js:18` | `method-cache` | 15.3% | 15.3% |
| server | `writev` | `writev` | `node-runtime-other` | 14.3% | 14.3% |
| server | `defineOwnProperty` | `typeferry-ts/dist/ejson/utils.js:14` | `ejson-decode` | 11.9% | 11.9% |
| server | `(anonymous)` | `typeferry-ts/dist/server/method.js:37` | `middleware-and-dispatch` | 9.5% | 33.2% |
| server | `parse` | `typeferry-ts/dist/ejson/parse.js:7` | `ejson-decode` | 5.4% | 20.9% |
| client | `writev` | `writev` | `node-runtime-other` | 16.4% | 16.4% |
| client | `defineOwnProperty` | `typeferry-ts/dist/ejson/utils.js:14` | `ejson-decode` | 15.4% | 15.4% |
| client | `(program)` | `(program)` | `node-runtime-other` | 8.0% | 8.0% |
| client | `parse` | `typeferry-ts/dist/ejson/parse.js:7` | `ejson-decode` | 4.8% | 20.0% |
| client | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 4.0% | 15.8% |

### `ws-void-burst` — WS Fire-and-Forget Void Burst

- Server profile: 90.7 ms active (63.1% idle, 462 samples) -> `.benchmarks/profiles/2026-12-13-201705/ws-void-burst.server.cpuprofile`
- Client profile: 142.2 ms active (23.7% idle, 366 samples) -> `.benchmarks/profiles/2026-12-13-201705/ws-void-burst.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `defineOwnProperty` | `typeferry-ts/dist/ejson/utils.js:14` | `ejson-decode` | 17.6% | 17.6% |
| server | `(program)` | `(program)` | `node-runtime-other` | 13.0% | 13.0% |
| server | `writev` | `writev` | `node-runtime-other` | 12.5% | 12.5% |
| server | `parse` | `typeferry-ts/dist/ejson/parse.js:7` | `ejson-decode` | 10.5% | 30.0% |
| server | `AsyncContextFrame` | `node:internal/async_context_frame:67` | `middleware-and-dispatch` | 7.0% | 7.0% |
| client | `writev` | `writev` | `node-runtime-other` | 39.7% | 39.7% |
| client | `defineOwnProperty` | `typeferry-ts/dist/ejson/utils.js:14` | `ejson-decode` | 12.1% | 12.1% |
| client | `(program)` | `(program)` | `node-runtime-other` | 5.0% | 5.0% |
| client | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 4.0% | 23.3% |
| client | `encode` | `typeferry-ts/dist/utils/presentation.js:32` | `ejson-encode` | 2.3% | 25.6% |

### `http-void-burst` — HTTP Fire-and-Forget Void Burst

- Server profile: 123.3 ms active (70.5% idle, 590 samples) -> `.benchmarks/profiles/2026-12-13-201705/http-void-burst.server.cpuprofile`
- Client profile: 55.8 ms active (83.7% idle, 575 samples) -> `.benchmarks/profiles/2026-12-13-201705/http-void-burst.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `writev` | `writev` | `node-runtime-other` | 11.0% | 11.0% |
| server | `runMicrotasks` | `runMicrotasks` | `node-runtime-other` | 7.4% | 57.2% |
| server | `(program)` | `(program)` | `node-runtime-other` | 6.5% | 6.5% |
| server | `(garbage collector)` | `(garbage collector)` | `gc` | 6.0% | 6.0% |
| server | `parseTransport` | `typeferry-ts/dist/server/transports/node-hono-transport.js:360` | `transport-http` | 4.0% | 6.7% |
| client | `(garbage collector)` | `(garbage collector)` | `gc` | 20.5% | 20.5% |
| client | `(program)` | `(program)` | `node-runtime-other` | 7.8% | 7.8% |
| client | `createReadableStreamState` | `node:internal/webstreams/readablestream:1388` | `node-runtime-other` | 3.5% | 3.5% |
| client | `writev` | `writev` | `node-runtime-other` | 3.4% | 3.4% |
| client | `clearBuffer` | `node:internal/streams/writable:742` | `node-runtime-other` | 3.3% | 6.6% |

### `ws-crud-concurrent` — WS Auth + Zod + Middleware CRUD (16 Clients x 4 In-Flight)

- Server profile: 365.6 ms active (21.2% idle, 623 samples) -> `.benchmarks/profiles/2026-12-13-201705/ws-crud-concurrent.server.cpuprofile`
- Client profile: 358.7 ms active (6.3% idle, 525 samples) -> `.benchmarks/profiles/2026-12-13-201705/ws-crud-concurrent.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `writev` | `writev` | `node-runtime-other` | 28.5% | 28.5% |
| server | `defineOwnProperty` | `typeferry-ts/dist/ejson/utils.js:14` | `ejson-decode` | 18.2% | 18.2% |
| server | `parse` | `typeferry-ts/dist/ejson/parse.js:7` | `ejson-decode` | 5.4% | 19.5% |
| server | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 4.1% | 25.0% |
| server | `server.addMethod.protected` | `scripts/benchmarks/server-worker.ts:214` | `handler-work` | 2.7% | 2.7% |
| client | `writev` | `writev` | `node-runtime-other` | 32.6% | 32.6% |
| client | `defineOwnProperty` | `typeferry-ts/dist/ejson/utils.js:14` | `ejson-encode` | 14.8% | 14.8% |
| client | `parse` | `typeferry-ts/dist/ejson/parse.js:7` | `ejson-decode` | 5.6% | 24.2% |
| client | `stringify` | `typeferry-ts/dist/ejson/stringify.js:3` | `ejson-encode` | 3.8% | 16.5% |
| client | `FastBuffer` | `node:internal/buffer:960` | `node-runtime-other` | 2.3% | 2.3% |

### `http-crud-concurrent` — HTTP Auth + Zod + Middleware CRUD (16 Concurrent Workers)

- Server profile: 178.6 ms active (37.8% idle, 473 samples) -> `.benchmarks/profiles/2026-12-13-201705/http-crud-concurrent.server.cpuprofile`
- Client profile: 164.0 ms active (18.6% idle, 358 samples) -> `.benchmarks/profiles/2026-12-13-201705/http-crud-concurrent.client.cpuprofile`

| Role | Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | --- | ---: | ---: |
| server | `writev` | `writev` | `node-runtime-other` | 8.1% | 8.1% |
| server | `(program)` | `(program)` | `node-runtime-other` | 4.1% | 4.1% |
| server | `defineOwnProperty` | `typeferry-ts/dist/ejson/utils.js:14` | `ejson-encode` | 3.6% | 3.6% |
| server | `runMicrotasks` | `runMicrotasks` | `node-runtime-other` | 3.2% | 60.0% |
| server | `append` | `node:internal/deps/undici/undici:11210` | `transport-http` | 2.8% | 2.8% |
| client | `(garbage collector)` | `(garbage collector)` | `gc` | 8.6% | 8.6% |
| client | `writev` | `writev` | `node-runtime-other` | 5.1% | 5.1% |
| client | `defineOwnProperty` | `typeferry-ts/dist/ejson/utils.js:14` | `ejson-encode` | 4.6% | 4.6% |
| client | `onHeaders` | `node:internal/deps/undici/undici:13883` | `transport-http` | 4.2% | 5.8% |
| client | `(program)` | `(program)` | `node-runtime-other` | 3.9% | 3.9% |

## Reproducibility

```sh
# Quick local feedback loop (~10-20s, writes to .benchmarks/latest/)
just bench-ts-quick

# Full reference run (writes dated Markdown + JSON under docs/benchmarks/)
just bench-ts

# Compare a new JSON snapshot against this baseline
just bench-compare docs/benchmarks/2026-12-13-ts-method-call-baseline.json <candidate.json>
```
