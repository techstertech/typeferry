---
status: shipped
project: typeferry
project-root: /Users/leonardo/Repositories/typeferry
created: 2026-12-02
updated: 2026-12-02
owner: cross-language conformance and testing
decision: decisions/2026-12-02-declarative-test-ir.md
supersedes:
superseded-by:
implementation:
  commits:
    - d8d28c5
    - 4e8cd06
    - 953adfe
    - f855ea8
    - f89ebc9
    - 6d96ebd
    - 4109a68
    - e14432a
    - 927beca
  pull-request:
---

# Declarative Cross-Language Test IR (`TFTest IR v1`)

## Outcome

Replace TypeFerry's ad-hoc conformance fixtures and duplicated imperative
protocol-security tests with one schema-validated, canonical JSON Intermediate
Representation (`TFTest IR v1`). One shared TypeScript wire driver executes all
stateful HTTP, WebSocket, and multi-client protocol scenarios against real
TypeScript, Python, and Go servers over loopback sockets, while thin in-process
native runners execute pure codec and primitive unit tables in each language.

## Problem and evidence

An audit of the repository test surface (256 test files, ~47,717 lines, plus 45
fixtures under `docs/conformance/fixtures/`) identified five concrete parity and
maintenance defects:

1. **Four unvalidated fixture formats**: `ejson/*.case.json` (19),
   `http/*.case.json` (11), `ws/*.seq.ndjson` (12), and `redis/*.case.json` (3)
   are documented only in prose in `docs/conformance/README.md`. No schema
   validates fixtures in CI.
2. **Runner coverage drift**: `just verify-shared-fixtures` runs Redis fixtures
   in `typeferry-py` (`tests/conformance/test_redis_fixtures.py`) and
   `typeferry-go` (`redistransport/fixtures_test.go`), but `typeferry-ts` has no
   Redis conformance runner.
3. **Duplicated mini-interpreters and inconsistent fidelity**: Handler builders
   are maintained separately in `typeferry-ts/src/test/conformance/harness.ts`,
   `typeferry-py/tests/conformance/harness.py`, `typeferry-go/httptransport/http_test.go`,
   and `typeferry-go/websocket/fixtures_test.go`. TypeScript runs WS fixtures
   over real `ws` sockets, Python uses Starlette `TestClient`, and Go uses an
   in-memory `fixtureSocket` that bypasses real HTTP upgrade, framing, and close
   codes.
4. **Expressiveness ceiling forces 3x imperative duplication**: Current HTTP
   fixtures support only one stateless request/response, and WS sequences
   support only one client. Identical protocol-security invariants are therefore
   re-implemented imperatively across
   `typeferry-ts/src/server/transports/protocol-boundaries.unit.spec.ts` (778
   lines), `typeferry-py/tests/unit/test_security_regressions.py` (821 lines),
   and Go's `runtime/`, `websocket/`, and `httptransport/` security and boundary
   suites (~1,200+ lines).
5. **Silent CI interop skip**: In `.github/workflows/ci.yml`, `ci-ts` installs
   Node and Go but not `typeferry-py/.venv`, causing
   `src/test/conformance/cross-lang.integration.spec.ts` to skip Python interop
   silently in CI.

## Scope and non-goals

### In scope (Tier 1 — cross-language contracts)

- **Canonical JSON IR & Schema (`TFTest IR v1`)**:
  - `unit-table` specs for pure, in-process cross-language contracts: EJSON
    encode/decode/canonical ordering, Redis pub/sub envelope & HMAC signing,
    length-prefixed UTF-8 room naming, and pure auth primitives (JWT claim
    validation, cookie formatting/parsing, device-info parsing).
  - `protocol-scenario` specs for stateful, real-wire contracts: HTTP (`/__h`),
    WebSocket (`/__w`), multi-client room isolation & exclusion, origin
    admission matrices, body-size ceilings, rate-limit headers & `429`,
    anonymous-only method caching, malformed frame resilience, oversized WS
    close `1009`, `rpc:logout` room eviction, UUID collision protection,
    channel/event caps, and Redis cluster propagation.
- **Zero-dependency schema tooling**: Author the `TFTest IR v1` schema in
  `typeferry-ts` using the existing `zod` (`^4.6.7`) dependency and emit
  `docs/conformance/schema/tftest-ir-v1.schema.json` via `z.toJSONSchema()`.
