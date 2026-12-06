---
status: shipped
project: typeferry
project-root: /Users/leonardo/Repositories/typeferry
created: 2026-12-06
updated: 2026-12-06
owner: repository security and conformance
related-specs:
  - specs/2026-11-25-monorepo-security-hardening.md
  - specs/2026-11-26-p2-security-hardening-and-parity.md
  - specs/2026-12-02-declarative-test-ir.md
  - specs/2026-12-02-security-ci-hardening.md
  - specs/2026-12-02-workos-auth-plugin.md
  - specs/2026-12-04-sqlite-live-plugin.md
  - specs/2026-12-04-browser-default-origin-and-render-deployment.md
  - specs/2026-12-05-workos-local-identity-native-and-cluster.md
decision:
supersedes:
superseded-by:
implementation:
  commits:
    - a0bf981
    - 3e6fe2a
    - 8ce799e
    - e8303e3
    - a59ab3d
    - e3856ce
    - 1dc0e14
    - 4eac34b
    - cfa277c
    - 05eeb9f
  pull-request:
---

# Security Assurance and Verification Program

## Outcome

Establish a four-slice security assurance program for TypeFerry (`typeferry-ts`,
`typeferry-py`, `typeferry-go`, and `template`) so each slice can be approved,
implemented, verified, and shipped independently: (1) auditing post-hardening
surfaces shipped December 2–5, (2) publishing a drift-checked Threat Model and
Security Assurance Matrix, (3) adding stateful cross-runtime differential
fuzzing on top of `TFTest IR v1`, and (4) establishing continuous multi-runtime
fuzzing, third-party audit readiness, and an optional isolated DAST
(Dynamic Application Security Testing) reference-app harness.

## Problem and evidence

TypeFerry already enforces substantial protocol, runtime, and supply-chain
security controls:

- **Cross-runtime P0/P1/P2 hardening:**
  `specs/2026-11-25-monorepo-security-hardening.md` and
  `specs/2026-11-26-p2-security-hardening-and-parity.md` closed protocol, EJSON,
  WebSocket, rate-limiter, JWT, and Redis signing defects across runtimes.
- **CI and supply-chain trust:**
  `specs/2026-12-02-security-ci-hardening.md`, `.github/workflows/security.yml`,
  `.github/workflows/codeql.yml`, `.github/workflows/scorecard.yml`,
  `.github/workflows/release.yml`, `.semgrep/typeferry-invariants.yml`, and
  `SECURITY.md` enforce SHA-pinned workflows, Zizmor, Gitleaks, OSV-Scanner,
  OpenSSF Scorecard, SLSA provenance/SBOM attestations, Ruff `S`, `gosec`,
  Semgrep invariants, and Go parser fuzzing (`ejson`, `websocket`, `auth`,
  `httptransport`).
- **Declarative cross-language conformance:** `TFTest IR v1`
  (`docs/conformance/README.md`, `docs/conformance/schema/tftest-ir-v1.schema.json`,
  and 10 wire security scenarios under `docs/conformance/specs/protocol/security/`)
  drives real loopback TypeScript, Python, and Go servers through one shared
  wire driver (`typeferry-ts/src/test/conformance/wire-driver.ts`).

Four assurance gaps remain:

1. **Unaudited post-hardening surfaces (Dec 2–5):**
   Three major feature sets landed after the November 25–26 security audits and
   December 2 CI hardening spec:
   - WorkOS auth plugin and native iOS / Capacitor BFF (`typeferry-ts/src/workos/`,
     `specs/2026-12-02-workos-auth-plugin.md`,
     `specs/2026-12-05-workos-local-identity-native-and-cluster.md`).
   - SQLite live plugin (`typeferry-ts/src/sqlite/`,
     `specs/2026-12-04-sqlite-live-plugin.md`).
   - Zero-config browser default origins and dev WebSocket proxy
     (`typeferry-ts/src/client/backend-origin.ts`,
     `typeferry-ts/src/application/proxy.ts`,
     `specs/2026-12-04-browser-default-origin-and-render-deployment.md`).
2. **Fragmented security claims:** Trust boundaries, host responsibilities, and
   links from threats to executable CI proofs are dispersed across
   `PROTOCOL.md`, `SECURITY.md`, `.semgrep/typeferry-invariants.yml`, and
   historical specs with no automated drift check.
