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
    - b09916a
    - 13028b7
    - f85ab2f
    - b13fe25
    - ba9def5
    - 6169303
    - 9033ef5
  pull-request:
---

# `TFTest IR v1` Tier 2 Expansion, Protocol Parity, and Duplicate Pruning

## Outcome

Complete TypeFerry's declarative conformance rollout by (1) harmonizing
malformed WebSocket `t: "rpc"` and `t: "rpc:void"` envelope validation across
`PROTOCOL.md`, TypeScript, Python, and Go; (2) adding shared JWT unit tables
and live Redis pub/sub cluster propagation IR scenarios; (3) pruning redundant
imperative security assertions now owned by `TFTest IR v1` while keeping
language-specific whitebox checks; (4) adding Tier 2 pure TypeScript
declarative tables for Minimongo, MongoDB live-view ordered windows, and client
state transitions; and (5) verifying hosted GitHub Actions CI across all jobs.

## Problem and evidence

1. **WebSocket malformed RPC envelope drift**: During Tier 1 verification,
   `060-ws-uuid-collision-and-xff.ir.json` exposed a real disagreement on
   malformed `t: "rpc"` frames (`{"t":"rpc"}`, `{"t":"rpc","id":123,"method":"inspect"}`):
   Python drops frames missing a non-empty string `id` or `method`, whereas
   TypeScript (`isRpcMessage` in `typeferry-ts/src/utils/protocol.ts`) and Go
   (`prepareCall` in `typeferry-go/websocket/dispatcher.go`) still dispatch
   them with `undefined`/`""` IDs.
2. **Remaining Tier 1 contract gaps**: JWT sign/verify parity (`HS256`/`HS384`/`HS512`,
   `Bearer ` prefix, algorithm confusion, expiry, future `iat`) and live Redis
   pub/sub cluster delivery (unsigned, HMAC-signed, and tampered-frame drop)
   are not yet expressed as shared `TFTest IR v1` specs.
3. **Residual imperative duplication**: Portions of
   `typeferry-ts/src/server/transports/protocol-boundaries.unit.spec.ts`,
   `typeferry-py/tests/unit/test_security_regressions.py`, and Go's
   `httptransport/http_test.go` still repeat checks now covered by real-wire
   `docs/conformance/specs/protocol/security/` scenarios.
4. **Empty Tier 2 surface**: `docs/conformance/minimongo/` is an empty
   directory; pure Minimongo query/sorter/projection/modifier logic, MongoDB
   live-view window splicing (`window.ts`), and pure client helpers
   (`backend-origin.ts`, `idle-timer.ts`, `context-manager.ts`) are ideal
   candidates for declarative Tier 2 tables.

## Scope and non-goals

### In scope

