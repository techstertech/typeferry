# TypeFerry WebSocket Event Fan-Out: TypeScript vs Go (2026-12-13)

- TS Baseline: `Node.js v24.19.0 (typeferry-ts)` (`3a6e07b`, mode=`full`)
- Go Candidate: `go version go1.27.5 darwin/arm64 (typeferry-go)` (`a84a825`, mode=`full`)

## Architecture

```text
Trigger Client ──(rpc:call bench.fanoutBroadcast)──► Server (encode frame once)
                                                       │
Subscriber 1..N ◄──────(N × WS text frames)────────────┴─► RoomRegistry / rooms.broadcast
  (track firstDeliveryMs + lastDeliveryMs across all N subscribers)
```

## Fan-Out Comparison (TS Base vs Go Cand)

| Scenario | Subs | Kind | TS Deliv/s | Go Deliv/s | Deliv Δ | TS Last p50 (ms) | Go Last p50 (ms) | p50 Δ | TS Last p99 (ms) | Go Last p99 (ms) | TS Top Phases | Go Top Phases |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| `ws-fanout-50-small` | 50 | small | 98,949 | **92,253** | **-6.8%** | 0.50 | 0.53 | +5.3% | 0.70 | 0.71 | transport-ws (26.5%), ejson-decode (25.6%), gc (9.0%) | node-runtime-other (100.0%) |
| `ws-fanout-50-medium` | 50 | medium | 80,849 | **72,574** | **-10.2%** | 0.60 | 0.66 | +11.2% | 0.87 | 0.96 | transport-ws (5.3%), ejson-decode (9.8%), node-runtime-other (84.9%) | middleware-and-dispatch (33.3%), node-runtime-other (66.7%) |
| `ws-fanout-200-small` | 200 | small | 170,406 | **123,725** | **-27.4%** | 1.20 | 1.59 | +32.4% | 1.54 | 2.06 | transport-ws (9.4%), gc (4.5%), node-runtime-other (86.1%) | node-runtime-other (100.0%) |
| `ws-fanout-200-medium` | 200 | medium | 115,873 | **85,158** | **-26.5%** | 1.73 | 2.37 | +36.8% | 2.19 | 2.66 | node-runtime-other (100.0%) | node-runtime-other (100.0%) |
| `ws-fanout-500-small` | 500 | small | 196,963 | **128,250** | **-34.9%** | 2.46 | 3.97 | +61.1% | 3.23 | 4.40 | node-runtime-other (100.0%) | node-runtime-other (100.0%) |
| `ws-fanout-500-medium` | 500 | medium | 118,148 | **92,620** | **-21.6%** | 4.22 | 5.51 | +30.4% | 5.14 | 6.06 | transport-ws (10.0%), ejson-encode (0.8%), node-runtime-other (89.2%) | node-runtime-other (100.0%) |

## Notes

- Target server (ts) and subscriber fan-out worker ran in separate processes on 127.0.0.1 loopback.
- Subscribers use lightweight ws sockets decoding event envelopes with JSON.parse (checking broadcastId) so single-process client deserialization does not throttle server fan-out.
- Target server (go) and subscriber fan-out worker ran in separate processes on 127.0.0.1 loopback.