3. **No stateful cross-runtime differential fuzzing:** Go parser fuzz targets
   exercise isolated packages, and `wire-driver.ts` replays fixed `TFTest IR v1`
   scenarios, leaving randomized multi-client attack interleavings across
   `typeferry-ts`, `typeferry-py`, and `typeferry-go` untested.
4. **External proof and adversarial testing gaps:** There is no scheduled
   cross-runtime stateful fuzzing cadence, no scoped third-party audit
   readiness brief, and no documented policy/runbook for running an isolated
   DAST harness against a live TypeFerry reference application.

### Material uncertainty and deferral gates

- **Dev-only property-based testing dependencies (Slice 4):** Whether Slice 4
  introduces dev-only libraries such as `fast-check` (TypeScript) or
  `hypothesis` (Python) for nightly parser fuzzing requires explicit approval
  before modifying any manifest or lockfile (`docs/runbooks/update-dependency.md`).
- **Optional grey-box DAST execution (Slice 4):** Whether an operator runs the
  isolated reference-app DAST harness (and which scanner runs inside it) is
  opt-in and strictly separated from developer hosts and CI defaults.

## Scope and non-goals

### In scope

- **Slice 1:** Targeted white-box security audit, defect remediation,
  regression tests, and Semgrep invariant rules for WorkOS BFF/native auth,
  SQLite live queries, and browser default-origin/dev proxy behavior.
- **Slice 2:** Authoritative Threat Model (`docs/security/threat-model.md`),
  Security Assurance Matrix (`docs/security/assurance-matrix.md`), and a
  zero-dependency CI drift verifier.
- **Slice 3:** Seeded, deterministic, stateful cross-runtime differential fuzzer
  layered on `TFTest IR v1` (`wire-driver.ts` + `/__test/*` control plane) with
  delta minimization to schema-valid `.ir.json` reproducers.
- **Slice 4:** Scheduled multi-runtime CI fuzzing in
  `.github/workflows/security.yml`, third-party audit readiness brief
  (`docs/security/audit-readiness.md`), and an isolated reference-app DAST
  harness runbook (`docs/runbooks/security-dast-harness.md`).

### Non-goals

- Breaking changes to `PROTOCOL.md` v2 unless a slice discovers a confirmed
  security defect; any wire change must follow `docs/runbooks/protocol-changes.md`.
- Adding production runtime dependencies to `typeferry-ts`, `typeferry-py`,
  `typeferry-go`, or `template`.
- Running unverified third-party autonomous offensive containers or forked
  pentest tools on developer hosts or against external networks.
- Coupling TypeFerry repository checks or release workflows to external
  downstream consumer repositories.

## Design

Each slice is scoped as an independent unit with its own acceptance gate and
commits. Slices 1 and 2 can proceed in parallel or sequentially. Slice 3 depends
only on the existing `TFTest IR v1` infrastructure (`just verify-shared-fixtures`)
and feeds newly proven invariant IDs back into Slice 2's matrix. Slice 4 builds
on Slices 2 and 3 to operationalize continuous fuzzing and external review.

```text
Slice 1: Post-Hardening Audit              Slice 2: Threat Model & Assurance Matrix
(WorkOS, SQLite Live, Default Origin)      (docs/security/* + CI drift verifier)
             \                                         /
              +-------------------+-------------------+
                                  |
                                  v
             Slice 3: Stateful Cross-Runtime Differential Fuzzer
             (TFTest IR v1 wire-driver + TS/Py/Go loopback servers)
                                  |
                                  v
             Slice 4: Continuous Fuzzing & External Proof Readiness
             (Nightly CI sweeps, Audit Brief, Optional Isolated DAST Harness)
```

## Contracts

### Slice 1 — Post-Hardening Surface Security Audit

- **Target surfaces:**
  - WorkOS BFF and native iOS/Capacitor auth:
    `typeferry-ts/src/workos/server/{plugin,routes,cookies,webhooks,ticket-store,revocation-store,redis-stores,cluster-revocation,channels,rbac}.ts`
    and `typeferry-ts/src/workos/react/workos-provider.tsx`.
  - SQLite live plugin:
    `typeferry-ts/src/sqlite/server/{engine,observer,publication,source,sqlite}.ts`
    and `typeferry-ts/src/sqlite/{client,identity,window}.ts`.
  - Zero-config browser origins and dev WebSocket proxy:
    `typeferry-ts/src/client/backend-origin.ts`,
    `typeferry-ts/src/client/client.ts`,
    `typeferry-ts/src/client/client-socket.ts`, and
    `typeferry-ts/src/application/proxy.ts`.