- **Shared TypeScript wire driver**: Built inside `typeferry-ts` using existing
  `vitest`, `ws`, `zod`, and Node built-ins (`fetch`, `net`, `child_process`).
- **Test-only server control plane (`/__test/*`)**: Implemented in dedicated
  test-only server entrypoints for TypeScript, Python
  (`typeferry-py/scripts/conformance_server.py`), and Go
  (`typeferry-go/cmd/typeferry-conformance-server/main.go`).
- **Phase 0 baseline remediation**: Add the missing TypeScript Redis conformance
  runner and validate all 45 legacy fixtures before migrating them onto
  `TFTest IR v1`.
- **Legacy fixture migration & retirement**: Migrate all 45 existing fixtures
  and duplicated shared security/boundary assertions onto `TFTest IR v1`, then
  retire legacy fixture formats and duplicated per-language HTTP/WS fixture
  interpreters once full 3-backend parity passes.
- **CI and runbook alignment**: Add explicit target-selected conformance
  verification across `ts`, `py`, and `go` with zero silent skips, and update
  `justfile`, `docs/conformance/README.md`, and
  `docs/runbooks/protocol-changes.md`.

### Explicit non-goals

- **Tier 2 pure single-language tables**: Minimongo (`docs/conformance/minimongo/`),
  MongoDB live-view windows, and TypeScript client state machines
  (`tab-sleep`, `visibility-recovery`, `idle-timer`) are deferred to a future
  spec.
- **Tier 3 host-language suites**: React hooks, WorkOS SDK integration, MongoDB
  driver integration, application CLI/iOS native tooling, `template/`, and
  `scripts/` remain native host-language tests.
- **Tier 4 compiler/instrumentation suites**: TypeScript `*.type-test.ts`
  contracts, native fuzzers (`fuzz_test.go`, `test_ejson_fuzz.py`,
  `ejson-fuzz.unit.spec.ts`), Go `-race` stress harnesses, and internal
  whitebox concurrency tests remain native imperative tests.
- **Custom textual DSL or YAML layer**: No `.tfspec` parser and no new YAML
  dependency in any manifest. All authored specs are canonical JSON validated
  against `tftest-ir-v1.schema.json`.
- **Wire protocol changes**: `PROTOCOL.md` remains normative and unchanged.
- **New package dependencies**: Zero production or development dependencies are
  added to `typeferry-ts`, `typeferry-py`, `typeferry-go`, or `template`.

## Contracts

### 1. Repository layout

```text
docs/conformance/
├── README.md                              # Updated normative fixture guide
├── schema/
│   └── tftest-ir-v1.schema.json           # Generated from Zod; checked for drift in CI
└── specs/
    ├── unit/                              # kind: "unit-table" (in-process native runners)
    │   ├── ejson/*.ir.json
    │   ├── redis-codec/*.ir.json
    │   ├── room-name/*.ir.json
    │   └── auth-primitives/*.ir.json
    └── protocol/                          # kind: "protocol-scenario" (shared TS wire driver)
        ├── http/*.ir.json
        ├── ws/*.ir.json
        ├── security/*.ir.json
        └── redis/*.ir.json
```

### 2. Canonical IR schema (`TFTest IR v1`)

Every `.ir.json` file MUST conform to `tftest-ir-v1.schema.json` with
`additionalProperties: false` at every object level. Unknown fields, unknown
operations, unknown handler kinds, or unknown matchers MUST fail schema
validation before any test executes.

Common top-level metadata:

- `schemaVersion`: literal `1`
- `kind`: `"unit-table"` | `"protocol-scenario"`
- `id`: globally unique dotted identifier (e.g., `"ws.security.uuid-collision"`)
- `title`: concise human-readable summary
- `protocolRefs`: non-empty array of `PROTOCOL.md` section references
- `requires`: array of explicit capability tags (e.g., `["ws", "multi_client", "frame_size_limit"]`)

#### Bounded procedural value helpers

To avoid committing oversized literal payloads while keeping the IR strictly
non-Turing-complete (no loops, conditionals, or arbitrary expressions), string
and array inputs support two bounded generator objects:

- `{"$repeat": {"char": "<single-char>", "count": <int 1..2097152>}}`
- `{"$sequence": {"prefix": "<string>", "start": <int>, "count": <int 1..2048>}}`

#### Structured matchers and variable capture

Expectation nodes compare decoded JSON/EJSON values using exact equality by
default, or one of these explicit matcher objects:

- `{"$eq": <value>}` / `{"$ne": <value>}`
- `{"$regex": "<pattern>"}`
- `{"$exists": <bool>}`
- `{"$contains": <value>}`
- `{"$length": <int>}`
- `{"$ejson": <tagged-ejson-node>}` (reusing the existing `__kind` tagged value
  representation for lossless dates, binaries, regexes, `NaN`/`±Infinity`,
  ordered object entries, and custom types)

Protocol steps MAY declare `capture: {"<var>": "$.dot.path"}` to bind observed
values for subsequent steps via `{"$var": "<var>"}`.

#### Closed handler catalog

Server `setup.methods[]` entries MUST reference one of the closed handler kinds
defined in the schema:

| Handler `kind` | Deterministic behavior |
|---|---|
| `const` | Returns `value` (literal or tagged EJSON) |
| `echo` | Returns received `params` unchanged |
| `add_two_integers` | Returns `int(params.a) + int(params.b)` |
| `increment_counter` | Atomically increments per-method counter starting at `1` |
| `return_user_id` | Returns authenticated `userId` or `null` |
| `inspect_client` | Returns `{"uuid": client.uuid, "remoteAddress": client.remoteAddress, "userId": client.userId}` |
| `public_error` | Raises/returns `PublicError(message)` |
| `internal_error` | Raises/returns non-public internal error with private `detail` (must be redacted on wire) |
| `set_response_headers` | Appends configured `headers: [[name, value], ...]` and returns `value` |
| `latch_wait` / `latch_release` | Named deterministic concurrency latch keyed by `params.key` (replaces sleep-based concurrency tests) |

Each method entry also supports `protected`, `cache`, and declarative
`schema: {"rejectAll": true, "issues": [{"path": [...], "message": "..."}]}`.

#### Protocol scenario operations (`kind: "protocol-scenario"`)

- **HTTP**: `http.request` (raw path, method, headers, raw or EJSON body,
  expected status, header matchers, raw body or decoded matcher), `http.rpc`
  (shorthand for `POST /__h` envelope), `http.matrix` (declarative parametric
  table expanding over origin/header/body cases).
- **WebSocket**: `ws.connect` (`as`, `query`, `headers`, optional
  `expectUpgradeStatus` or initial `expectFrame`), `ws.send` (EJSON-encoded
  frame), `ws.sendRaw` (arbitrary raw text/generator), `ws.expectFrame`
  (`client`, `match`, optional `timeoutMs`, optional `capture`),
  `ws.expectNoFrame` (`client`, `withinMs`), `ws.expectClose` (`client`,
  `code`), `ws.disconnect` (`client`).
- **Server & Redis**: `server.emit` (`channel`, `event`, `params`, optional
  `excludeUuid`), `server.inspect` (`query`, `match`), `redis.publishRaw` (when
  `requires` includes `"redis"`).

### 3. Test-only server control plane (`/__test/*`)

Each backend exposes a dedicated, test-only conformance server executable bound
exclusively to `127.0.0.1:0` that prints `TYPEFERRY_PORT=<port>` to `stderr`
once listening:

- TypeScript: `typeferry-ts/src/test/conformance/ts-conformance-server.ts`
- Python: `typeferry-py/scripts/conformance_server.py` (extended from existing)
- Go: `typeferry-go/cmd/typeferry-conformance-server/main.go` (extended from existing)

Control-plane endpoints (JSON over HTTP on the loopback port):

| Endpoint | Contract |
|---|---|
| `GET /__test/capabilities` | Returns `{"target": "ts"\|"py"\|"go", "schemaVersion": 1, "capabilities": [...]}`. |
| `POST /__test/configure` | Atomically resets server state (closes open WS clients, clears rooms, method/event registries, caches, auth config, and rate-limiter buckets) and applies the scenario's `setup` block (`serverOptions`, `methods`, `events`, `auth`, `redis`). Returns `200 {"ok": true}` or `400` with diagnostic error. |
| `POST /__test/emit` | Invokes the server's normal event emission path for `{channel, event, params, excludeUuid?}` and returns `200 {"ok": true}`. |
| `POST /__test/inspect` | Returns read-only protocol state (`roomSize`, `clientCount`, `clientAuthenticated`) without exposing internal private fields. |