- **WS malformed RPC/void validation parity**:
  - Document the explicit rejection rule in `PROTOCOL.md` §5.1.1–§5.1.2:
    `t: "rpc"` requires non-empty string `id` and non-empty string `method`;
    `t: "rpc:void"` requires non-empty string `method`; malformed frames MUST
    be dropped without executing a method or terminating the socket (if a valid
    non-empty string `id` is present on a malformed `rpc`, returning
    `Invalid Request` or dropping is normalized explicitly to one rule: **drop
    when `id` is missing/non-string/empty; when `id` is a valid non-empty
    string and `method` is missing/non-string/empty, reply `Invalid Request`** —
    matching Python's existing behavior).
  - Align `typeferry-ts` (`protocol.ts` + `websocket-transport.ts`) and
    `typeferry-go` (`websocket/dispatcher.go`) to match `PROTOCOL.md`.
  - Add malformed `{"t":"rpc"}`, `{"t":"rpc","id":123,"method":"inspect"}`,
    and `{"t":"rpc","id":"bad-m","method":123}` checks to
    `docs/conformance/specs/protocol/security/060-ws-uuid-collision-and-xff.ir.json`.
- **Shared JWT `unit-table` (`auth.jwt_roundtrip`)**:
  - Relative-offset (`iatOffsetSec`, `expOffsetSec`) deterministic sign/verify
    cases covering valid HS256/HS384/HS512, `Bearer ` stripping, wrong secret,
    algorithm confusion, expired token, and future `iat` beyond 5s clock skew
    across TS, Python, and Go.
- **Live Redis cluster propagation (`protocol-scenario`, `requires: ["redis"]`)**:
  - Extend `TFTest IR v1` schema and wire driver with `redis.publishRaw` and
    `redis.publishEnvelope`, plus `serverOptions.redisEnabled` and
    `serverOptions.redisSigningSecret`, with live Redis attachment in the TS,
    Python, and Go `/__test/configure` control planes when `REDIS_URL` /
    `TYPEFERRY_TEST_REDIS_URL` is configured.
  - Add `docs/conformance/specs/protocol/redis/010-cluster-inbound-and-exclude.ir.json`
    and `020-cluster-hmac-signed-and-tamper-drop.ir.json` verifying unsigned
    propagation, `excludeUuid` filtering, signed HMAC delivery, and
    tampered/unsigned drop over a live Redis instance.
- **Safe pruning of duplicate imperative tests**:
  - Remove only exact cross-language duplicates in TS/Py/Go tests whose exact
    assertions are now enforced by `docs/conformance/specs/protocol/security/`
    and `docs/conformance/specs/unit/`. Preserve every language-specific
    whitebox, race, streaming, and internal-callback check.
- **Tier 2 TypeScript pure declarative tables**:
  - Store TypeScript-only Tier 2 tables under `docs/conformance/specs/unit-ts/`
    (separate from cross-language `docs/conformance/specs/unit/` so Python and
    Go native runners execute 100% of `specs/unit/` with zero skips).
  - Add `docs/conformance/specs/unit-ts/minimongo/` (`minimongo.matcher`,
    `minimongo.sorter`, `minimongo.projection`, `minimongo.modifier`) and
    remove the empty `docs/conformance/minimongo/` placeholder.
  - Add `docs/conformance/specs/unit-ts/mongodb-live/` (`mongodb.live_window`)
    covering window normalization, splice derivation, and splice application.
  - Add `docs/conformance/specs/unit-ts/client-state/` (`client.backend_origin`,
    `client.context_transitions`) covering pure client origin resolution and
    `ContextManager` state transitions without mocking private methods.
- **Hosted CI verification & sign-off**:
  - Push all commits to `main`, wait for hosted GitHub Actions (`CI` including
    `ci-conformance` matrix `ts`/`py`/`go`, `CodeQL`, `Security`), and update
    both specs to `status: shipped` once green.

### Explicit non-goals

- Converting React hooks, WorkOS SDK integration, MongoDB driver integration,
  CLI/iOS tooling, `*.type-test.ts`, or fuzzers into `TFTest IR v1`.
- Adding new npm, Python, or Go dependencies.
- Adding a custom textual `.tfspec` DSL.

## Contracts

### 1. Normative WS envelope validation (`PROTOCOL.md` §5.1)

```text
Incoming JSON object on /typeferry-ws
  ├── t == "rpc"
  │     ├── id is non-empty string AND method is non-empty string -> dispatch RPC
  │     ├── id is non-empty string AND method invalid             -> reply rpc:res { id, error: "Invalid Request" }
  │     └── id missing / non-string / empty                       -> ignore frame (no response, keep socket open)
  └── t == "rpc:void"
        ├── method is non-empty string                            -> dispatch void RPC (no response)
        └── method missing / non-string / empty                   -> ignore frame (no response, keep socket open)
```

### 2. Live Redis scenario gating

- `protocol-scenario` specs with `requires: ["redis"]` execute whenever
  `REDIS_URL` or `TYPEFERRY_TEST_REDIS_URL` is set in the environment.
- Each conformance server advertises `"redis"` in `GET /__test/capabilities`
  only when a live Redis URL is configured in its environment, and connects its
  normal `RedisTransport` / `redistransport.Adapter` during `POST /__test/configure`
  when `setup.serverOptions.redisEnabled: true`.
- `ci-conformance` attaches a Redis 7.4 service container so live Redis IR
  scenarios execute on every backend in CI with zero skips.

### 3. Tier 2 pure TypeScript `unit-table` operations

Added to `ir-schema.ts` and `tftest-ir-v1.schema.json` (with
`additionalProperties: false`):

- `auth.jwt_roundtrip` (cross-language: TS, Python, Go)
- `minimongo.matcher`, `minimongo.sorter`, `minimongo.projection`,
  `minimongo.modifier` (TS)
- `mongodb.live_window` (TS)
- `client.backend_origin`, `client.context_transitions` (TS)

## Security and data

- Tightening WS `t: "rpc"` and `t: "rpc:void"` envelope validation closes a
  type-confusion / empty-ID dispatch gap in TypeScript and Go, aligning both
  with Python and `PROTOCOL.md` §5.1.
- No production dependencies, persisted formats, or control-plane trust
  boundaries change. Live Redis test publishing uses only the ephemeral test
  Redis URL supplied via environment variables.

## Acceptance criteria

| ID | Observable acceptance criterion | Verification method |
|---|---|---|
| B1 | `PROTOCOL.md` §5.1 documents strict WS `rpc` / `rpc:void` envelope validation, and TS, Python, and Go all reject missing/non-string `id` and `method` identically without dropping the connection. | `060-ws-uuid-collision-and-xff.ir.json` across `ts`, `py`, and `go`, plus focused TS/Go unit tests. |
| B2 | Shared `auth.jwt_roundtrip` unit table passes across TS, Python, and Go covering HS256/HS384/HS512, `Bearer ` prefix, wrong secret, algorithm mismatch, expiry, and future `iat`. | `ir-unit-tables.unit.spec.ts`, `pytest tests/conformance`, and `go test ./auth`. |
| B3 | Live Redis cluster propagation scenario (`requires: ["redis"]`) passes over real Redis against TS, Python, and Go covering unsigned broadcast, `excludeUuid`, signed HMAC delivery, and tampered/unsigned rejection. | `scripts/run-with-redis.sh` executing `TYPEFERRY_CONFORMANCE_TARGET=all` `ir-protocol.integration.spec.ts` and `ci-conformance` with Redis service. |
| B4 | Redundant imperative security/codec assertions duplicated by `TFTest IR v1` are pruned cleanly without losing any language-specific whitebox coverage. | Full TS, Python, and Go test suites plus diff inspection of pruned tests. |
| B5 | Tier 2 declarative unit tables for Minimongo (`matcher`, `sorter`, `projection`, `modifier`), MongoDB live-view windows (`window.ts`), and client state (`backend-origin`, `context-manager`) validate against `tftest-ir-v1.schema.json` and pass in `typeferry-ts`. | `ir-schema.unit.spec.ts` and `ir-tier2-tables.unit.spec.ts`, plus removal of empty `docs/conformance/minimongo/`. |
| B6 | Hosted GitHub Actions (`CI` including `ci-conformance` matrix `ts`, `py`, `go` with Redis, plus `CodeQL` and `Security`) pass on `main`, and both Tier 1 and Tier 2 specs are marked `status: shipped`. | `gh run watch` / `gh run view` on pushed `main` commits. |

## Risks and recovery

- **Risk**: Tightening `isRpcMessage` in TypeScript could break existing unit tests that construct partial mock RPC objects without `id` or `method`.
  - *Mitigation*: Run the full `typeferry-ts` unit suite after updating `protocol.ts` and update any synthetic test inputs that intentionally omitted required protocol fields only if they contradict `PROTOCOL.md`.
- **Risk**: Live Redis pub/sub subscription readiness race during `POST /__test/configure`.
  - *Mitigation*: `POST /__test/configure` awaits Redis subscription confirmation before returning `200 {"ok": true}` on all three backends.
- **Rollback**: Each milestone commits atomically; individual phases can be reverted cleanly.

## Execution checklist

- [x] Record Tier 1 decision under `decisions/2026-12-02-declarative-test-ir.md`.
- [x] Update `PROTOCOL.md`, `typeferry-ts`, `typeferry-go`, and `060-ws-uuid-collision-and-xff.ir.json` for strict WS `rpc`/`rpc:void` envelope validation.
- [x] Add `auth.jwt_roundtrip` schema, IR table, and TS/Python/Go native unit-table runners.
- [x] Add live Redis cluster propagation support (`redis.publishRaw`, `redis.publishEnvelope`, control-plane Redis wiring, `010-cluster-inbound-and-exclude.ir.json`, `020-cluster-hmac-signed-and-tamper-drop.ir.json`, CI Redis service) and verify locally with `scripts/run-with-redis.sh`.
- [x] Prune redundant imperative security/codec duplicates in TS, Python, and Go while preserving language-specific whitebox checks.
- [x] Add Tier 2 Minimongo, MongoDB live-view window, and client state declarative tables under `docs/conformance/specs/unit-ts/` + runner, and remove empty `docs/conformance/minimongo/`.
- [x] Push `main`, verify hosted GitHub Actions CI, and mark both specs `status: shipped`.

## Verification results

Implementation commits: `b09916a` (decision + spec), `13028b7` (WS RPC envelope
parity), `f85ab2f` (`auth.jwt_roundtrip` unit table), `b13fe25` (live Redis
cluster propagation + HMAC scenarios + CI Redis service), `ba9def5` (redundant
imperative duplicate pruning), `6169303` (Tier 2 Minimongo tables), `9033ef5`
(Tier 2 MongoDB live-window and client transition tables).

- **B1 (WS `rpc` / `rpc:void` strict envelope validation): Passed.**
  `PROTOCOL.md` §5.1.1–§5.1.2, `typeferry-ts/src/utils/protocol.ts`,
  `typeferry-ts/src/server/transports/websocket-transport.ts`, and
  `typeferry-go/websocket/dispatcher.go` enforce strict non-empty string `id`
  and `method` rules. `060-ws-uuid-collision-and-xff.ir.json` passed identically
  across `ts`, `py`, and `go`.
- **B2 (`auth.jwt_roundtrip` unit table): Passed.**
  `docs/conformance/specs/unit/auth-primitives/030-jwt-roundtrip.ir.json`
  (9 cases) passed in `ir-unit-tables.unit.spec.ts` (`55/55` total cross-lang
  cases), `pytest tests/conformance` (`55/55`), and Go `go test -count=1 ./auth`.
- **B3 (Live Redis cluster propagation & HMAC IR scenarios): Passed.**
  `010-cluster-inbound-and-exclude.ir.json` and
  `020-cluster-hmac-signed-and-tamper-drop.ir.json` passed over live ephemeral
  Redis via `just verify-shared-fixtures` (`108/108` wire tests: `36` TS, `36`
  Python, `36` Go) and in hosted `CI` `Conformance (ts|py|go)` against Redis 7.4.
- **B4 (Redundant imperative duplicate pruning): Passed.**
  Removed exact duplicates in `typeferry-ts/src/server/transports/redis-transport.unit.spec.ts`,
  `typeferry-py/tests/unit/test_security_regressions.py`, and
  `typeferry-go/redistransport/fixtures_test.go` while retaining whitebox,
  concurrency, and error-path tests. Full TS lint/typecheck/build, Python
  (`ruff`, `mypy`, `pytest -q`), and Go (`gofmt`, `go vet`, `go test ./...`,
  `go test -race ./...`) suites passed.
- **B5 (Tier 2 TypeScript declarative tables): Passed.**
  Added 7 `.ir.json` files (40 test cases) under `docs/conformance/specs/unit-ts/`
  (`minimongo`, `mongodb-live`, `client-state`) and removed empty
  `docs/conformance/minimongo/`. All 51 `.ir.json` files passed
  `ir-schema.unit.spec.ts` (`5/5`) and `ir-tier2-tables.unit.spec.ts` (`40/40`).
  Zero manifest dependencies added (`package.json`, `pyproject.toml`, `go.mod`,
  `template/package.json` unchanged). `scripts/verify-release-package.mjs`
  verified `625` allowed package files and zero `/__test/` leaks.
- **B6 (Hosted GitHub Actions CI on `main` & shipped status): Passed.**
  All workflows on `9033ef5ae44c646e93b9ba5f2b47e378331e33c8` succeeded:
  - `CI` (`47009385732`): `CI (typeferry-ts)`, `CI (typeferry-py)`,
    `CI (typeferry-go)`, `CI (template)`, `Conformance (ts)` (38s),
    `Conformance (py)` (59s), `Conformance (go)` (56s) — all `success`.
  - `Security` (`47009386354`): Semgrep, Go Parser Fuzzing, OSV-Scanner,
    Gitleaks, Zizmor — all `success`.
  - `CodeQL` (`47009385519`): `success`.
  - `OpenSSF Scorecard` (`47009385532`): `success`.

### Plan deviations

- Split the live Redis scenario into two focused files
  (`010-cluster-inbound-and-exclude.ir.json` and
  `020-cluster-hmac-signed-and-tamper-drop.ir.json`) and added `redis.publishEnvelope`
  so signed HMAC envelopes compute deterministic signatures in the driver rather
  than hard-coding signatures.
- Placed Tier 2 TS-only tables in `docs/conformance/specs/unit-ts/` instead of
  `docs/conformance/specs/unit/` so Python and Go unit-table runners execute
  100% of `docs/conformance/specs/unit/` without filtering or skipping.