- **Mandatory invariants verified by source review and adversarial tests:**
  - **WorkOS:** `redirectUris` uses exact allowlist matching with no open
    redirect or scheme confusion; PKCE S256 verifier binds to authorization
    flow; originless `POST` CSRF exceptions apply strictly when `native` is
    enabled and only to scoped native endpoints; single-use WebSocket tickets
    consume atomically with finite TTL and bounded store size; `wos-session`
    cookies enforce `HttpOnly`, `Secure`, `SameSite`, and scoping; webhook
    signatures verify before dispatch with replay protection; Redis revocation
    and ticket keys isolate namespaces and honor optional HMAC-SHA256
    envelopes; `resolveLocalUser` never lets mutable local user records
    overwrite immutable `workosUser` / `workosUserId` claims.
  - **SQLite live:** all client-influenced filters, cursors, and identifiers
    use parameterized queries or strict allowlisted identifiers (zero SQL
    injection); authorization checks run on both initial subscribe and live
    resync/invalidation; windows and active subscriptions enforce bounded
    memory/row limits; row hydration strips or rejects `__proto__` / prototype
    keys.
  - **Browser default origin & dev proxy:** `resolveDefaultBrowserBackend()`
    rejects `'null'` and non-`http:`/`https:` origins; `resolveBackendOrigins`
    rejects credentials, paths, queries, and fragments on `ws:`/`wss:` origins
    without echoing secrets in error text; `/typeferry-ws` upgrade tunneling in
    `typeferry-ts/src/application/proxy.ts` stays scoped to `typeferry develop`
    and never widens production server upgrade paths.
- **Deliverables:** root-cause fixes for any confirmed defects, targeted
  adversarial regression tests in the corresponding `*.unit.spec.ts` /
  `*.integration.spec.ts` files, and new `.semgrep/typeferry-invariants.yml`
  rules for statically checkable boundaries.

### Slice 2 — Threat Model & Executable Security Assurance Matrix

- **Deliverables:**
  - `docs/security/threat-model.md`: documents trust boundaries (browser/native
    client, reverse proxy, HTTP/WS server, Redis/Valkey cluster, MongoDB/SQLite
    stores, WorkOS/OAuth identity providers, CI/release supply chain), attacker
    models, TypeFerry framework guarantees, and host-application
    responsibilities.
  - `docs/security/assurance-matrix.md`: canonical mapping from stable invariant
    IDs (`TF-SEC-001`, ...) to threat category, `PROTOCOL.md` or plugin contract
    reference, enforcement owner, and executable proof (`TFTest IR v1` spec ID,
    unit/integration test path, Go fuzz target, Semgrep rule ID, or CI job).
  - `scripts/verify-security-assurance-matrix.py` (with unit tests in
    `scripts/test_security_assurance_matrix.py`): zero-dependency checker wired
    into CI that fails whenever a referenced path, `TFTest IR v1` spec ID,
    Semgrep rule ID, or workflow job in `docs/security/assurance-matrix.md` is
    missing or drifted.
  - Navigation cross-links in `SECURITY.md`, `README.md`, and
    `docs/agents/README.md`.

### Slice 3 — Stateful Cross-Runtime Differential Fuzzer on `TFTest IR v1`

- **Zero-dependency architecture:** Deterministic seeded PRNG (for example,
  Mulberry32) in `typeferry-ts/src/test/conformance/differential-fuzzer.ts`
  driving `ts-conformance-server.ts`,
  `typeferry-py/scripts/conformance_server.py`, and
  `typeferry-go/cmd/typeferry-conformance-server/main.go` over real loopback
  sockets via existing `wire-driver.ts` primitives and `/__test/*` control
  endpoints (`capabilities`, `configure`, `emit`, `inspect`).
- **Action alphabet:** HTTP `POST /__h` requests (valid, missing `payload`,
  malformed EJSON, oversized bodies, `Origin`/header permutations, anonymous
  cache probes), WebSocket `/__w` upgrades (valid/invalid `Origin`, colliding
  `?uuid=`, `?token=` when `allowQueryToken: false`), WebSocket frames (`rpc`,
  `rpc:void`, `rpc:on` with UTF-8 and `:` delimiter payloads, `rpc:logout`,
  malformed JSON/EJSON, oversized frames), server `POST /__test/emit` triggers,
  rate-limit bursts, and abrupt client disconnects/reconnects.
