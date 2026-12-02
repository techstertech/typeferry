---
status: shipped
project: typeferry
project-root: /Users/leonardo/Repositories/typeferry
created: 2026-12-02
updated: 2026-12-02
owner: server runtimes
---

# Retire the Rust server

TypeFerry maintains three server implementations after this retirement.
TypeScript, Python, and Go continue to use the same wire protocol and shared
conformance fixtures.

## Scope and boundaries

- Remove the unpublished `typeferry-rs/` workspace, its TypeScript
  interoperability test, its architecture page, and
  `docs/conformance/studio-rust-protocol.md`.
- Remove Rust CI, CodeQL, `justfile`, and version-bump entries.
- Update active documentation, runbooks, and `PROTOCOL.md` prose so only
  TypeScript, Python, and Go appear as supported implementations.
- Preserve wire semantics, shared conformance fixtures, historical plans
  (including `docs/plans/2026-04-12-rust-server-feature-parity.md`), past
  specs, past decisions, and dated release notes.
- Authentication, authorization, persisted data formats, untrusted input
  handling, and external trust boundaries for the remaining runtimes do not
  change.

## Acceptance criteria

1. The source tree contains no `typeferry-rs/` workspace, Cargo build output,
   Rust CI or CodeQL entry, `docs/architecture/rust-runtime.md`,
   `docs/conformance/studio-rust-protocol.md`, or TypeScript test that starts
   a Rust server.
2. Repository script tests, shared fixture verification across TypeScript,
   Python, and Go, and `typeferry-ts` checks pass without a Rust toolchain.
3. Active documentation, runbooks, and `PROTOCOL.md` list TypeScript, Python,
   and Go without broken Rust links or wire-contract changes.

## Rollback

Revert the retirement commit to restore `typeferry-rs/`, its workflows, its
interoperability test, and its documentation together.

## Verification results

1. Passed. Deleted `typeferry-rs/` (including 448 MB of untracked `target/`
   build output), `typeferry-ts/src/test/conformance/cross-lang-rs.integration.spec.ts`,
   `docs/architecture/rust-runtime.md`, and
   `docs/conformance/studio-rust-protocol.md`. A case-insensitive active-file
   `rg` scan across visible and hidden repository files returned zero matches.
2. Passed locally.
   - `typeferry-py/.venv/bin/python -m pytest scripts -q` passed 25 tests;
     YAML parsing succeeded for `.github/workflows/ci.yml`,
     `.github/workflows/codeql.yml`, and `.github/codeql/codeql-config.yml`.
   - `scripts/run-with-redis.sh just verify-shared-fixtures` passed across all
     three remaining servers (TypeScript: 38 EJSON unit tests and 23 HTTP/WS
     integration tests; Python: 64 conformance tests; Go: 4 conformance
     packages).
   - `typeferry-py`: `.venv/bin/python -m pytest -q` passed 347 tests;
     `.venv/bin/python -m ruff check .` and `.venv/bin/python -m mypy` passed.
   - `typeferry-go`: `go test -count=1 ./...`, `go vet ./...`, and
     `go test -race -count=1 ./...` passed across all packages.
   - `typeferry-ts`: `npm run lint`, `npm run typecheck`, and
     `npm run test:integration -- src/test/conformance/cross-lang.integration.spec.ts src/test/conformance/cross-lang-go-http.integration.spec.ts src/test/conformance/cross-lang-go-ws.integration.spec.ts`
     passed 32 cross-language tests.
   - Skipped: hosted GitHub Actions CI/CodeQL execution, full TypeScript
     unit/MongoDB/browser release gate (`just verify-release`), and live Redis
     Go tests (`TYPEFERRY_TEST_REDIS_URL` unset).
3. Passed. Relative link verification across all 17 updated Markdown files
   found zero broken links. `git diff -- docs/conformance/fixtures/` was empty.

Python reported existing deprecation warnings for Starlette `httpx` test client
usage and short HMAC test keys in unit tests.
