# TypeFerry Third-Party Security Audit Scope and Readiness Brief

This brief defines the exact codebase scope, verified artifact provenance, security architecture entry points, reproducible verification commands, and exclusions for external security reviews of TypeFerry.

Normative wire semantics live in [`PROTOCOL.md`](../../PROTOCOL.md). Trust boundaries live in [Threat Model](threat-model.md). Invariant-to-proof mappings live in [Security Assurance Matrix](assurance-matrix.md).

---

## Scope Manifest

| Component | Repository Path | Distribution / Lifecycle Status | Primary Authority |
|---|---|---|---|
| Wire protocol & shared conformance | `PROTOCOL.md`, `docs/conformance/` | Normative across all runtimes | [`PROTOCOL.md`](../../PROTOCOL.md), [`docs/conformance/README.md`](../conformance/README.md) |
| TypeScript client, server, CLI & plugins | `typeferry-ts/` | Verified GitHub Release tarballs (`v0.21.0` latest) | [`typeferry-ts/AGENTS.md`](../../typeferry-ts/AGENTS.md), [`RELEASING.md`](../../RELEASING.md) |
| Python server runtime | `typeferry-py/` | `main` branch (`0.2.0`, PyPI publication disabled) | [`typeferry-py/AGENTS.md`](../../typeferry-py/AGENTS.md) |
| Go server runtime | `typeferry-go/` | `main` branch (approved API, no release tag) | [`typeferry-go/AGENTS.md`](../../typeferry-go/AGENTS.md), [`RELEASING.md`](../../RELEASING.md) |
| Standalone reference application | `template/` | `main` branch (Docker + React + MongoDB starter) | [`template/AGENTS.md`](../../template/AGENTS.md) |

### Verifying Published TypeScript Artifacts (`v0.21.0`)

TypeFerry publishes `typeferry` tarballs exclusively via GitHub Releases on `techstertech/typeferry` (never `registry.npmjs.org`). Auditors reviewing a shipped tarball should verify its SHA-256 digest (`38e57082f47f53b6d503a41a354e49a3d0fd1f16feadb81cbc656a2137fbdb02` for `typeferry-0.21.0.tgz` per [`RELEASING.md`](../../RELEASING.md)) and cryptographic SLSA v1 / SPDX attestations before unpacking:

```sh
sha256sum -c typeferry-0.21.0.tgz.sha256
gh attestation verify typeferry-0.21.0.tgz --repo techstertech/typeferry
gh attestation verify typeferry-0.21.0.tgz \
  --bundle typeferry-0.21.0.tgz.intoto.jsonl \
  --repo techstertech/typeferry
gh attestation verify typeferry-0.21.0.tgz \
  --repo techstertech/typeferry \
  --predicate-type https://spdx.dev/Document
```

---

## Architecture and Security Surfaces