- **Three mandatory oracles:**
  1. *Resilience & resource-cleanup oracle:* every step finishes within an
     explicit per-action timeout, zero backend crashes or unhandled exceptions
     occur, and after closing all clients `POST /__test/inspect` reports zero
     active clients and zero leaked rooms.
  2. *Security state-machine oracle:* unauthenticated or post-`rpc:logout`
     clients never receive protected or user-scoped events; delimiter-injected
     channel names never collide with protected or user-scoped rooms;
     unauthenticated `?uuid=` collisions never evict active sessions;
     authenticated method outputs never leak through anonymous method caches.
  3. *Cross-runtime differential oracle:* normalized HTTP status/error
     classes, WebSocket close codes, authentication states, and event-delivery
     sets match across `typeferry-ts`, `typeferry-py`, and `typeferry-go`,
     permitting only explicitly documented variances in `PROTOCOL.md` (such as
     HTTP response `Content-Type` header variance).
- **Reproducibility & minimization:** Runs log `TYPEFERRY_FUZZ_SEED`; on any
  oracle failure, a deterministic delta-minimizer shrinks the failing action
  trace and emits a schema-valid `TFTest IR v1` `.ir.json` reproducer validated
  against `docs/conformance/schema/tftest-ir-v1.schema.json` in a temporary
  path so confirmed defects convert directly into permanent regression specs
  under `docs/conformance/specs/protocol/security/`.
- **Execution budgets:** Fast deterministic smoke seeds via a `just` recipe
  (bounded under 60 seconds) plus configurable seed/step budgets for deeper
  scheduled runs.

### Slice 4 — Continuous Multi-Runtime Fuzzing & External Proof Readiness

- **Scheduled CI fuzzing (`.github/workflows/security.yml`):** Add a
  `schedule` / `workflow_dispatch` job executing the Slice 3 cross-runtime
  differential fuzzer across randomized seeds alongside expanded Go parser
  fuzzing and seeded TypeScript/Python parser fuzz suites. Keep all workflow
  actions pinned to full commit SHAs and permissions restricted to
  `contents: read`. Any proposal to add dev-only `fast-check` or `hypothesis`
  packages requires explicit approval at Slice 4 kickoff.
- **Third-Party Audit Readiness Brief (`docs/security/audit-readiness.md`):**
  Scope manifest (supported packages, release tarball verification via
  `gh attestation verify`), architecture entry points, trust boundaries,
  reproducible build/test commands, and out-of-scope exclusions.
- **Optional Isolated Reference-App DAST Runbook
  (`docs/runbooks/security-dast-harness.md`):** Documents how an authorized
  operator runs an ephemeral, network-isolated container stack (`template/` +
  fake WorkOS provider + SQLite live + Redis) with zero host mounts and
  disposable dummy secrets for grey-box HTTP/auth testing. Explicitly forbids
  running unverified autonomous pentest forks on developer hosts.

## Security and data

- `/__test/*` control-plane endpoints remain strictly isolated to test
  conformance entrypoints outside shipped runtime artifacts
  (`docs/conformance/README.md`).
- Differential fuzzers and optional DAST harnesses bind exclusively to loopback
  or isolated container networks, use synthetic credentials, and never access
  production data or host secrets.
- Confirmed vulnerabilities discovered in any slice receive fail-closed
  root-cause fixes, `PROTOCOL.md` / `docs/conformance/` updates when wire
  contracts change, and permanent regression tests.

## Acceptance criteria

### Slice 1 — Post-Hardening Surface Audit

- **S1-A1:** Every audit target across WorkOS BFF/native auth, SQLite live
  queries, and default-origin/dev proxy either satisfies its stated security
  invariants or has a root-cause fix and regression test merged.
- **S1-A2:** Statically enforceable invariants discovered during the Slice 1
  audit are codified in `.semgrep/typeferry-invariants.yml` and pass against the
  repository.
- **S1-A3:** All `typeferry-ts` lint, typecheck, unit, integration, and
  browser suites remain green after Slice 1 changes.

### Slice 2 — Threat Model & Assurance Matrix

- **S2-A1:** `docs/security/threat-model.md` explicitly defines every trust
  boundary, attacker capability, framework guarantee, and host responsibility.