No implementation may branch on scenario `id` or filename. Every handler,
validator, auth callback, cache, room, and transport MUST flow through the
implementation's normal public runtime surface.

### 4. Capability gating and target selection

- The shared TypeScript wire driver reads `TYPEFERRY_CONFORMANCE_TARGET`
  (`ts`, `py`, `go`, or `all`).
- When a target is explicitly requested, missing toolchains or failed server
  startup MUST fail the test run; silent `describe.skip` is prohibited.
- Before executing a scenario, the driver compares `scenario.requires` against
  `GET /__test/capabilities`. Missing required capabilities MUST fail the test
  unless explicitly listed in a versioned target capability-gap manifest with a
  tracked issue reference.

### 5. Failure diagnostics and negative self-tests

- Every assertion failure reported by the wire driver MUST include: scenario
  `id`, `.ir.json` file path, 1-based step index, `op` name, expected matcher vs.
  actual value, and the bounded wire frame transcript for all named clients in
  that scenario.
- A dedicated harness self-test suite (`wire-driver.self-test.unit.spec.ts`)
  MUST run against an intentionally misbehaving mock server to prove that
  `ws.expectNoFrame`, `ws.expectClose`, `http.request` status/header mismatches,
  matcher mismatches, missing capabilities, and invalid IR schemas all fail as
  expected.

## Design

### Two-layer execution architecture

```text
               docs/conformance/specs/**/*.ir.json
                                |
           [ Zod Schema Gate -> tftest-ir-v1.schema.json ]
                                |
          +---------------------+---------------------+
          |                                           |
   unit-table specs                          protocol-scenario specs
   (EJSON, Redis codec,                      (HTTP, WS, multi-client,
    room names, auth)                         security, rate limits)
          |                                           |
 Thin Native Unit Runners                   Shared TS Wire Driver
 +-------+-------+-------+                  (Vitest + ws + fetch)
 |  TS   |  Py   |  Go   |                            |
 |vitest |pytest |go test|          +-----------------+-----------------+
 +-------+-------+-------+          |                                   |
                              Control Plane                       Real Wire
                              POST /__test/configure              POST /__h
                              POST /__test/emit                   WS   /__w
                              POST /__test/inspect                      |
                                    |                                   |
                                    +----------> [ TS | Py | Go ] <-----+
                                                 Loopback Server
                                                 (1 process / suite)
```

### Per-suite server lifecycle (keeping execution fast)

```text
Suite start
  ├── Spawn target server once (127.0.0.1:0 -> read TYPEFERRY_PORT)
  ├── GET /__test/capabilities
  ├── For each *.ir.json scenario:
  │     ├── POST /__test/configure   (atomic reset + scenario setup)
  │     ├── Execute ordered steps over real HTTP / WS sockets
  │     └── Close all driver sockets in finally-block
  └── SIGTERM -> join process -> cleanup temp binary/dir
```

Reusing one server process per backend per suite avoids per-test process
startup overhead while `POST /__test/configure` guarantees complete state
isolation between scenarios.

### CI and local orchestration

- Update `just verify-shared-fixtures` to run:
  1. Schema sync + static validation of all `docs/conformance/specs/**/*.ir.json`.
  2. Wire driver negative self-tests.
  3. Native `unit-table` suites in `typeferry-ts`, `typeferry-py`, and
     `typeferry-go`.
  4. Shared wire driver against `ts`, `py`, and `go`.
- In `.github/workflows/ci.yml`, add a `ci-conformance` matrix job over
  `target: [ts, py, go]` (each setting up Node 24.19.0 for the driver plus only
  its own target runtime, and running with `TYPEFERRY_CONFORMANCE_TARGET=${{ matrix.target }}`)
  so Python interop is no longer skipped silently in CI.

## Security and data

