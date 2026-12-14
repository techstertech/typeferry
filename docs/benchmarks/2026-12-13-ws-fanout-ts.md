# TypeFerry WebSocket Event Fan-Out Benchmark (2026-12-13)

Reference report measuring single-room WebSocket channel broadcast throughput, first-recipient and last-recipient completion latency across 50–500 subscribers, and isolated server CPU profiles for `Node.js v24.19.0 (typeferry-ts)`.

## Run Metadata

| Field | Value |
| --- | --- |
| Date | `2026-12-13` (`2026-12-14T01:12:20.489Z`) |
| Target | `ts` (`Node.js v24.19.0 (typeferry-ts)`) |
| Mode | `full` |
| Git Commit | `3a6e07b` (dirty) |
| Host | Mac Studio (Apple M3 Ultra) (28 cores) |
| Node.js | `v24.19.0` |

## Scenario Throughput & Completion Latency

| Scenario | Subs | Kind | Frame (B) | Broadcasts | Broadcasts/s | Deliveries/s | Wire MB/s | 1st p50 (ms) | Last p50 (ms) | Last p95 (ms) | Last p99 (ms) | Missed | Server CPU (ms) | Top Server Phases |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `ws-fanout-50-small` | 50 | small | 203 | 100 | 1,979 | **98,949** | 19.16 | 0.11 | 0.50 | 0.60 | 0.70 | 0 | 41.27 | transport-ws (26.5%), ejson-decode (25.6%), gc (9.0%) |
| `ws-fanout-50-medium` | 50 | medium | 1862 | 80 | 1,617 | **80,849** | 143.57 | 0.11 | 0.60 | 0.80 | 0.87 | 0 | 37.36 | transport-ws (5.3%), ejson-decode (9.8%), node-runtime-other (84.9%) |
| `ws-fanout-200-small` | 200 | small | 203 | 60 | 852 | **170,406** | 32.99 | 0.08 | 1.20 | 1.43 | 1.54 | 0 | 55.94 | transport-ws (9.4%), gc (4.5%), node-runtime-other (86.1%) |
| `ws-fanout-200-medium` | 200 | medium | 1862 | 50 | 579 | **115,873** | 205.76 | 0.11 | 1.73 | 2.01 | 2.19 | 0 | 45.98 | node-runtime-other (100.0%) |
| `ws-fanout-500-small` | 500 | small | 203 | 40 | 394 | **196,963** | 38.13 | 0.11 | 2.46 | 3.21 | 3.23 | 0 | 70.38 | node-runtime-other (100.0%) |
| `ws-fanout-500-medium` | 500 | medium | 1862 | 30 | 236 | **118,148** | 209.80 | 0.14 | 4.22 | 4.85 | 5.14 | 0 | 65.46 | transport-ws (10.0%), ejson-encode (0.8%), node-runtime-other (89.2%) |

## Top Server CPU Hotspots by Scenario

### `ws-fanout-50-small` — WS Fan-Out 50 Subscribers (Small)

- Server profile: 9.8 ms active (41.6% idle) -> `.benchmarks/profiles/fanout-ts-2026-12-13/ws-fanout-50-small.server.cpuprofile`

| Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | ---: | ---: |
| `send` | `typeferry-ts/node_modules/ws/lib/sender.js:354` | `transport-ws` | 18.8% | 42.7% |
| `parse` | `typeferry-ts/dist/ejson/parse.js:5` | `ejson-decode` | 16.7% | 16.7% |
| `writevGeneric` | `node:internal/stream_base_commons:121` | `node-runtime-other` | 9.4% | 14.5% |
| `(garbage collector)` | `(garbage collector)` | `gc` | 9.0% | 9.0% |
| `decode` | `typeferry-ts/dist/utils/presentation.js:24` | `ejson-decode` | 9.0% | 25.6% |

### `ws-fanout-50-medium` — WS Fan-Out 50 Subscribers (Medium EJSON)

- Server profile: 9.4 ms active (46.9% idle) -> `.benchmarks/profiles/fanout-ts-2026-12-13/ws-fanout-50-medium.server.cpuprofile`

| Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | ---: | ---: |
| `writev` | `writev` | `node-runtime-other` | 79.6% | 79.6% |
| `parse` | `typeferry-ts/dist/ejson/parse.js:5` | `ejson-decode` | 9.8% | 9.8% |
| `(anonymous)` | `typeferry-ts/dist/server/transports/websocket-transport.js:147` | `transport-ws` | 5.3% | 97.8% |
| `hasEventObservers` | `typeferry-ts/dist/server/server-channel.js:37` | `node-runtime-other` | 5.3% | 5.3% |

### `ws-fanout-200-small` — WS Fan-Out 200 Subscribers (Small)

- Server profile: 20.4 ms active (40.5% idle) -> `.benchmarks/profiles/fanout-ts-2026-12-13/ws-fanout-200-small.server.cpuprofile`

| Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | ---: | ---: |
| `writev` | `writev` | `node-runtime-other` | 79.0% | 79.0% |
| `sendWithinBackpressureLimit` | `typeferry-ts/dist/server/room-registry.js:8` | `transport-ws` | 4.5% | 89.2% |
| `writevGeneric` | `node:internal/stream_base_commons:121` | `node-runtime-other` | 4.5% | 83.5% |
| `(garbage collector)` | `(garbage collector)` | `gc` | 4.5% | 4.5% |
| `broadcast` | `typeferry-ts/dist/server/room-registry.js:101` | `transport-ws` | 2.4% | 87.1% |

### `ws-fanout-200-medium` — WS Fan-Out 200 Subscribers (Medium EJSON)

- Server profile: 12.6 ms active (62.1% idle) -> `.benchmarks/profiles/fanout-ts-2026-12-13/ws-fanout-200-medium.server.cpuprofile`

| Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | ---: | ---: |
| `writev` | `writev` | `node-runtime-other` | 68.9% | 68.9% |
| `createWriteWrap` | `node:internal/stream_base_commons:108` | `node-runtime-other` | 7.3% | 14.6% |
| `WriteWrap` | `WriteWrap` | `node-runtime-other` | 7.3% | 7.3% |
| `(anonymous)` | `(anonymous)` | `node-runtime-other` | 7.3% | 7.3% |
| `getBufferedUUID` | `node:internal/crypto/random:388` | `node-runtime-other` | 3.3% | 3.3% |

### `ws-fanout-500-small` — WS Fan-Out 500 Subscribers (Small)

- Server profile: 36.2 ms active (38.3% idle) -> `.benchmarks/profiles/fanout-ts-2026-12-13/ws-fanout-500-small.server.cpuprofile`

| Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | ---: | ---: |
| `writev` | `writev` | `node-runtime-other` | 80.2% | 80.2% |
| `createWriteWrap` | `node:internal/stream_base_commons:108` | `node-runtime-other` | 6.9% | 8.9% |
| `writevGeneric` | `node:internal/stream_base_commons:121` | `node-runtime-other` | 3.9% | 93.0% |
| `(anonymous)` | `(anonymous)` | `node-runtime-other` | 2.5% | 2.5% |
| `WriteWrap` | `WriteWrap` | `node-runtime-other` | 2.0% | 2.0% |

### `ws-fanout-500-medium` — WS Fan-Out 500 Subscribers (Medium EJSON)

- Server profile: 27.1 ms active (57.6% idle) -> `.benchmarks/profiles/fanout-ts-2026-12-13/ws-fanout-500-medium.server.cpuprofile`

| Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | ---: | ---: |
| `writev` | `writev` | `node-runtime-other` | 78.6% | 78.6% |
| `(anonymous)` | `(anonymous)` | `node-runtime-other` | 7.2% | 7.2% |
| `send` | `typeferry-ts/node_modules/ws/lib/sender.js:354` | `transport-ws` | 6.6% | 95.9% |
| `handleMessage` | `typeferry-ts/dist/server/transports/websocket-transport.js:163` | `transport-ws` | 3.4% | 100.0% |
| `clearBuffer` | `node:internal/streams/writable:742` | `node-runtime-other` | 3.4% | 82.0% |

## Notes

- Target server (ts) and subscriber fan-out worker ran in separate processes on 127.0.0.1 loopback.
- Subscribers use lightweight ws sockets decoding event envelopes with JSON.parse (checking broadcastId) so single-process client deserialization does not throttle server fan-out.

