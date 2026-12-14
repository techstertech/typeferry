# TypeFerry WebSocket Event Fan-Out Benchmark (2026-12-13)

Reference report measuring single-room WebSocket channel broadcast throughput, first-recipient and last-recipient completion latency across 50–500 subscribers, and isolated server CPU profiles for `go version go1.27.5 darwin/arm64 (typeferry-go)`.

## Run Metadata

| Field | Value |
| --- | --- |
| Date | `2026-12-13` (`2026-12-14T01:12:29.689Z`) |
| Target | `go` (`go version go1.27.5 darwin/arm64 (typeferry-go)`) |
| Mode | `full` |
| Git Commit | `3a6e07b` (dirty) |
| Host | Mac Studio (Apple M3 Ultra) (28 cores) |
| Node.js | `v24.19.0` |

## Scenario Throughput & Completion Latency

| Scenario | Subs | Kind | Frame (B) | Broadcasts | Broadcasts/s | Deliveries/s | Wire MB/s | 1st p50 (ms) | Last p50 (ms) | Last p95 (ms) | Last p99 (ms) | Missed | Server CPU (ms) | Top Server Phases |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `ws-fanout-50-small` | 50 | small | 203 | 100 | 1,736 | **86,820** | 16.81 | 0.13 | 0.56 | 0.71 | 0.88 | 0 | 128.57 | node-runtime-other (100.0%) |
| `ws-fanout-50-medium` | 50 | medium | 1862 | 80 | 1,379 | **68,940** | 122.42 | 0.15 | 0.69 | 0.98 | 1.12 | 0 | 147.12 | node-runtime-other (100.0%) |
| `ws-fanout-200-small` | 200 | small | 203 | 60 | 608 | **121,652** | 23.55 | 0.12 | 1.60 | 2.16 | 2.34 | 0 | 469.88 | node-runtime-other (100.0%) |
| `ws-fanout-200-medium` | 200 | medium | 1862 | 50 | 441 | **88,298** | 156.79 | 0.13 | 2.28 | 2.48 | 2.60 | 0 | 482.54 | node-runtime-other (100.0%) |
| `ws-fanout-500-small` | 500 | small | 203 | 40 | 268 | **133,983** | 25.94 | 0.13 | 3.80 | 4.16 | 4.51 | 0 | 948.21 | node-runtime-other (100.0%) |
| `ws-fanout-500-medium` | 500 | medium | 1862 | 30 | 171 | **85,662** | 152.11 | 0.22 | 6.07 | 6.35 | 6.41 | 0 | 728.89 | node-runtime-other (100.0%) |

## Top Server CPU Hotspots by Scenario

### `ws-fanout-50-small` — WS Fan-Out 50 Subscribers (Small)

- Server profile: 40.0 ms active (80.3% idle) -> `.benchmarks/profiles/fanout-go-2026-12-13/ws-fanout-50-small.server.pprof`

| Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | ---: | ---: |
| `syscall.rawsyscalln` | `syscall.rawsyscalln` | `node-runtime-other` | 100.0% | 100.0% |

### `ws-fanout-50-medium` — WS Fan-Out 50 Subscribers (Medium EJSON)

- Server profile: 20.0 ms active (90.2% idle) -> `.benchmarks/profiles/fanout-go-2026-12-13/ws-fanout-50-medium.server.pprof`

| Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | ---: | ---: |
| `syscall.rawsyscalln` | `syscall.rawsyscalln` | `node-runtime-other` | 100.0% | 100.0% |

### `ws-fanout-200-small` — WS Fan-Out 200 Subscribers (Small)

- Server profile: 160.0 ms active (21.2% idle) -> `.benchmarks/profiles/fanout-go-2026-12-13/ws-fanout-200-small.server.pprof`

| Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | ---: | ---: |
| `syscall.rawsyscalln` | `syscall.rawsyscalln` | `node-runtime-other` | 100.0% | 100.0% |

### `ws-fanout-200-medium` — WS Fan-Out 200 Subscribers (Medium EJSON)

- Server profile: 120.0 ms active (40.9% idle) -> `.benchmarks/profiles/fanout-go-2026-12-13/ws-fanout-200-medium.server.pprof`

| Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | ---: | ---: |
| `syscall.rawsyscalln` | `syscall.rawsyscalln` | `node-runtime-other` | 100.0% | 100.0% |

### `ws-fanout-500-small` — WS Fan-Out 500 Subscribers (Small)

- Server profile: 370.0 ms active (14.0% idle) -> `.benchmarks/profiles/fanout-go-2026-12-13/ws-fanout-500-small.server.pprof`

| Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | ---: | ---: |
| `syscall.rawsyscalln` | `syscall.rawsyscalln` | `node-runtime-other` | 97.3% | 97.3% |
| `runtime.procyieldAsm` | `runtime.procyieldAsm` | `node-runtime-other` | 2.7% | 2.7% |

### `ws-fanout-500-medium` — WS Fan-Out 500 Subscribers (Medium EJSON)

- Server profile: 340.0 ms active (10.5% idle) -> `.benchmarks/profiles/fanout-go-2026-12-13/ws-fanout-500-medium.server.pprof`

| Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | ---: | ---: |
| `syscall.rawsyscalln` | `syscall.rawsyscalln` | `node-runtime-other` | 100.0% | 100.0% |

## Notes

- Target server (go) and subscriber fan-out worker ran in separate processes on 127.0.0.1 loopback.
- Subscribers use lightweight ws sockets decoding event envelopes with JSON.parse (checking broadcastId) so single-process client deserialization does not throttle server fan-out.

