# TypeFerry Benchmark Comparison (2026-12-13 vs 2026-12-13)

- Baseline: `2026-12-13` (`f3f35eb`, mode=`full`)
- Candidate: `2026-12-13` (`2166ef1`, mode=`full`)

## Scenario Deltas

| Scenario | Base (calls/s) | Cand (calls/s) | Throughput Δ | p50 Δ | p95 Δ | p99 Δ | Top Server Phase Shifts |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `ws-echo-seq` | 20,288 | 16,656 | -17.9% | +20.4% | +24.4% | +53.9% | node-runtime-other +32.3pp, transport-ws -16.4pp, ejson-encode -7.2pp |
| `http-echo-seq` | 463 | 474 | +2.3% | -0.7% | -3.7% | -4.1% | node-runtime-other +41.9pp, transport-http -31.6pp, ejson-encode -3.1pp |
| `ws-crud-auth-seq` | 17,136 | 14,582 | -14.9% | +9.5% | +21.1% | +108.9% | node-runtime-other +49.5pp, transport-ws -14.7pp, ejson-encode -12.1pp |
| `http-crud-auth-seq` | 425 | 431 | +1.4% | -1.6% | -6.4% | -4.7% | node-runtime-other +40.8pp, transport-http -20.3pp, auth-and-context -8.2pp |
| `ws-large-ejson-seq` | 1,928 | 900 | -53.3% | +113.7% | +106.3% | +99.1% | node-runtime-other +63.6pp, ejson-decode -27.8pp, transport-ws -20.8pp |
| `http-large-ejson-seq` | 285 | 237 | -16.8% | +23.2% | +12.2% | +6.2% | node-runtime-other +64.9pp, transport-http -32.8pp, ejson-encode -24.3pp |
| `ws-cache-hit-seq` | 23,070 | 16,566 | -28.2% | +37.9% | +37.3% | +112.7% | node-runtime-other +30.4pp, ejson-encode -12.7pp, transport-ws -6.9pp |
| `ws-cache-miss-seq` | 20,782 | 11,977 | -42.4% | +71.4% | +79.1% | +87.0% | node-runtime-other +69.5pp, method-cache -26.7pp, middleware-and-dispatch -22.5pp |
| `ws-void-burst` | 193,085 | 90,215 | -53.3% | +114.1% | +157.1% | +190.4% | node-runtime-other +44.1pp, ejson-decode -19.2pp, transport-ws -10.7pp |
| `http-void-burst` | 5,366 | 4,373 | -18.5% | +7.5% | +18.9% | +26.5% | node-runtime-other +43.3pp, transport-http -34.9pp, ejson-decode -6.2pp |
| `ws-crud-concurrent` | 91,558 | 30,591 | -66.6% | +187.8% | +301.7% | +226.9% | node-runtime-other +37.6pp, ejson-encode -9.8pp, transport-ws -8.2pp |
| `http-crud-concurrent` | 9,158 | 9,199 | +0.5% | +10.1% | +24.0% | -2.8% | node-runtime-other +44.3pp, transport-http -26.5pp, auth-and-context -8.5pp |

## Micro-Phase Deltas

| Micro-Phase | Base (µs/op) | Cand (µs/op) | Cost Δ |
| --- | ---: | ---: | ---: |
| `ejson.encode.small` | 0.18 | 0.94 | +433.2% |
| `ejson.decode.small` | 0.20 | 0.73 | +271.6% |
| `ejson.encode.crud` | 0.39 | 1.86 | +374.7% |
| `ejson.decode.crud` | 0.37 | 1.88 | +407.3% |
| `ejson.encode.large` | 65.54 | 268.99 | +310.4% |
| `ejson.decode.large` | 78.57 | 214.09 | +172.5% |
| `auth.verifyAccessToken` | 3.61 | 1.16 | -68.0% |
| `schema.zodSafeParse` | 0.33 | 0.37 | +10.4% |
| `method.middlewareChain` | 0.55 | 1.41 | +156.1% |
| `method.invokeDirect` | 1.97 | 3.24 | +64.2% |