- **S2-A2:** `docs/security/assurance-matrix.md` maps every critical security
  invariant ID to a concrete contract reference and at least one automated proof.
- **S2-A3:** `scripts/verify-security-assurance-matrix.py` passes on the
  committed matrix and fails deterministically in unit tests when an invariant
  points to a missing file, spec ID, Semgrep rule, or CI job.

### Slice 3 — Stateful Cross-Runtime Differential Fuzzer

- **S3-A1:** Running `differential-fuzzer.ts` with a fixed seed reproduces
  identical action traces and passes all three oracles across `typeferry-ts`,
  `typeferry-py`, and `typeferry-go` simultaneously.
- **S3-A2:** When a deliberate security or parity fault is injected into a test
  target, the fuzzer detects the violation, minimizes the failing trace, and
  emits a schema-valid `TFTest IR v1` reproducer passing
  `docs/conformance/schema/tftest-ir-v1.schema.json` validation.
- **S3-A3:** Every fuzz run tears down all clients/servers cleanly within
  bounded timeouts (`clientCount === 0`, zero leaked rooms, zero orphan
  processes).
- **S3-A4:** The smoke-seed suite finishes within its bounded `just` target
  runtime budget without flaking.

### Slice 4 — Continuous Fuzzing & External Proof Readiness

- **S4-A1:** `.github/workflows/security.yml` runs scheduled multi-runtime
  differential and parser fuzzing using SHA-pinned actions and least-privilege
  permissions, passing YAML and Zizmor validation.
- **S4-A2:** `docs/security/audit-readiness.md` matches actual repository
  paths, verification commands, and release attestation steps.
- **S4-A3:** `docs/runbooks/security-dast-harness.md` defines reproducible
  container isolation, dummy-credential boundaries, and safety gates without
  requiring unverified external images on developer machines.

## Risks and recovery

- **Non-determinism or flaky differential runs:** Mitigate with deterministic
  PRNG seeds, explicit per-step timeouts, `try`/`finally` server/socket
  teardown, and strict normalization of documented `PROTOCOL.md` variances.
- **False-positive differential failures:** Encode allowed protocol variances
  (such as HTTP `Content-Type` differences) in one table linked to
  `PROTOCOL.md`.
- **CI runtime inflation:** Keep PR/local fuzz smoke budgets under 60 seconds
  and reserve multi-seed sweeps for `schedule` / `workflow_dispatch`.
- **Rollback:** Each slice lands in independent atomic commits and can be
  reverted cleanly without disturbing prior slices or runtime wire contracts.

## Execution checklist

### Slice 1 — Post-Hardening Surface Audit
- [x] Audit `typeferry-ts/src/workos/` (redirect URIs, PKCE, originless POST CSRF, WS tickets, sealed cookies, webhooks, Redis cluster revocation, `resolveLocalUser`).
- [x] Audit `typeferry-ts/src/sqlite/` (parameterized queries, resync auth checks, window bounds, prototype-key safety).
- [x] Audit `typeferry-ts/src/client/backend-origin.ts`, `client.ts`, `client-socket.ts`, and `typeferry-ts/src/application/proxy.ts`.
- [x] Land root-cause fixes, adversarial regression tests, and `.semgrep/typeferry-invariants.yml` updates.

### Slice 2 — Threat Model & Assurance Matrix
- [x] Author `docs/security/threat-model.md`.
- [x] Author `docs/security/assurance-matrix.md`.
- [x] Implement `scripts/verify-security-assurance-matrix.py` and `scripts/test_security_assurance_matrix.py`, wire into CI, and link from `SECURITY.md`, `README.md`, and `docs/agents/README.md`.

### Slice 3 — Stateful Cross-Runtime Differential Fuzzer
- [x] Implement seeded generator, action executor, and three oracles in `typeferry-ts/src/test/conformance/differential-fuzzer.ts`.
- [x] Implement delta-minimizer and `TFTest IR v1` `.ir.json` reproducer emitter validated against `docs/conformance/schema/tftest-ir-v1.schema.json`.
- [x] Add self-test with synthetic fault injection and expose smoke `just` recipe.
- [x] Convert any uncovered bugs into permanent specs under `docs/conformance/specs/protocol/security/`. (No cross-runtime defects uncovered across 5x24 smoke seeds, rate-limit burst, and 10x60 stress seeds; synthetic faults exercised in unit self-tests.)

