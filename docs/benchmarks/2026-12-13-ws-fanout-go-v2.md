# TypeFerry WebSocket Event Fan-Out Benchmark (2026-12-13)

Reference report measuring single-room WebSocket channel broadcast throughput, first-recipient and last-recipient completion latency across 50–500 subscribers, and isolated server CPU profiles for `go version go1.27.5 darwin/arm64 (typeferry-go)`.

## Run Metadata

| Field | Value |
| --- | --- |
| Date | `2026-12-13` (`2026-12-14T01:31:39.030Z`) |
| Target | `go` (`go version go1.27.5 darwin/arm64 (typeferry-go)`) |
| Mode | `full` |
| Git Commit | `a84a825` (dirty) |
| Host | Mac Studio (Apple M3 Ultra) (28 cores) |
| Node.js | `v24.19.0` |

## Scenario Throughput & Completion Latency

| Scenario | Subs | Kind | Frame (B) | Broadcasts | Broadcasts/s | Deliveries/s | Wire MB/s | 1st p50 (ms) | Last p50 (ms) | Last p95 (ms) | Last p99 (ms) | Missed | Server CPU (ms) | Top Server Phases |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `ws-fanout-50-small` | 50 | small | 203 | 100 | 1,845 | **92,253** | 17.86 | 0.12 | 0.53 | 0.65 | 0.71 | 0 | 74.01 | node-runtime-other (100.0%) |
| `ws-fanout-50-medium` | 50 | medium | 1862 | 80 | 1,451 | **72,574** | 128.87 | 0.13 | 0.66 | 0.80 | 0.96 | 0 | 79.10 | middleware-and-dispatch (33.3%), node-runtime-other (66.7%) |
| `ws-fanout-200-small` | 200 | small | 203 | 60 | 619 | **123,725** | 23.95 | 0.11 | 1.59 | 1.97 | 2.06 | 0 | 363.55 | node-runtime-other (100.0%) |
| `ws-fanout-200-medium` | 200 | medium | 1862 | 50 | 426 | **85,158** | 151.22 | 0.15 | 2.37 | 2.59 | 2.66 | 0 | 331.09 | node-runtime-other (100.0%) |
| `ws-fanout-500-small` | 500 | small | 203 | 40 | 256 | **128,250** | 24.83 | 0.15 | 3.97 | 4.32 | 4.40 | 0 | 814.13 | node-runtime-other (100.0%) |
| `ws-fanout-500-medium` | 500 | medium | 1862 | 30 | 185 | **92,620** | 164.47 | 0.14 | 5.51 | 5.87 | 6.06 | 0 | 698.99 | node-runtime-other (100.0%) |

## Top Server CPU Hotspots by Scenario

### `ws-fanout-50-small` — WS Fan-Out 50 Subscribers (Small)

- Server profile: 20.0 ms active (90.2% idle) -> `.benchmarks/profiles/fanout-go-2026-12-13/ws-fanout-50-small.server.pprof`

| Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | ---: | ---: |
| `syscall.rawsyscalln` | `syscall.rawsyscalln` | `node-runtime-other` | 100.0% | 100.0% |

### `ws-fanout-50-medium` — WS Fan-Out 50 Subscribers (Medium EJSON)

- Server profile: 30.0 ms active (85.2% idle) -> `.benchmarks/profiles/fanout-go-2026-12-13/ws-fanout-50-medium.server.pprof`

| Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | ---: | ---: |
| `github.com/leonardoventurini/typeferry/typeferry-go/runtime.(*Server).deliver` | `github.com/leonardoventurini/typeferry/typeferry-go/runtime.(*Server).deliver` | `middleware-and-dispatch` | 33.3% | 66.7% |
| `runtime.selectgo` | `runtime.selectgo` | `node-runtime-other` | 33.3% | 33.3% |
| `syscall.rawsyscalln` | `syscall.rawsyscalln` | `node-runtime-other` | 33.3% | 33.3% |

### `ws-fanout-200-small` — WS Fan-Out 200 Subscribers (Small)

- Server profile: 120.0 ms active (41.1% idle) -> `.benchmarks/profiles/fanout-go-2026-12-13/ws-fanout-200-small.server.pprof`

| Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | ---: | ---: |
| `syscall.rawsyscalln` | `syscall.rawsyscalln` | `node-runtime-other` | 100.0% | 100.0% |

### `ws-fanout-200-medium` — WS Fan-Out 200 Subscribers (Medium EJSON)

- Server profile: 90.0 ms active (56.0% idle) -> `.benchmarks/profiles/fanout-go-2026-12-13/ws-fanout-200-medium.server.pprof`

| Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | ---: | ---: |
| `syscall.rawsyscalln` | `syscall.rawsyscalln` | `node-runtime-other` | 100.0% | 100.0% |

### `ws-fanout-500-small` — WS Fan-Out 500 Subscribers (Small)

- Server profile: 340.0 ms active (10.5% idle) -> `.benchmarks/profiles/fanout-go-2026-12-13/ws-fanout-500-small.server.pprof`

| Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | ---: | ---: |
| `syscall.rawsyscalln` | `syscall.rawsyscalln` | `node-runtime-other` | 100.0% | 100.0% |

### `ws-fanout-500-medium` — WS Fan-Out 500 Subscribers (Medium EJSON)

- Server profile: 350.0 ms active (0.0% idle) -> `.benchmarks/profiles/fanout-go-2026-12-13/ws-fanout-500-medium.server.pprof`

| Function | Location | Phase | Self % | Inclusive % |
| --- | --- | --- | ---: | ---: |
| `syscall.rawsyscalln` | `syscall.rawsyscalln` | `node-runtime-other` | 97.1% | 97.1% |
| `runtime.releasepNoTrace` | `runtime.releasepNoTrace` | `node-runtime-other` | 2.9% | 2.9% |

## Notes

- Target server (go) and subscriber fan-out worker ran in separate processes on 127.0.0.1 loopback.
- Subscribers use lightweight ws sockets decoding event envelopes with JSON.parse (checking broadcastId) so single-process client deserialization does not throttle server fan-out.

