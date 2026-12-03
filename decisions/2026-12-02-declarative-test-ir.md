---
status: accepted
project: typeferry
project-root: /Users/leonardo/Repositories/typeferry
created: 2026-12-02
updated: 2026-12-02
supersedes:
superseded-by:
related-specs:
  - specs/2026-12-02-declarative-test-ir.md
  - specs/2026-12-02-declarative-test-ir-tier2-and-parity.md
implementation:
  commits:
    - 4e8cd06
    - 953adfe
    - f855ea8
    - f89ebc9
    - 6d96ebd
    - 4109a68
    - 927beca
    - 13028b7
    - f85ab2f
    - b13fe25
    - ba9def5
    - 6169303
    - 9033ef5
  pull-request:
---

# Declarative Cross-Language Test IR (`TFTest IR v1`)

## Context

TypeFerry implements one wire protocol across TypeScript, Python, and Go.
Previously, cross-language conformance used 45 unvalidated JSON and NDJSON
fixtures executed by four independent per-language harnesses with uneven socket
fidelity (real sockets in TypeScript, Starlette `TestClient` in Python, and an
in-memory `fixtureSocket` in Go). Because legacy fixtures lacked multi-client
WebSocket and stateful HTTP primitives, teams duplicated thousands of lines of
imperative protocol-security tests across all three languages.

## Decision

Adopt `TFTest IR v1`, a strict canonical JSON Intermediate Representation
validated by a JSON Schema generated from `zod` in `typeferry-ts` with zero new
dependencies:

1. **Pure cross-language and deterministic contracts (`kind: "unit-table"`)**
   run in-process via thin native runners in TypeScript, Python, and Go.
2. **Stateful network protocol and security contracts (`kind: "protocol-scenario"`)**
   run over real loopback HTTP and WebSocket sockets via one shared TypeScript
   wire driver (`typeferry-ts/src/test/conformance/wire-driver.ts`) targeting
   test-only loopback `/__test/*` control planes on each backend server.
3. **Host-language tests remain native** for UI adapters (React), compile-time
   type tests (`*.type-test.ts`), fuzzers, Go race-detector stress harnesses,
   and OS/CLI tooling.
4. **Target selection fails closed**: `TYPEFERRY_CONFORMANCE_TARGET` (`ts`,
   `py`, `go`, `all`) runs explicitly in CI (`ci-conformance` matrix) with zero
   silent skips.

## Rejected alternatives

- **Per-language in-process protocol interpreters**: Duplicates complex
  multi-client WebSocket orchestration across every language and perpetuates
  fake-socket fidelity gaps.
- **Custom textual DSL or YAML authoring layer**: Adds parser/LSP tooling or
  new manifest dependencies before proving IR stability; a future textual
  frontend can still compile to the same canonical JSON IR without changing
  runners.
- **Code generation to native test source files**: Requires maintaining three
  code generators and produces noisy generated diffs for every scenario change.
- **Converting 100% of repository tests to declarative IR**: Weakens compiler
  type checks, native fuzzing, and React/driver integration testing.

## Rationale

Separating canonical JSON IR from execution lets TypeFerry keep pure unit
checks in milliseconds while testing every server against identical real-wire
TCP, HTTP, WebSocket, and Redis behavior. Test-only loopback control planes
eliminate per-language transport harness duplication and keep onboarding any
future server runtime minimal.

## Consequences

- `docs/conformance/schema/tftest-ir-v1.schema.json` and
  `docs/conformance/specs/` replace `docs/conformance/fixtures/`.
- `scripts/verify-release-package.mjs` enforces that no `dist/test/` files or
  `/__test/` control-plane routes appear in published TypeScript artifacts.
- Every protocol change under `docs/runbooks/protocol-changes.md` adds or
  updates `TFTest IR v1` specs and runs `just verify-shared-fixtures`.
