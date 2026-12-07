---
status: implemented
project: typeferry
project-root: /Users/leonardo/Repositories/typeferry
created: 2026-12-06
updated: 2026-12-06
owner: server transports and security
---

# HTTP Security Headers Defaults Across TypeFerry Transports

Provide safe, configurable HTTP response security headers out of the box across
`typeferry-ts` (`NodeHonoTransport` / `Server`), `typeferry-py` (`HttpTransport`),
and `typeferry-go` (`httptransport.Handler`) so TypeFerry applications and API
endpoints satisfy baseline security scanners without breaking SPA (Single Page
Application) assets, cross-origin embeds, or local HTTP development workflows.

## Scope and boundaries

```text
  All environments (dev, test, prod)
    |-- X-Content-Type-Options: nosniff
    |-- X-Frame-Options: DENY
    |-- Referrer-Policy: strict-origin-when-cross-origin
    |-- Permissions-Policy: accelerometer=(), camera=(), geolocation=(),
    |     gyroscope=(), magnetometer=(), microphone=(), payment=(), usb=()
    `-- Strip X-Powered-By (TypeScript / Hono)

  Production only (unless explicitly enabled or disabled)
    |-- Strict-Transport-Security: max-age=31536000
    `-- Content-Security-Policy:
          |-- TS (SPA-ready default):
          |     default-src 'self'; script-src 'self';
          |     style-src 'self' 'unsafe-inline'; img-src 'self' data:;
          |     font-src 'self'; connect-src 'self'; object-src 'none';
          |     base-uri 'self'; frame-ancestors 'none'; form-action 'self'
          `-- Python & Go (API/RPC-only default):
                default-src 'none'; frame-ancestors 'none'
```

- **Explicit non-defaults:**
  - `Cross-Origin-Resource-Policy: same-origin` and
    `Cross-Origin-Embedder-Policy: require-corp` are disabled (`false`) by
    default so public SVG badges, Open Graph cards, and embeddable endpoints
    continue loading cross-origin.
  - `Strict-Transport-Security` omits `includeSubDomains` and `preload` by
    default so applications on apex domains with non-HTTPS or separately managed
    subdomains are never broken silently.
- **Per-route preservation:** Transport middleware sets each configured header
  only when the response does not already define that header, preserving
  route-specific overrides (including immutable `Response.redirect(...)`
  responses in Hono).
- **Wire protocol:** HTTP security headers are transport-layer defense-in-depth
  headers and do not alter `/__h` EJSON envelopes, status codes, WebSocket
  framing, or Redis pub/sub envelopes in `PROTOCOL.md`.

## Public API contracts

### TypeScript (`typeferry/server` and `typeferry/server/transports`)

`ServerOptions.securityHeaders?: boolean | SecurityHeadersOptions | undefined`
(default: enabled with environment-aware defaults, using
`process.env.NODE_ENV === 'production'`).

- `securityHeaders: false` disables all default security headers and header
  stripping.
- `SecurityHeadersOptions` supports:
  - `xContentTypeOptions?: boolean | string`
  - `xFrameOptions?: boolean | string`
  - `referrerPolicy?: boolean | string`
  - `permissionsPolicy?: boolean | string | PermissionsPolicyOptions`
  - `strictTransportSecurity?: boolean | string | StrictTransportSecurityOptions`
  - `contentSecurityPolicy?: boolean | string | ContentSecurityPolicyOptions`
  - `crossOriginOpenerPolicy?: boolean | string` (default `false`)
  - `crossOriginResourcePolicy?: boolean | string` (default `false`)
  - `removePoweredBy?: boolean` (default `true`)
- **Gating semantics for `strictTransportSecurity` and `contentSecurityPolicy`:**
  - `undefined` -> enabled only when `isProduction` is `true`.
  - `false` -> disabled in all environments.
  - `true` -> enabled in all environments using the default value.
  - `string` -> enabled in all environments using the validated raw header value.
  - Object (`StrictTransportSecurityOptions` or `ContentSecurityPolicyOptions`)
    -> enabled when `option.enabled ?? isProduction`. This lets applications
    declare `contentSecurityPolicy: { extend: { ... } }` once without blocking
    Vite HMR in development/test while activating automatically in production.
- `ContentSecurityPolicyOptions`:
  - `enabled?: boolean`
  - `reportOnly?: boolean` (emits `Content-Security-Policy-Report-Only`)
  - `extend?: ContentSecurityPolicyDirectives` (appends and deduplicates source
    tokens onto `DEFAULT_SPA_CSP_DIRECTIVES`; supports boolean
    `upgradeInsecureRequests` / `sandbox` and string `reportTo`; a `false`
    value removes a default directive)
  - `directives?: ContentSecurityPolicyDirectives` (merges onto
    `DEFAULT_SPA_CSP_DIRECTIVES` by replacing specified directives; supports
    boolean `upgradeInsecureRequests` / `sandbox`, string `reportTo`, and `false`
    to omit a directive)
- Exported helper functions and constants:
  - `DEFAULT_X_CONTENT_TYPE_OPTIONS`, `DEFAULT_X_FRAME_OPTIONS`,
    `DEFAULT_REFERRER_POLICY`, `DEFAULT_PERMISSIONS_POLICY_DIRECTIVES`,
    `DEFAULT_PERMISSIONS_POLICY`, `DEFAULT_HSTS_MAX_AGE_SECONDS`,
    `DEFAULT_STRICT_TRANSPORT_SECURITY`, `DEFAULT_SPA_CSP_DIRECTIVES`
  - `resolveSecurityHeaders(option, isProduction)`
  - `createSecurityHeadersMiddleware(resolved)`

### Python (`typeferry.server.transports.http` & `security_headers`)

`HttpTransport(..., *, security_headers: SecurityHeadersOptions | bool | None = None)`

- Production detection reuses `is_production_env()` (`TYPEFERRY_ENV`,
  `NODE_ENV`, or `PYTHON_ENV` equals `"production"`).
- `security_headers=False` disables all headers.
- `SecurityHeadersOptions` (frozen slotted dataclass) allows disabling or
  overriding each baseline header, setting `hsts_max_age`, `hsts_include_subdomains`,
  `hsts_preload`, forcing `strict_transport_security=True/False/<str>`, and
  forcing `content_security_policy=True/False/<str>`.
- `SecurityHeadersMiddleware` inspects `http.response.start` headers and appends
  only missing configured headers.

### Go (`httptransport`)

`httptransport.Options` gains:
- `DisableSecurityHeaders bool`
- `SecurityHeaders *SecurityHeadersOptions`

`SecurityHeadersOptions` provides `Disable*` flags, `EnableStrictTransportSecurity`,
`EnableContentSecurityPolicy`, and explicit string overrides for each header.
Invalid control characters in configured header strings panic at `httptransport.New`
construction time (documented on `SecurityHeadersOptions`). `Handler.ServeHTTP`
applies missing headers before dispatching 200, 403, 404, 405, 413, and 429
responses.

## Input validation invariants

1. Require printable ASCII (`0x20..0x7E`, rejecting CR, LF, NUL, control
   characters, and non-ASCII characters) in all header override strings, CSP
   directive tokens, and Permissions-Policy entries without sharing stateful
   global RegExp objects across `.test()` calls.
2. Reject `;` inside individual CSP directive tokens, reject whitespace inside
   `reportTo` group names, and reject empty CSP source arrays (use `false` to
   omit a directive, or `true` for valueless `upgradeInsecureRequests` / `sandbox`).
3. Require `maxAge` to be a non-negative safe integer (`>= 0`); when
   `preload: true` (`hsts_preload=True` in Python), require `includeSubDomains`
   and `maxAge >= 31536000`.
4. Validate `Permissions-Policy` feature keys against `^[a-z][a-z0-9-]*$` and
   reject quotes, parentheses, semicolons, commas, whitespace inside origin
   tokens, non-printable/non-ASCII chars, or mixing `'*'` / `'none'` with other
   entries.

## Acceptance criteria

1. **AC1 (Non-production defaults):** In TS (`NODE_ENV=test`/`development`),
   Python, and Go without production env vars, responses carry
   `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, and
   `Permissions-Policy`, and omit `Strict-Transport-Security`,
   `Content-Security-Policy`, and `Cross-Origin-Resource-Policy`.