### Slice 4 — Continuous Fuzzing & External Proof Readiness
- [x] Add scheduled cross-runtime differential + parser fuzz job to `.github/workflows/security.yml` (`fuzz-multi-runtime`; zero new dev dependencies — `fast-check` / `hypothesis` declined by operator).
- [x] Author `docs/security/audit-readiness.md`.
- [x] Author `docs/runbooks/security-dast-harness.md`.

## Verification results

### Slice 1 — Post-Hardening Surface Audit (Passed on 2026-12-06)

- **Acceptance criteria:**
  - `S1-A1`: **Passed.** Remediated all confirmed gaps across WorkOS (`a0bf981`), SQLite live & dev proxy (`3e6fe2a`), and browser-origin handling with matching adversarial regression tests.
  - `S1-A2`: **Passed.** Added `typeferry-ts-workos-no-query-token-enabled`, `typeferry-ts-workos-no-weak-sec-fetch-site`, and `typeferry-ts-sqlite-client-no-node-imports` to `.semgrep/typeferry-invariants.yml`.
  - `S1-A3`: **Passed.** Full `typeferry-ts` lint, typecheck, unit, integration, browser, build, and dry-run package checks passed after all code edits.
- **Findings remediated:**
  - `typeferry-ts/src/workos/server/routes.ts`: tightened originless native `POST` CSRF check to require `Sec-Fetch-Site: same-origin` when present and verify `Referer` origin against `allowedOrigins`; recovered `sessionId` via `getLogoutUrl()` `session_id` fallback on `POST /logout` when the access-token JWT expired so revocation and WS eviction still fire.
  - `typeferry-ts/src/workos/server/plugin.ts`: rejected dangerous schemes (`javascript:`, `data:`, `vbscript:`, `file:`, `blob:`, `about:`), credentials, queries, and fragments in `native.redirectUris`; rejected control chars, whitespace, and semicolons in `routePrefix`; removed logged-out nodes from `nodesByWorkosUserId` on `ServerEvents.LOGOUT`.
  - `typeferry-ts/src/workos/server/cookies.ts`: validated RFC 6265 cookie names, `SameSite` policy, `path`, and `domain` against CRLF, whitespace, and semicolon injection.
  - `typeferry-ts/src/workos/server/redis-stores.ts`: reconstructed clean validated ticket records and verified nullable profile strings on consume to strip unexpected or `__proto__` keys.
  - `typeferry-ts/src/workos/server/cluster-revocation.ts`: rejected empty or whitespace-only `signingSecret` when explicitly supplied.
  - `typeferry-ts/src/sqlite/server/engine.ts`: enforced `publication.authorize()` re-validation even on cached resync keys, tore down subscriptions on resync authorization denial, and added defense-in-depth auth checks in `deliver()`.
  - `typeferry-ts/src/sqlite/window.ts`: replaced `splice` argument spreading with `slice`/`concat` and added non-object row guards in `applySqliteLiveWindowSplice`.
  - `typeferry-ts/src/application/proxy.ts`: sanitized `httpVersion`/`statusMessage` against CRLF, stripped `Transfer-Encoding`/`Connection` and forced `Connection: close` on non-101 upgrade rejections, and anchored `; Secure(?=;|$)` in cookie header normalization.
- **Executed checks (pinned Node `v24.19.0`, npm `11.17.0`):**
  - `npm run lint` (`eslint src/`): passed.
  - `npm run typecheck` (`tsc --noEmit`): passed.
  - `npm run test:unit`: 162 test files, 2,032 tests passed.
  - `../scripts/run-with-mongodb.sh ../scripts/run-with-redis.sh ... npm run test:integration`: 17 test files, 119 tests passed.
  - `npm run test:browser`: 5 test files, 25 tests passed.
  - `npm run build` and `npm pack --dry-run` (676 files, 418.9 kB): passed.
  - `docker run --rm --volume "$PWD:/src:ro" --workdir /src semgrep/semgrep:1.187.0@sha256:0c8dfa7aa1ca8c50233ec9110e8cd88d139dedd603d56507493f74c6f4b3e062 semgrep scan --config .semgrep/typeferry-invariants.yml --metrics=off --error`: 8 rules, 285 targets scanned, 0 findings.
  - `typeferry-py/.venv/bin/python -m pytest scripts/test_security_workflows.py -q`: 4 passed.