| Surface | TypeScript (`typeferry-ts/` & `template/`) | Python (`typeferry-py/`) | Go (`typeferry-go/`) | Key Security Guarantees |
|---|---|---|---|---|
| HTTP `/__h` ingress, body limits, rate limits | `src/server/transports/node-hono-transport.ts`, `hono-rate-limit.ts`, `hono-streaming-body-limit.ts`, `origin-policy.ts` | `src/typeferry/server/` | `httptransport/` | Exact `Origin` admission before body read, ignored `X-Forwarded-For`, 413/429 limits, error redaction, anonymous-only method caching |
| WebSocket `/__w` & `/typeferry-ws`, framing, rooms | `src/server/transports/websocket-transport.ts`, `ws-shared.ts` | `src/typeferry/server/` | `websocket/`, `runtime/` | Upgrade `Origin` policy, `allowQueryToken: false`, non-evicting `?uuid=` collision, 1009 frame caps, length-prefixed rooms, post-`rpc:logout` eviction |
| EJSON codec | `src/ejson/` | `src/typeferry/ejson/` | `ejson/` | 128-level depth cap, `__proto__` / `$escape` safety, 1024-char `$regexp` cap |
| Core auth, JWT, cookies, device UA | `src/auth/` | `src/typeferry/auth/` | `auth/` | Constant-time / zero-leeway JWT verification, empty-secret rejection, bounded cookie & UA parsing |
| Redis / Valkey cluster transport | `src/server/transports/redis-transport.ts` | `src/typeferry/server/` | `redistransport/` | `valkey(s)://` normalization without credential mutation, strict inbound envelope checks, HMAC-SHA256 verification |
| WorkOS AuthKit BFF, native PKCE, RBAC & revocation | `src/workos/server/`, `src/workos/react/` | — | — | RFC 6265 cookies, HMAC login `state`, `native.redirectUris` scheme/query/fragment blocks, S256 PKCE, `Sec-Fetch-Site: same-origin` + `Referer` CSRF checks, single-use WS tickets, expired-JWT logout revocation fan-out |
| SQLite WAL live queries & browser isolation | `src/sqlite/server/`, `src/sqlite/{client,window}.ts` | — | — | `PRAGMA query_only = ON`, allowlisted tables, `authorize()` on initial subscribe and cached resync, splice bounds, zero `node:*` imports in client code |
| Browser default origin & `develop` WS proxy | `src/client/backend-origin.ts`, `src/client/client.ts`, `src/application/proxy.ts` | — | — | `http(s)`/`ws(s)` validation without credential leakage, `'null'` origin rejection, CRLF / `Transfer-Encoding` smuggling protection on non-101 proxy rejections |
| Reference application & container build | `template/server/`, `template/client/`, `template/Dockerfile` | — | — | Digest-pinned base image (`node:26.5.1-bookworm-slim@sha256:...`), non-root `USER node`, lockfile install-script allowlist |

---

## Automated Assurance Controls

Every audit scope item is backed by automated gates enforced across five repository workflows:

1. **Invariant & drift verification ([`scripts/verify-security-assurance-matrix.py`](../../scripts/verify-security-assurance-matrix.py)):** Confirms every `TF-SEC-001` through `TF-SEC-018` invariant links to existing files, `TFTest IR v1` spec IDs (`docs/conformance/specs/`), `.semgrep/typeferry-invariants.yml` rules, Go fuzz targets, and workflow jobs in `.github/workflows/`.
2. **Custom Semgrep invariants ([`.semgrep/typeferry-invariants.yml`](../../.semgrep/typeferry-invariants.yml)):** Blocks `X-Forwarded-For` trust across TS/Python/Go, dynamic `eval`/`Function` in TS runtime source, `shell=True` in Python, enabling WorkOS `allowQueryToken`, weakening `Sec-Fetch-Site` native CSRF checks, and importing `node:*` modules into SQLite browser code.
3. **Supply-chain & CI hardening ([`.github/workflows/ci.yml`](../../.github/workflows/ci.yml), [`.github/workflows/security.yml`](../../.github/workflows/security.yml), [`.github/workflows/codeql.yml`](../../.github/workflows/codeql.yml), [`.github/workflows/scorecard.yml`](../../.github/workflows/scorecard.yml), [`.github/workflows/release.yml`](../../.github/workflows/release.yml)):** Full-SHA action pinning, `contents: read` least privilege, Zizmor, Gitleaks history scans, OSV-Scanner, OpenSSF Scorecard, CodeQL (`javascript-typescript`, `python`, `go`), npm install-script allowlisting (`scripts/verify-install-scripts.mjs`), and `npm audit signatures`.
4. **Cross-runtime conformance & stateful differential fuzzing:** [`docs/conformance/specs/protocol/security/`](../conformance/specs/protocol/security) replays 10 security wire specs identically over loopback sockets against `ts`, `py`, and `go`; [`typeferry-ts/src/test/conformance/differential-fuzzer.ts`](../../typeferry-ts/src/test/conformance/differential-fuzzer.ts) fuzzes randomized multi-client action traces across all three runtimes with automatic delta minimization to schema-valid `.ir.json` reproducers.

---

## Reproducible Verification and Fuzzing Commands

Run all commands below from the repository root unless another working directory is shown.

### Toolchain prerequisites

