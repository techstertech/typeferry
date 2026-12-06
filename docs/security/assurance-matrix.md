# TypeFerry Security Assurance Matrix

This matrix links every TypeFerry security invariant (`TF-SEC-###`) to its
authoritative contract and executable verification proofs across `typeferry-ts`,
`typeferry-py`, `typeferry-go`, and repository CI workflows.

Drift between this table and the repository is checked automatically by
`python3 scripts/verify-security-assurance-matrix.py` (enforced in
`.github/workflows/security.yml`).

## Proof Token Grammar

Each backtick-quoted token in **Executable Proofs** uses one of five prefixes:

- `ir:<spec-id>` — `TFTest IR v1` spec `id` in `docs/conformance/specs/**/*.ir.json`
- `semgrep:<rule-id>` — rule `id` in `.semgrep/typeferry-invariants.yml`
- `ci:<workflow.yml>#<job-id>` — job key under `.github/workflows/<workflow.yml>`
- `fuzz:<repo-path>#<FuzzFunc>` — Go fuzz target `func <FuzzFunc>(` in `<repo-path>`
- `test:<repo-path>` — existing test or verification script path in the repository

---

## Invariant Matrix

| ID | Threat Category | Security Invariant | Contract Authority | Executable Proofs |
|---|---|---|---|---|
| TF-SEC-001 | HTTP Origin & Proxy Identity | Reject missing, mismatching, and duplicate `Origin` headers on `POST /__h` before body decoding or auth; never trust raw `X-Forwarded-For` headers as authoritative peer identity. | `PROTOCOL.md` | `ir:security.http.origin-admission-matrix` `semgrep:typeferry-ts-no-forwarded-for-trust` `semgrep:typeferry-py-no-forwarded-for-trust` `semgrep:typeferry-go-no-forwarded-for-trust` `ci:ci.yml#ci-conformance` |
| TF-SEC-002 | HTTP Limits & Error Redaction | Enforce configurable HTTP body ceilings (413), sliding-window rate limits (429), and sensitive error redaction across runtimes without panics on malformed input. | `PROTOCOL.md` | `ir:security.http.body-limit-headers-and-redaction` `ir:security.http.rate-limit` `fuzz:typeferry-go/httptransport/fuzz_test.go#FuzzHandleMalformedHTTPRequests` `ci:security.yml#fuzz-go` |
| TF-SEC-003 | Method Cache Isolation | Cache results only for unauthenticated (`!client.authenticated`) calls; never serve cached entries to or from authenticated sessions. | `PROTOCOL.md` | `ir:security.http.anonymous-only-cache` `ir:ws.024.rpc.authenticated.cache` `ir:ws.025.rpc.anonymous.cache` |
| TF-SEC-004 | WebSocket Upgrade & Token Policy | Enforce WebSocket upgrade `Origin` admission and duplicate-`Origin` denial; support `allowQueryToken: false` opt-out while keeping `handshakeAuthenticator`. | `PROTOCOL.md` | `ir:security.ws.origin-admission` `test:typeferry-ts/src/server/transports/protocol-boundaries.unit.spec.ts` |
| TF-SEC-005 | WebSocket Session Identity | Assign a fresh CSPRNG UUID on unauthenticated `?uuid=` collisions without evicting live peers; keep `deleteClient` identity-scoped and peer IPs immune to `X-Forwarded-For`. | `PROTOCOL.md` | `ir:security.ws.uuid-collision-and-xff` `test:typeferry-ts/src/server/transports/ws-shared.unit.spec.ts` |
| TF-SEC-006 | WebSocket Framing & Resource Caps | Close oversized WebSocket frames with 1009, enforce room/event caps and concurrent RPC limits, exclude originators accurately, and tolerate malformed frames safely. | `PROTOCOL.md` | `ir:security.ws.oversized-frame-1009` `ir:security.ws.room-and-event-caps` `ir:security.ws.exclude-originator` `fuzz:typeferry-go/websocket/fuzz_test.go#FuzzReceiveMalformedFrames` |
| TF-SEC-007 | Room Isolation & Post-Logout Eviction | Scope rooms with UTF-8 byte-length-prefixed keys (`typeferry:<len>:<channel>:<event>`) to block `:` injection; evict all rooms on `rpc:logout` and re-check `revalidateOnDelivery`. | `PROTOCOL.md` | `ir:unit.room-name.utf8` `ir:security.ws.logout-evicts-protected-rooms` `test:typeferry-ts/src/test/node/event-delivery.integration.spec.ts` `test:typeferry-ts/src/test/conformance/differential-fuzzer.unit.spec.ts` `test:typeferry-ts/src/test/conformance/differential-fuzzer.integration.spec.ts` |
| TF-SEC-008 | EJSON Parser Hardening | Bound recursion depth (128), block `__proto__` pollution and `$escape` confusion, cap `$regexp` pattern length (1024), and preserve round-trip safety across runtimes. | `PROTOCOL.md` | `ir:unit.ejson.roundtrip` `test:typeferry-ts/src/ejson/ejson-security.unit.spec.ts` `test:typeferry-ts/src/ejson/ejson-fuzz.unit.spec.ts` `fuzz:typeferry-go/ejson/fuzz_test.go#FuzzParseAndStringRoundTrip` |
| TF-SEC-009 | Core Auth Primitives | Enforce constant-time/zero-leeway JWT verification, empty-secret rejection, bounded cookie parsing/formatting, and safe User-Agent parsing. | `PROTOCOL.md` | `ir:unit.auth.jwt-roundtrip` `ir:unit.auth.cookie-extract` `ir:unit.auth.cookie-format` `ir:unit.auth.device-info` `fuzz:typeferry-go/auth/fuzz_test.go#FuzzVerifyAndDecodeJWT` `fuzz:typeferry-go/auth/fuzz_test.go#FuzzRefreshTokenCookie` |
| TF-SEC-010 | Redis / Valkey Cluster Integrity | Normalize `valkey(s)://` URLs without mutating credentials, validate inbound cluster envelopes strictly, and verify HMAC-SHA256 signatures when `signingSecret` is set. | `PROTOCOL.md` | `ir:unit.redis.signing-input` `ir:unit.redis.url-normalization` `ir:redis.010.cluster-inbound-and-exclude` `ir:redis.020.cluster-hmac-signed-and-tamper-drop` |
| TF-SEC-011 | Code Execution & Subprocess Bans | Forbid `eval` / `Function` in TS runtime source and `shell=True` in Python server/script subprocess calls. | `docs/security/threat-model.md` | `semgrep:typeferry-ts-no-dynamic-code-exec` `semgrep:typeferry-py-no-shell-true` `ci:security.yml#semgrep` `ci:codeql.yml#analyze` |
| TF-SEC-012 | WorkOS BFF Cookies, State & Redirects | Validate RFC 6265 cookie attributes and `routePrefix`, bind HMAC-signed login `state`, block open redirects (`returnTo` and dangerous `native.redirectUris`), and keep `allowQueryToken: false`. | `specs/2026-12-02-workos-auth-plugin.md` | `semgrep:typeferry-ts-workos-no-query-token-enabled` `test:typeferry-ts/src/workos/server/cookies.unit.spec.ts` `test:typeferry-ts/src/workos/server/plugin.unit.spec.ts` |
| TF-SEC-013 | WorkOS Native PKCE, CSRF & Revocation | Enforce S256 PKCE, strict `Sec-Fetch-Site: same-origin` + `Referer` checks on originless native `POST` routes, atomic single-use WS tickets, and expired-JWT `POST /logout` revocation + cluster fan-out. | `specs/2026-12-05-workos-local-identity-native-and-cluster.md` | `semgrep:typeferry-ts-workos-no-weak-sec-fetch-site` `test:typeferry-ts/src/workos/server/workos.integration.spec.ts` `test:typeferry-ts/src/workos/server/redis-stores.unit.spec.ts` `test:typeferry-ts/src/workos/server/cluster-revocation.unit.spec.ts` |
| TF-SEC-014 | WorkOS RBAC & Org Channel Isolation | Fail closed on missing/unauthenticated WorkOS contexts, enforce `@RequireOrg`/`@RequireRole`/`@RequirePermission`, and isolate `org:<id>` channels. | `specs/2026-12-02-workos-auth-plugin.md` | `test:typeferry-ts/src/workos/server/rbac.unit.spec.ts` `test:typeferry-ts/src/workos/server/channels.unit.spec.ts` |
| TF-SEC-015 | SQLite Live Queries & Browser Isolation | Run publication queries under `PRAGMA query_only = ON`, allowlist table names, re-authorize every resync, drop unauthenticated deltas, guard splice bounds, and keep `node:*` imports out of client code. | `specs/2026-12-04-sqlite-live-plugin.md` | `semgrep:typeferry-ts-sqlite-client-no-node-imports` `test:typeferry-ts/src/sqlite/server/engine.unit.spec.ts` `test:typeferry-ts/src/sqlite/server/sqlite.unit.spec.ts` `test:typeferry-ts/src/sqlite/window.unit.spec.ts` |
| TF-SEC-016 | Client Origins & Dev Proxy Framing | Validate `http(s)`/`ws(s)` origins without echoing credentials, ignore `'null'` or non-HTTP(S) defaults, and prevent CRLF or `Transfer-Encoding` smuggling in the dev WS proxy. | `specs/2026-12-04-browser-default-origin-and-render-deployment.md` | `ir:unit.ts.client.backend-origin` `test:typeferry-ts/src/client/backend-origin.unit.spec.ts` `test:typeferry-ts/src/application/proxy.unit.spec.ts` `test:typeferry-ts/src/application/proxy.integration.spec.ts` |
| TF-SEC-017 | CI Hardening & Vulnerability Scanning | Pin GitHub Actions by full SHA, restrict workflow permissions, scan git history for secrets, audit lockfiles across ecosystems, and run Zizmor, OSV-Scanner, and OpenSSF Scorecard. | `specs/2026-12-02-security-ci-hardening.md` | `ci:security.yml#zizmor` `ci:security.yml#gitleaks` `ci:security.yml#osv-scanner` `ci:security.yml#dependency-review` `ci:security.yml#scheduled-audits` `ci:security.yml#assurance-matrix` `ci:scorecard.yml#analysis` `test:scripts/test_security_workflows.py` |
| TF-SEC-018 | Release & Package Provenance | Enforce the npm lifecycle-script allowlist, verify release tarballs with SHA-256 digests, and attest SLSA v1 build provenance and SPDX SBOMs. | `SECURITY.md` | `ci:release.yml#release` `test:scripts/verify-install-scripts.mjs` `test:scripts/verify-release-package.mjs` |