- **Disclosed pre-existing unrelated drift:**
  - `scripts/test_github_actions_ci.py::test_workflow_is_github_native` and `scripts/test_release_workflow.py::test_release_workflow_publishes_verified_github_tarball` failed because those older tests still assert `# v6` on `actions/checkout` while `.github/workflows/{ci,release}.yml` already use `# v7.0.1` (outside Slice 1 scope).

### Slice 2 — Threat Model & Assurance Matrix (Passed on 2026-12-06)

- **Acceptance criteria:**
  - `S2-A1`: **Passed.** `docs/security/threat-model.md` defines all 7 trust boundaries, 5 attacker classes, framework guarantees, and host-application responsibilities (`e8303e3`).
  - `S2-A2`: **Passed.** `docs/security/assurance-matrix.md` maps `TF-SEC-001` through `TF-SEC-018` across core protocol, plugins, client origins, Semgrep invariants, Go fuzz targets, and CI/supply-chain controls.
  - `S2-A3`: **Passed.** `scripts/verify-security-assurance-matrix.py` passes across all 18 invariants, enforces completeness over `.semgrep/typeferry-invariants.yml` and `docs/conformance/specs/protocol/security/*.ir.json`, and is wired as the SHA-pinned `assurance-matrix` job in `.github/workflows/security.yml`.
- **Executed checks:**
  - `python3 scripts/verify-security-assurance-matrix.py`: verified 18 security invariants cleanly.
  - `typeferry-py/.venv/bin/python -m pytest scripts/test_security_assurance_matrix.py scripts/test_security_workflows.py -q`: 6 passed (unit tests for positive verification, synthetic failure-injection drift checks, and workflow SHA/permission/job validation).

### Slice 3 — Stateful Cross-Runtime Differential Fuzzer (Passed on 2026-12-06)

- **Acceptance criteria:**
  - `S3-A1`: **Passed.** `differential-fuzzer.ts` drives identical deterministic seeded sequences simultaneously against live `typeferry-ts`, `typeferry-py`, and `typeferry-go` loopback servers and passes resilience, security state-machine, and differential parity oracles.
  - `S3-A2`: **Passed.** `differential-fuzzer.unit.spec.ts` injects synthetic post-logout room leak and cross-runtime `Origin` divergence faults, verifies delta minimization, and validates exported `.ir.json` reproducers against `ProtocolScenarioDocumentSchema` (`docs/conformance/schema/tftest-ir-v1.schema.json`).
  - `S3-A3`: **Passed.** Every trace tears down all sockets in `try`/`finally` and verifies `clientCount === 0` and zero leaked rooms via `POST /__test/inspect`; cleanup oracle violation detection is proven in unit tests.
  - `S3-A4`: **Passed.** `just verify-differential-fuzz` completes all 5x24 smoke seeds plus rate-limit burst across TS, Python, and Go in 1.61s.
- **Executed checks:**
  - `just verify-differential-fuzz` (`TYPEFERRY_CONFORMANCE_TARGET=all`): 6 tests passed across `[ts,py,go]` in 1.61s.
  - Stress run (`TYPEFERRY_CONFORMANCE_TARGET=all TYPEFERRY_FUZZ_SEEDS=1..10 TYPEFERRY_FUZZ_STEPS=60`): 11 tests passed across `[ts,py,go]` in 2.23s.
  - `typeferry-ts/`: `npm run test:unit -- src/test/conformance/`, `npm run lint`, and `npm run typecheck` (under Node `v24.19.0`, npm `11.17.0`).
  - `python3 scripts/verify-security-assurance-matrix.py` and `typeferry-py/.venv/bin/python -m pytest scripts/test_security_assurance_matrix.py scripts/test_security_workflows.py -q`.

### Slice 4 — Continuous Multi-Runtime Fuzzing & External Proof Readiness (Passed on 2026-12-06)

