# TypeFerry Threat Model

This document defines TypeFerry's trust boundaries, attacker models, and the
split between framework-enforced invariants and host-application
responsibilities across `typeferry-ts`, `typeferry-py`, `typeferry-go`, and
`template/`.

Normative wire behavior lives in [`PROTOCOL.md`](../../PROTOCOL.md). Every
security guarantee listed here maps to executable automated proofs in
[`assurance-matrix.md`](assurance-matrix.md). Vulnerability disclosure and
release verification rules live in [`SECURITY.md`](../../SECURITY.md).

---

## Trust Boundaries

```text
  [1] Untrusted Clients (Browser, React, Capacitor iOS, Node.js CLI)
        |  HTTPS / WSS / CORS Origin / Cookies / ?ticket=
        v
  [2] Host Reverse Proxy / TLS Terminator
        |  Authoritative peer IP, Host, Origin (X-Forwarded-For ignored by default)
        v
  [3] TypeFerry Protocol Servers (TS Node/Hono, Python ASGI, Go net/http)
        |  POST /__h + /typeferry-ws | EJSON parser | RoomRegistry | Rate limiters
        +-------------------------------+-------------------------------+
        |                               |                               |
        v                               v                               v
  [4] Optional Server Plugins     [5] Cluster Bus (Redis / Valkey) [6] External IdPs
      - WorkOS AuthKit BFF            - Pub/Sub event propagation       - WorkOS AuthKit
      - SQLite WAL live queries       - Optional HMAC-SHA256 sigs       - Signed webhooks
      - MongoDB live views            - Revocation & WS ticket TTLs     - Google OAuth
        |                                                               |
        +-------------------------------+-------------------------------+
                                        |
                                        v
  [7] CI/CD & Release Supply Chain (GitHub Actions, SHA-pinned, SLSA v1 + SPDX SBOM)
```

1. **Client & native bridge boundary (`typeferry-ts/src/client/`, `src/native/`, `src/workos/react/`, `src/application/`):**
   Untrusted browsers, external scripts, or navigated iOS WebViews can forge HTTP bodies, `Origin`,
   `Referer`, `X-Forwarded-For`, `?uuid=`, `?token=`, and WebSocket frames.
   Native iOS plugin bridges enforce `trustedWebView()` origin checks and navigation document fencing,
   cap response/download sizes, and validate safe download URLs and filenames. Vite development servers
   bind to `127.0.0.1` by default (with explicit `development.host` / `TYPEFERRY_DEV_HOST` opt-in) and
   derive `allowedHosts` explicitly instead of setting `allowedHosts: true`. Clients never receive server
   secrets or raw internal exception traces.
2. **Reverse-proxy boundary:**
   Server transports treat only the socket peer (or an explicitly configured
   host adapter callback) as authoritative client identity and never promote raw
   `X-Forwarded-For` headers directly.
3. **Protocol server boundary (`POST /__h`, `/typeferry-ws`):**
   Every runtime validates `Origin` before body parsing, rate-limit charging, or
   auth; enforces finite HTTP body and WebSocket frame ceilings; bounds EJSON
   nesting (depth 128), `$escape` shapes, `$regexp` length (1024 chars), and prototype keys; and isolates rooms with UTF-8 length-prefixed
   keys (`typeferry:<byteLen>:<channel>:<event>`).
4. **Plugin boundary (`src/workos/`, `src/sqlite/`, `src/mongodb/`):**
   WorkOS BFF (Backend for Frontend) owns sealed session cookies, PKCE S256
   exchanges, single-use WebSocket tickets, and webhook revocation. SQLite live
   queries isolate reads under `PRAGMA query_only = ON`, validate watched table
   identifiers, and re-run `authorize()` on subscribe and resync.
5. **Redis / Valkey cluster boundary:**
   Inbound pub/sub frames are strictly schema-validated; when `signingSecret` is
   set, envelopes require valid constant-time HMAC-SHA256 signatures before
   routing to rooms or evicting sessions.