- **Control-plane trust boundary**: `/__test/*` endpoints exist strictly in
  non-published conformance server entrypoints (`src/test/conformance/`,
  `scripts/conformance_server.py`, `cmd/typeferry-conformance-server/`). They
  bind strictly to `127.0.0.1` and MUST NEVER be exported from or bundled into
  published `typeferry` npm packages, Python wheels, or Go library packages.
- **No production runtime or protocol changes**: Authentication defaults, wire
  envelopes, persisted data formats, and public library APIs remain unchanged.
- **Untrusted spec bounds**: `$repeat.count` (max `2,097,152`) and
  `$sequence.count` (max `2,048`) are strictly bounded in the Zod schema so a
  malformed fixture cannot trigger unbounded memory allocation in CI.
- **No real credentials**: All fixture tokens, signing secrets, and nonces
  remain obviously synthetic test literals compatible with `.gitleaks.toml`.

## Acceptance criteria

| ID | Observable acceptance criterion | Verification method |
|---|---|---|
| A1 | One Zod-defined schema generates `docs/conformance/schema/tftest-ir-v1.schema.json`, validates every `.ir.json` file with `additionalProperties: false`, rejects unknown fields/ops/unbounded generators, and fails CI if the checked-in schema drifts from the Zod source. | Schema unit tests (positive + negative invalid-spec fixtures) and CI schema-drift check. |
| A2 | Before legacy retirement, `typeferry-ts` consumes `docs/conformance/fixtures/redis/*.case.json` and all three backends pass 100% of the existing 45 conformance fixtures. | `just verify-shared-fixtures` at Phase 0 checkpoint across TS, Python, and Go. |
| A3 | The shared TypeScript wire driver executes all `protocol-scenario` specs against real loopback TS, Python, and Go servers using `POST /__test/configure` reset isolation without cross-scenario state leakage. | Run wire driver with `TYPEFERRY_CONFORMANCE_TARGET=ts`, `py`, and `go`, plus a stateful isolation test that mutates rooms/caches/rate-limits in scenario 1 and proves clean state in scenario 2. |
| A4 | Every negative harness assertion fails when violated: unexpected frame during `ws.expectNoFrame`, wrong close code on `ws.expectClose`, status/header/matcher mismatch, and missing capability. | Dedicated `wire-driver.self-test.unit.spec.ts` against a deliberately misbehaving local mock server. |
| A5 | Migrated shared protocol and security scenarios pass identically across TS, Python, and Go: origin allowlist matrix, HTTP body-size ceiling, rate-limit `429` & headers, UUID collision protection, malformed WS frame survival, oversized WS close `1009`, `rpc:logout` protected room eviction, anonymous-only method caching, channel/event caps, and Redis HMAC signing & tamper rejection. | Shared wire driver execution across `ts`, `py`, and `go` plus inspection that duplicated imperative assertions in TS/Py/Go are replaced without dropping language-specific whitebox checks. |
| A6 | Thin native `unit-table` runners in TS, Python, and Go execute shared `ejson`, `redis-codec`, `room-name`, and `auth-primitives` tables in-process with identical pass/fail semantics and zero added manifest dependencies. | `vitest` unit suite, `pytest` conformance unit suite, `go test ./...`, and diff review confirming unchanged production/dev dependency lists in `package.json`, `pyproject.toml`, and `go.mod`. |
| A7 | Test-only `/__test/*` control-plane routes are absent from published artifacts and library packages. | `node scripts/verify-release-package.mjs` on packed `typeferry-ts` tarball, Python wheel inspection (`typeferry-py/src/typeferry`), and grep verification across `typeferry-go` non-`cmd/` packages. |
| A8 | CI runs the conformance matrix for `ts`, `py`, and `go` with zero silent skips when a target is selected, and `docs/conformance/README.md`, `docs/runbooks/protocol-changes.md`, and `justfile` reflect the active workflow and commands. | `.github/workflows/ci.yml` contract tests in `scripts/test_github_actions_ci.py`, local `just verify-shared-fixtures`, and hosted GitHub Actions `CI` run. |

## Risks and recovery

- **Risk: Incomplete server reset between scenarios causes flaky cross-test contamination.**
  - *Mitigation*: `POST /__test/configure` constructs a fresh `Server` + transport instance behind the loopback listener's hot-swappable handler delegate (closing prior active WS connections first), rather than manually clearing individual maps.
