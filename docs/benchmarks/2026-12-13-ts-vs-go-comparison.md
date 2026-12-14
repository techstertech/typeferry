# TypeFerry Benchmark Comparison: TypeScript v2 vs Go Optimized v2 (2026-12-13)

- Baseline: `2026-12-13` TS Optimized v2 ([`2026-12-13-ts-optimized-v2.json`](2026-12-13-ts-optimized-v2.json), commit `03bc799`, mode=`full`)
- Candidate: `2026-12-13` Go Optimized v2 ([`2026-12-13-go-optimized-v2.json`](2026-12-13-go-optimized-v2.json), commit `a84a825`, mode=`full`)

## Scenario Deltas (TS Optimized v2 Base vs Go Optimized v2 Cand)

| Scenario | TS v2 (calls/s) | Go v2 (calls/s) | Throughput Δ | p50 Δ | p95 Δ | p99 Δ | Top Server Phase Shifts |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `ws-echo-seq` | 20,211 | 18,543 | -8.3% | +3.0% | +19.9% | +7.4% | node-runtime-other +38.9pp, transport-ws -15.6pp, ejson-encode -11.5pp |
| `http-echo-seq` | 445 | **521** | **+17.2%** | -14.2% | -19.0% | -29.0% | node-runtime-other +39.6pp, transport-http -36.4pp, gc +4.0pp |
| `ws-crud-auth-seq` | 17,002 | **20,814** | **+22.4%** | -20.4% | -15.7% | +19.7% | node-runtime-other +31.7pp, ejson-encode -13.5pp, gc +12.9pp |
| `http-crud-auth-seq` | 452 | **504** | **+11.6%** | -10.1% | -15.0% | -19.9% | node-runtime-other +47.0pp, transport-http -28.5pp, auth-and-context -8.6pp |
| `ws-large-ejson-seq` | 1,982 | **2,185** | **+10.3%** | -18.0% | +20.5% | +27.4% | node-runtime-other +76.6pp, transport-ws -38.3pp, ejson-decode -30.6pp |
| `http-large-ejson-seq` | 289 | 286 | -1.1% | -0.4% | +4.9% | +2.0% | node-runtime-other +55.5pp, transport-http -32.3pp, ejson-encode -21.8pp |
| `ws-cache-hit-seq` | 23,023 | 22,981 | -0.2% | -5.3% | +10.2% | +4.8% | node-runtime-other +38.9pp, ejson-encode -19.7pp, middleware-and-dispatch -9.3pp |
| `ws-cache-miss-seq` | 24,664 | 23,441 | -5.0% | +0.1% | +20.2% | +17.8% | node-runtime-other +43.8pp, ejson-encode -11.7pp, middleware-and-dispatch -10.7pp |
| `ws-void-burst` | 197,145 | 138,309 | -29.8% | +52.7% | +30.4% | +60.0% | node-runtime-other +45.5pp, ejson-decode -22.8pp, transport-ws -15.5pp |
| `http-void-burst` | 5,246 | 5,097 | -2.8% | +2.2% | -0.6% | +10.3% | node-runtime-other +56.6pp, transport-http -32.8pp, middleware-and-dispatch -10.4pp |
| `ws-crud-concurrent` | 87,650 | 68,685 | -21.6% | +11.8% | +74.4% | +122.9% | node-runtime-other +40.2pp, ejson-encode -11.6pp, middleware-and-dispatch -9.8pp |
| `http-crud-concurrent` | 8,674 | 8,412 | -3.0% | -15.4% | +4.2% | -7.7% | node-runtime-other +45.5pp, transport-http -22.3pp, auth-and-context -6.6pp |

## Micro-Phase Deltas (TS Optimized v2 Base vs Go Optimized v2 Cand)

| Micro-Phase | TS v2 (µs/op) | Go v2 (µs/op) | Cost Δ |
| --- | ---: | ---: | ---: |
| `ejson.encode.small` | 0.21 | 0.27 | +30.8% |
| `ejson.decode.small` | 0.22 | 0.28 | +29.7% |
| `ejson.encode.crud` | 0.40 | 0.22 | -45.6% |
| `ejson.decode.crud` | 0.38 | 0.80 | +110.8% |
| `ejson.encode.large` | 67.35 | 34.88 | -48.2% |
| `ejson.decode.large` | 83.90 | 98.21 | +17.1% |
| `auth.verifyAccessToken` | 3.68 | 1.12 | -69.5% |
| `schema.zodSafeParse` | 0.33 | 0.20 | -40.8% |
| `method.middlewareChain` | 0.52 | 0.73 | +39.9% |
| `method.invokeDirect` | 1.79 | 1.65 | -7.9% |

## Optimization Progression Summary

- **Go Wave A (`go-server-baseline` -> `go-optimized`)**: `ejson.encode.large` dropped `-87.5%`, `ws-large-ejson-seq` surged `+133.2%`, and `ws-crud-concurrent` rose `+84.8%` (`30,591 -> 56,519 calls/s`).
- **Go WS/Runtime Wave (`go-optimized` -> `go-optimized-v2`)**: Replacing per-RPC goroutine spawns + `frames` channel hop + `O(N)` cache scans + per-call `crypto/rand.Read` syscalls + per-frame `context.WithTimeout` lifted:
  - `ws-cache-miss-seq`: `+68.4%` (`13,917 -> 23,441 calls/s`, `-42.0% p50`)
  - `ws-crud-auth-seq`: `+32.2%` (`15,745 -> 20,814 calls/s`, now **+22.4% faster** than TS)
  - `ws-crud-concurrent`: `+21.5%` (`56,519 -> 68,685 calls/s`, **2.25x** initial Go baseline)
  - `ws-void-burst`: `+11.1%` (`124,472 -> 138,309 calls/s`, `-24.2% p99`)
  - `http-echo-seq`: `+12.4%` (`464 -> 521 calls/s`) and `method.invokeDirect`: `-12.7%` (`1.89 -> 1.65 µs/op`)
  - Server CPU on `ws-fanout-50-*` dropped `42–46%` ([`2026-12-13-ws-fanout-go-v2.md`](2026-12-13-ws-fanout-go-v2.md)).
- **Takeaway**: Go now leads authenticated WS CRUD (`20,814` vs `17,002 calls/s`), sequential HTTP (`504–521` vs `445–452 calls/s`), large WS payloads (`2,185` vs `1,982 calls/s`), JWT verify (`1.12` vs `3.68 µs/op`), and direct invocation (`1.65` vs `1.79 µs/op`), while single-threaded V8/`ws` (`typeferry-ts`) keeps an edge on extreme micro-frame WS burst/fan-out (`197k` vs `138k calls/s` void burst; `197k` vs `128k deliv/s` 500-client small fan-out) where kernel `writev` / `coder/websocket` per-socket `bufio.Flush` syscalls dominate.