- Mise / Node `v24.19.0` and npm `11.17.0` (configured in [`.mise.toml`](../../.mise.toml))
- Python `3.13` with `typeferry-py/.venv` installed via `--require-hashes --no-deps -r requirements-ci.txt`
- Go toolchain matching [`typeferry-go/go.mod`](../../typeferry-go/go.mod)
- Docker daemon (for Semgrep container scan and MongoDB/Redis test containers when external URIs are not supplied)

### Matrix, release, and static checks

```sh
python3 scripts/verify-security-assurance-matrix.py
typeferry-py/.venv/bin/python -m pytest scripts/test_security_assurance_matrix.py scripts/test_security_workflows.py -q
just verify-release
```

```sh
docker run --rm --volume "$PWD:/src:ro" --workdir /src \
  semgrep/semgrep:1.187.0@sha256:0c8dfa7aa1ca8c50233ec9110e8cd88d139dedd603d56507493f74c6f4b3e062 \
  semgrep scan --config .semgrep/typeferry-invariants.yml --metrics=off --error
```

### Cross-language conformance and fuzz suites

```sh
just verify-shared-fixtures
just verify-differential-fuzz
```

Deep scheduled multi-runtime differential fuzz sweep (15 seeds x 60 steps across `ts`, `py`, `go`):

```sh
cd typeferry-ts
day_seed="$(date -u +%Y%j)"
seeds="101,202,303,404,505"
for offset in 0 1 2 3 4 5 6 7 8 9; do
  seeds="${seeds},$((day_seed * 100 + offset))"
done
TYPEFERRY_CONFORMANCE_TARGET=all TYPEFERRY_FUZZ_STEPS=60 TYPEFERRY_FUZZ_SEEDS="$seeds" \
  npm run test:integration -- src/test/conformance/differential-fuzzer.integration.spec.ts
```

Language-native parser and transport fuzz suites:

```sh
cd typeferry-ts && npm run test:unit -- src/ejson/ejson-fuzz.unit.spec.ts src/test/conformance/differential-fuzzer.unit.spec.ts
cd typeferry-py && .venv/bin/python -m pytest tests/unit/test_ejson_fuzz.py -q
```

```sh
cd typeferry-go
go test -run='^$' -fuzz='^FuzzParseAndStringRoundTrip$' -fuzztime=10s ./ejson
go test -run='^$' -fuzz='^FuzzReceiveMalformedFrames$' -fuzztime=10s ./websocket
go test -run='^$' -fuzz='^FuzzVerifyAndDecodeJWT$' -fuzztime=10s ./auth
go test -run='^$' -fuzz='^FuzzRefreshTokenCookie$' -fuzztime=10s ./auth
go test -run='^$' -fuzz='^FuzzHandleMalformedHTTPRequests$' -fuzztime=10s ./httptransport
```

For dynamic grey-box verification against a containerized target stack, follow [`docs/runbooks/security-dast-harness.md`](../runbooks/security-dast-harness.md).

---

## Out-of-Scope Exclusions

- Host application business logic, custom `@Method` / `@Publication` authorization policies, secret storage, and TLS/ingress configuration owned by downstream consumers ([Threat Model](threat-model.md#shared-responsibility-boundary)).
- Third-party identity provider internals (WorkOS AuthKit backend, Google OAuth servers) outside TypeFerry's token, cookie, CSRF, PKCE, and webhook verification boundaries.
- Historical npm releases `0.13.0`–`0.16.0` (retired; only verified GitHub Release tarballs starting at `v0.17.0` and `main` are supported per [`SECURITY.md`](../../SECURITY.md)).
- Test-only conformance servers and `/__test/*` control endpoints (`ts-conformance-server.ts`, `typeferry-py/scripts/conformance_server.py`, `typeferry-go/cmd/typeferry-conformance-server/main.go`); these files are excluded from published release packages (`scripts/verify-release-package.mjs`).
- External downstream consumer repositories (TypeFerry validation and release gates remain strictly self-contained).

---

## Coordinated Disclosure

Report suspected vulnerabilities privately through GitHub Security Advisories per [`SECURITY.md`](../../SECURITY.md) (`https://github.com/techstertech/typeferry/security/advisories/new`). Do not open public issues with exploit details or unpatched security findings.