- **Risk: `ws.expectNoFrame` quiet windows slow down the suite or pass silently.**
  - *Mitigation*: Keep quiet windows short (`<= 100ms`), place a sentinel round-trip RPC after `server.emit` whenever possible to prove the server finished processing before asserting silence, and prove `ws.expectNoFrame` fails on unexpected frames in A4.
- **Risk: Test control plane accidentally leaks into shipped runtime packages.**
  - *Mitigation*: Place control-plane code strictly in test/command directories excluded from package exports and enforce A7 in release verification.
- **Risk: Legacy removal happens before parity is proven.**
  - *Mitigation*: Land work in atomic phases (Phase 0 -> Phase 1 -> Phase 2 -> Phase 3 retirement). Do not delete legacy fixtures or old harnesses until all three backends pass 100% of migrated `TFTest IR v1` specs.
- **Rollback**: Each phase lands in its own commit(s). Reverting a phase restores the previous runner and fixture set cleanly without affecting production runtime packages or `PROTOCOL.md`.

## Execution checklist

### Phase 0 — Baseline schema & TS Redis parity
- [x] Add `typeferry-ts` conformance runner for `docs/conformance/fixtures/redis/*.case.json` and wire it into `just verify-shared-fixtures`.
- [x] Define `TFTest IR v1` Zod schema in `typeferry-ts/src/test/conformance/ir-schema.ts`, generate `docs/conformance/schema/tftest-ir-v1.schema.json`, and add positive/negative schema tests + drift check.

### Phase 1 — Shared wire driver & test-only control planes
- [x] Implement the shared TypeScript wire driver (`typeferry-ts/src/test/conformance/wire-driver.ts`) with provenance diagnostics, capability gating, bounded generators, matchers, and `wire-driver.self-test.unit.spec.ts`.
- [x] Implement `/__test/*` loopback control planes in `ts-conformance-server.ts`, `typeferry-py/scripts/conformance_server.py`, and `typeferry-go/cmd/typeferry-conformance-server/main.go`.
- [x] Migrate all existing 11 HTTP and 12 WS fixtures to `docs/conformance/specs/protocol/` and verify 100% pass across `ts`, `py`, and `go`.

### Phase 2 — Pure unit tables & shared security/boundary migration
- [x] Migrate the 19 EJSON and 3 Redis fixtures into `docs/conformance/specs/unit/` (`unit-table` kind) and add `room-name` and `auth-primitives` tables consumed by thin native runners in TS, Python, and Go.
- [x] Migrate shared security and protocol-boundary scenarios into `docs/conformance/specs/protocol/security/` (10 scenarios covering origin matrix, body limits, multi-value headers, internal error redaction, rate limits, anonymous-only caching, WS origin admission, UUID collision/XFF, `rpc:logout` room eviction, `1009` oversized frames, room/event caps, and `excludeOriginator`), keeping language-specific whitebox tests intact.
- [x] Verify `cross-lang*.integration.spec.ts` remains green alongside the shared control-plane server lifecycle (`32/32` passed).

### Phase 3 — Legacy retirement, CI matrix, and documentation
- [x] Retire legacy `docs/conformance/fixtures/` files and duplicated per-language HTTP/WS fixture interpreters once A1–A7 passed across all three backends.
- [x] Add the explicit `ci-conformance` matrix (`ts`, `py`, `go`) in `.github/workflows/ci.yml` and update `scripts/test_github_actions_ci.py`.
- [x] Update `justfile`, `docs/conformance/README.md`, `docs/runbooks/protocol-changes.md`, `docs/runbooks/diagnose-conformance-failure.md`, and `docs/architecture/overview.md`.

## Verification results

Implementation commits: `d8d28c5` (spec), `4e8cd06` (Phase 0), `953adfe`
(wire driver & control planes), `f855ea8` (HTTP/WS migration), `f89ebc9`
(unit tables & native runners + Python Android `device_info` parity fix),
`6d96ebd` (shared security scenarios), `4109a68` (legacy retirement, CI
matrix, release guard, and docs).

- **A1 (Schema & drift guard): Passed.** `ir-schema.unit.spec.ts` (`5/5`)
  verified byte-for-byte sync with `docs/conformance/schema/tftest-ir-v1.schema.json`,
  validated all 41 `.ir.json` files with unique `id`s, and rejected unknown
  keys, ops, handlers, and unbounded generators.