2. **AC2 (Production defaults):** When production mode is active, TS emits all
   6 headers with the SPA-ready CSP default (`style-src 'self' 'unsafe-inline'`,
   `img-src 'self' data:`, `connect-src 'self'`, `frame-ancestors 'none'`,
   `object-src 'none'`), and Python/Go emit all 6 headers with the API CSP
   default (`default-src 'none'; frame-ancestors 'none'`).
3. **AC3 (Extensibility & route override preservation):** TS `extend` and
   `directives` compose cleanly without enabling CSP prematurely outside
   production; per-route headers set by handlers (including immutable redirects
   in Hono) are never overwritten; `securityHeaders: false` / `False` /
   `DisableSecurityHeaders: true` omits all headers.
4. **AC4 (Fail-closed validation):** CR/LF/NUL control chars, CSP semicolon
   tokens, invalid HSTS preload combinations, and malformed Permissions-Policy
   entries fail closed at configuration resolution time.
5. **AC5 (Cross-runtime conformance & release gate):** Existing conformance
   fixtures (`just verify-shared-fixtures`), assurance matrix
   (`python3 scripts/verify-security-assurance-matrix.py`), and `just verify-release`
   pass with zero regressions.

## Planned verification

- TS unit suite (`security-headers.unit.spec.ts`), `npm run lint`,
  `npm run typecheck`, `npm test`, `npm run build`, `npm pack --dry-run`.
- Python unit suite (`test_security_headers.py`), `pytest`, `ruff check .`, `mypy`.
- Go unit/race/vet (`go test ./...`, `go test -race ./...`, `go vet ./...`).
- Cross-language `just verify-shared-fixtures`, `scripts/verify-security-assurance-matrix.py`,
  and `just verify-release`.

## Executed verification

- `typeferry-ts`: `npm run lint`, `npm run typecheck`, `npm test` (`unit`: 164 files / 2043 tests passed; `integration`: 18 files / 125 tests passed; `browser`: 5 files / 25 tests passed), `npm run build`, `npm run verify:consumer`, and `verify-release-package.mjs` (679 allowed package files).
- `typeferry-py`: `.venv/bin/python -m ruff check .`, `.venv/bin/python -m mypy` (54 source files, 0 issues), `.venv/bin/python -m pytest` (358 passed).
- `typeferry-go`: `go vet ./...`, `go test -race -count=1 ./...` (all packages passed).
- Cross-language & assurance matrix: `python3 scripts/verify-security-assurance-matrix.py` (19 invariants verified), `just verify-shared-fixtures` (120 TS unit conformance tests, 69 Python conformance tests, Go packages, 108/108 IR protocol scenarios across ts/py/go), and `just verify-release`.