- **Acceptance criteria:**
  - `S4-A1`: **Passed.** `.github/workflows/security.yml` adds the `fuzz-multi-runtime` scheduled/manual job (`4eac34b`) using SHA-pinned actions, `step-security/harden-runner`, and `permissions: { contents: read }`, executing TypeScript EJSON fuzz/fuzzer self-tests, Python EJSON fuzz tests, and a 15-seed x 60-step multi-runtime differential sweep across `[ts,py,go]` with zero added dev dependencies. `scripts/test_security_workflows.py` asserts SHA pinning, least privilege, and job configuration.
  - `S4-A2`: **Passed.** `docs/security/audit-readiness.md` documents the verified release scope (`v0.21.0` SHA-256 + `gh attestation verify`), architecture surfaces across TS/Python/Go/`template/`, reproducible build/test/fuzz commands, and explicit exclusions, cross-linked from `SECURITY.md`, `README.md`, and `docs/agents/README.md`.
  - `S4-A3`: **Passed.** `docs/runbooks/security-dast-harness.md` defines an isolated, ephemeral Docker DAST harness procedure using `template/Dockerfile`, `template/compose.yaml` MongoDB settings, dummy secrets, and `createFakeWorkOS`, explicitly prohibiting unverified offensive agent images on developer workstations.
- **Executed checks:**
  - `cd typeferry-ts && mise exec -- node "$(mise which npm)" run test:unit -- src/ejson/ejson-fuzz.unit.spec.ts src/test/conformance/differential-fuzzer.unit.spec.ts`: 2 test files, 5 tests passed.
  - `typeferry-py/.venv/bin/python -m pytest typeferry-py/tests/unit/test_ejson_fuzz.py scripts/test_security_workflows.py -q`: 6 passed.
  - Scheduled 15-seed x 60-step differential fuzz sweep (`TYPEFERRY_CONFORMANCE_TARGET=all TYPEFERRY_FUZZ_STEPS=60 TYPEFERRY_FUZZ_SEEDS="101,202,303,404,505,202634000..202634009"`): 16 tests passed across `[ts,py,go]` in 3.43s.
  - `python3 scripts/verify-security-assurance-matrix.py`: verified 18 security invariants cleanly.
  - `typeferry-py/.venv/bin/python -m pytest scripts/test_security_assurance_matrix.py scripts/test_security_workflows.py -q`: verified matrix drift checks and workflow security controls.
- **Disclosed check status:**
  - Local `zizmor` CLI was not installed in the developer environment; CI runs `zizmorcore/zizmor-action` on `ubuntu-24.04` in `.github/workflows/security.yml`.

### Post-Ship Review, Retro, and Fix (rrf — 2026-12-06)

- **Findings remediated (`05eeb9f` and follow-up doc/lint commit):**
  - `typeferry-ts/src/application/proxy.ts`: split global `HEADER_CRLF_PATTERN` (`/[\r\n]/gu`) into non-global `HEADER_CRLF_PATTERN` (`/[\r\n]/u`) for `.test()` and global `HEADER_CRLF_STRIP_PATTERN` (`/[\r\n]/gu`) for `.replace()`, fixing a stateful `lastIndex` bypass across consecutive CRLF-injected headers; added unit regression coverage in `proxy.unit.spec.ts`.
  - `typeferry-ts/src/test/conformance/differential-fuzzer.ts`: bounded `runRpcWithEventDrain` strictly against `deadline - Date.now()` instead of clamping at `50ms`.
  - `scripts/verify-security-assurance-matrix.py`: parenthesized the concatenated f-string in `_validate_proof_token` so `ruff check` (`ISC004`) passes cleanly.
  - `docs/runbooks/security-dast-harness.md` & `docs/security/audit-readiness.md`: removed local developer checkout paths and YAML frontmatter mismatch, aligned `template/` DAST env vars (`CLIENT_ORIGIN`, `DATABASE_URL`, `SAMPLE_AUTH_TOKEN`) with `template/server/config/environment.ts`, corrected image/workflow references (`mongo:7.0@sha256:...`, `redis:7.4-alpine@sha256:...`, `.github/workflows/ci.yml`), and tightened audit table headers.
- **Executed post-fix checks:**
  - `npm run lint`, `npm run typecheck`, `proxy.unit.spec.ts` (6 tests), `differential-fuzzer.unit.spec.ts` (3 tests), `proxy.integration.spec.ts` (4 tests), and `just verify-differential-fuzz` (`[ts,py,go]`, 6 tests).
  - `ruff check` and `mypy` on `scripts/verify-security-assurance-matrix.py`, `python3 scripts/verify-security-assurance-matrix.py` (18 invariants), `pytest scripts/test_security_assurance_matrix.py scripts/test_security_workflows.py -q` (6 passed), local-path scan (`0` matches), and Markdown relative link check.