- **A2 (Phase 0 baseline): Passed.** At `4e8cd06`, `just verify-shared-fixtures`
  passed all 45 legacy fixtures including the new TS Redis runner (`46` TS unit,
  `23` TS integration, `64` Python, `4` Go packages).
- **A3 (Shared wire driver & reset isolation): Passed.**
  `TYPEFERRY_CONFORMANCE_TARGET=all npm run test:integration -- src/test/conformance/ir-protocol.integration.spec.ts`
  passed `102/102` tests (`34` TS, `34` Python, `34` Go), including consecutive
  `POST /__test/configure` reset isolation across rooms, caches, and rate limits.
- **A4 (Negative harness self-tests): Passed.**
  `wire-driver.self-test.unit.spec.ts` (`6/6`) verified `ws.expectNoFrame`,
  `ws.expectClose`, HTTP status/header/matcher mismatches, capability gating,
  and configure errors fail loudly against a misbehaving mock server.
- **A5 (Shared security & boundary scenarios): Passed.** All 10 security
  scenarios under `docs/conformance/specs/protocol/security/` passed identically
  across TS, Python, and Go (`just verify-shared-fixtures`).
- **A6 (Native `unit-table` runners & zero new deps): Passed.**
  `ir-unit-tables.unit.spec.ts` (`46/46`), Python `pytest tests/conformance`
  (`46/46`), and Go `go test -count=1 ./ejson ./redistransport ./runtime ./auth`
  all passed. `git diff` confirmed `package.json`, `package-lock.json`,
  `pyproject.toml`, `go.mod`, and `go.sum` are unchanged.
- **A7 (Control-plane isolation): Passed.** `npm run build && node ../scripts/verify-release-package.mjs`
  verified `typeferry@0.18.0` (`625` files, zero `dist/test/` or `/__test/`
  routes). `rg` confirmed zero `/__test/` references in `typeferry-py/src/typeferry/`
  and non-`cmd/` Go packages.
- **A8 (CI matrix & docs): Passed locally and in hosted GitHub Actions CI.**
  `pytest scripts -q` (`29/29`), `just verify-shared-fixtures`, Python full
  suite (`330` passed, `ruff`, `mypy`), Go full suite (`gofmt`, `go vet`,
  `go test ./...`, `go test -race ./...`), TS `eslint` & `tsc --noEmit`, and
  cross-language TS `Client` suites (`32/32`) all passed locally. Hosted GitHub
  Actions workflows on `main` (`9033ef5`) passed: `CI` run `47009385732`
  (including `Conformance (ts)`, `Conformance (py)`, and `Conformance (go)`),
  `Security` run `47009386354`, `CodeQL` run `47009385519`, and
  `OpenSSF Scorecard` run `47009385532`.

### Discoveries during implementation

1. **Fixed**: `typeferry-py/src/typeferry/auth/device_info.py` classified
   Android phones (e.g. `Pixel 8`) as `"unknown"` instead of `"mobile"` because
   `ua-parser` reports the concrete model family rather than `"Android"`.
   Fixed in `f89ebc9`.
2. **Fixed**: `typeferry-py/scripts/conformance_server.py` set `proxy_headers=False`
   on Uvicorn so loopback tests do not trust spoofed `X-Forwarded-For` headers.
3. **Resolved in follow-up spec**: When a WebSocket frame has `t: "rpc"` with a
   missing or non-string `id` (e.g. `{"t":"rpc"}` or
   `{"t":"rpc","id":123,"method":"inspect"}`), Python dropped the frame while
   TypeScript (`isRpcMessage`) and Go (`dispatcher.go`) still dispatched it.
   Resolved normatively across `PROTOCOL.md`, TypeScript, and Go in
   `specs/2026-12-02-declarative-test-ir-tier2-and-parity.md` (`13028b7`).

### Skipped checks

- None for Tier 1 acceptance criteria (`A1`–`A8`). Full hosted `CI` ran
  `CI (typeferry-ts)`, `CI (typeferry-py)`, `CI (typeferry-go)`,
  `CI (template)`, and `Conformance (ts|py|go)` on `9033ef5`.
