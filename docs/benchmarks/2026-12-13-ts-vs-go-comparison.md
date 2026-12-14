# TypeFerry Benchmark Comparison: TypeScript v2 vs Go Optimized (2026-12-13)

- Baseline: `2026-12-13` TS Optimized v2 ([`2026-12-13-ts-optimized-v2.json`](2026-12-13-ts-optimized-v2.json), commit `03bc799`, mode=`full`)
- Candidate: `2026-12-13` Go Optimized ([`2026-12-13-go-optimized.json`](2026-12-13-go-optimized.json), commit `03bc799`, mode=`full`)

## Scenario Deltas (TS Optimized v2 Base vs Go Optimized Cand)

| Scenario | TS v2 (calls/s) | Go Opt (calls/s) | Throughput Δ | p50 Δ | p95 Δ | p99 Δ | Top Server Phase Shifts |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `ws-echo-seq` | 20,211 | 19,798 | -2.0% | -0.1% | +8.2% | +10.4% | node-runtime-other +38.9pp, transport-ws -15.6pp, ejson-encode -11.5pp |
| `http-echo-seq` | 445 | 464 | +4.2% | -4.6% | -5.8% | -8.7% | node-runtime-other +45.5pp, transport-http -36.4pp, ejson-encode -3.8pp |
| `ws-crud-auth-seq` | 17,002 | 15,745 | -7.4% | +5.0% | +10.8% | +48.3% | node-runtime-other +39.3pp, ejson-encode -13.5pp, transport-ws -11.9pp |
| `http-crud-auth-seq` | 452 | 475 | +5.1% | -7.6% | -10.6% | -5.5% | node-runtime-other +40.3pp, transport-http -28.5pp, auth-and-context -8.6pp |
| `ws-large-ejson-seq` | 1,982 | 2,099 | +5.9% | -15.1% | +25.8% | +30.4% | node-runtime-other +67.7pp, transport-ws -38.3pp, ejson-decode -30.6pp |
| `http-large-ejson-seq` | 289 | 288 | -0.5% | -1.0% | +4.7% | -3.7% | node-runtime-other +49.9pp, transport-http -30.8pp, ejson-encode -27.4pp |
| `ws-cache-hit-seq` | 23,023 | 21,551 | -6.4% | +1.3% | +12.9% | +8.0% | node-runtime-other +38.9pp, ejson-encode -19.7pp, middleware-and-dispatch -9.3pp |
| `ws-cache-miss-seq` | 24,664 | 13,917 | -43.6% | +72.5% | +76.2% | +69.7% | node-runtime-other +35.4pp, ejson-encode -11.7pp, middleware-and-dispatch -10.7pp |
| `ws-void-burst` | 197,145 | 124,472 | -36.9% | +67.8% | +51.7% | +111.0% | node-runtime-other +37.8pp, ejson-decode -22.8pp, transport-ws -15.5pp |
| `http-void-burst` | 5,246 | 5,129 | -2.2% | +1.6% | -2.1% | -0.4% | node-runtime-other +56.6pp, transport-http -32.8pp, middleware-and-dispatch -10.4pp |
| `ws-crud-concurrent` | 87,650 | 56,519 | -35.5% | +35.6% | +109.8% | +153.0% | node-runtime-other +37.7pp, ejson-encode -11.6pp, middleware-and-dispatch -9.8pp |
| `http-crud-concurrent` | 8,674 | 8,875 | +2.3% | -20.9% | -1.2% | -16.7% | transport-http -22.3pp, gc +20.0pp, node-runtime-other +15.5pp |

## Micro-Phase Deltas (TS Optimized v2 Base vs Go Optimized Cand)

| Micro-Phase | TS v2 (µs/op) | Go Opt (µs/op) | Cost Δ |
| --- | ---: | ---: | ---: |
| `ejson.encode.small` | 0.21 | 0.13 | -39.6% |
| `ejson.decode.small` | 0.22 | 0.28 | +29.3% |
| `ejson.encode.crud` | 0.40 | 0.22 | -44.9% |
| `ejson.decode.crud` | 0.38 | 0.77 | +103.4% |
| `ejson.encode.large` | 67.35 | 33.72 | -49.9% |
| `ejson.decode.large` | 83.90 | 99.25 | +18.3% |
| `auth.verifyAccessToken` | 3.68 | 1.16 | -68.5% |
| `schema.zodSafeParse` | 0.33 | 0.21 | -36.1% |
| `method.middlewareChain` | 0.52 | 0.71 | +36.4% |
| `method.invokeDirect` | 1.79 | 1.89 | +5.5% |

## Optimization Progression Summary

- **Go Wave A (`go-server-baseline` -> `go-optimized`)**: `ejson.encode.large` dropped `-87.5%` (`268.99 -> 33.72 µs/op`), `ejson.decode.large` dropped `-53.6%` (`214.09 -> 99.25 µs/op`), `ws-large-ejson-seq` surged `+133.2%` (`900 -> 2,099 calls/s`), `ws-crud-concurrent` rose `+84.8%` (`30,591 -> 56,519 calls/s`), `ws-void-burst` rose `+38.0%`, and `http-void-burst` rose `+17.3%`.
- **TS Wave B (`ts-optimized` -> `ts-optimized-v2`)**: Fixing `storeMemoizedEntry` to break on expired head entries plus pre-wrapped middleware and conditional `METHOD_EXECUTION` telemetry raised `ws-cache-miss-seq` by `+18.7%` (`20,782 -> 24,664 calls/s`, `-12.8% p50`, `method-cache` down `19.8pp`) and cut `method.invokeDirect` micro-phase cost by `-9.3%` (`1.97 -> 1.79 µs/op`).
- **Takeaway**: Both single-node runtimes now achieve near-parity on HTTP (`~445–475 calls/s` seq, `~8.7–8.9k calls/s` concurrent, bound by Node `undici` client overhead) and sequential WS (`~16–20k calls/s`). Go leads EJSON encode (`33.7` vs `67.4 µs/op`), JWT verification (`1.16` vs `3.68 µs/op`), and large sequential WS (`2,099` vs `1,982 calls/s`), while V8/TypeScript leads concurrent WS RPC (`87,650` vs `56,519 calls/s`) and burst void throughput (`197,145` vs `124,472 calls/s`).