6. **External identity provider boundary:**
   WorkOS webhooks require cryptographic `workos-signature` verification over
   the raw request body before evicting sessions or organization memberships.
7. **Supply-chain boundary:**
   Workflows pin actions to immutable 40-character commit SHAs, enforce
   least-privilege `contents: read` permissions, run `verify-install-scripts.mjs`
   against lockfiles and installed `node_modules` trees before `npm ci`, pin container
   images by digest, strip production Docker source maps, and sign GitHub Release
   tarballs with SLSA v1 provenance and SPDX SBOMs.

---

## Attacker Classes

| Class | Capabilities | Primary Mitigations |
|---|---|---|
| **Cross-origin web attacker** | Arbitrary browser `fetch`, `form` POSTs, or `WebSocket` upgrades from an untrusted origin | Exact `origins` allowlists, duplicate-`Origin` rejection, `SameSite` cookies, signed OAuth `state`, strict `Sec-Fetch-Site: same-origin` + `Referer` checks on originless native routes |
| **Unauthenticated wire attacker** | Raw TCP/HTTP/WS traffic, malformed EJSON, oversized frames, colliding `?uuid=`, spoofed `X-Forwarded-For` | Pre-auth body/frame size caps, EJSON depth & `__proto__` hardening, non-evicting `?uuid=` collision handling, rate limits, ignored `X-Forwarded-For` |
| **Authenticated or revoked tenant** | Valid session later revoked/logged out, stale org JWT, delimiter injection in channel names, replay of WS tickets | `rpc:logout` room eviction, `revalidateOnDelivery`, length-prefixed room keys, WorkOS revocation store + cluster fan-out, atomic single-use WS tickets |
| **Untrusted cluster / network peer** | Forged or malformed Redis pub/sub payloads | Strict envelope type validation and constant-time HMAC-SHA256 verification (`signingSecret`) |
| **Supply-chain / CI attacker** | Compromised transitive npm/pip/Go package, unexpected install scripts, workflow injection | Lockfile hashes, `verify-install-scripts.mjs`, Zizmor, Gitleaks, OSV-Scanner, CodeQL, OpenSSF Scorecard, SLSA + SBOM attestations |

---

## Shared Responsibility Boundary

| Area | TypeFerry Framework Guarantees | Host Application Responsibilities |
|---|---|---|
| **Origin & TLS** | Rejects mismatched/duplicate `Origin` headers when `origins` is configured; warns when `origins` is omitted in production; enforces strict `ws:`/`wss:` client origin validation | Configure explicit production `origins` allowlists; terminate TLS and set `cookie.secure: true` in production |
| **HTTP Security Headers** | Sets `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`, and `Permissions-Policy` by default; enables `Strict-Transport-Security: max-age=31536000` and a SPA/API `Content-Security-Policy` in production while preserving per-route overrides and cross-origin assets | Extend CSP for external asset origins (fonts, CDNs), add `includeSubDomains`/`preload` to HSTS only after verifying all subdomains, and set `Server` header masking at the reverse proxy (`server_tokens off`) |
| **Proxy & Client IP** | Ignores untrusted `X-Forwarded-For` across TS, Go, and Python transports | Strip or rewrite forwarding headers at a trusted ingress proxy and configure host-level peer extraction (`ClientAddress` / ASGI proxy middleware) |
| **Authentication & RBAC** | Enforces `@Protected()`, fail-closed auth timeouts, anonymous-only method caching, WorkOS cookie/CSRF/ticket/revocation mechanics | Implement strong `server.auth` / `shouldSubscribe` / `publication.authorize` checks, rotate `cookiePassword` and webhook secrets, and pass `signingSecret` on multi-instance Redis |
| **Database Queries** | SQLite live runs publication queries under `PRAGMA query_only = ON`, validates watched table names, and enforces row/buffer bounds | Use parameterized SQL queries and Zod argument schemas inside publication definitions and server methods |
| **Artifacts** | Publishes immutable SHA-256 digests, SLSA v1 build provenance, and SPDX SBOM attestations | Verify release tarballs with `gh attestation verify` before deploying |
