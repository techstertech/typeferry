# Changelog

## 2026-12-18

- chore(release): prepare TypeScript 0.43.0 GitHub Release
- feat(server)!: upgrade `hono` runtime dependency from `4.13.x` to `^5.0.3`. Downstream consumers must migrate to Hono v5 requirements: ESM-only package (`tsconfig.json` `moduleResolution` must be `bundler`, `node16`, or `nodenext`; avoid `"module": "node16"` with Hono ESM imports), `c.req.json()` returns `Promise<unknown>`, unkeyed `c.req.query()` / `c.req.queries()` include `undefined` values, non-`Error` throws route to `onError`, `c.json(undefined)` throws `TypeError`, wildcard routing rules (`*`) tightened, Hono signed cookies bind cookie names (invalidating v4 cookies), and removed APIs moved to `@hono/<runtime>`, `hono/mount`, and `hono/route`.
- security(node): address Node.js 26 `JSON.parse()` vulnerability (`CVE-2026-143945`) by tightening consumer `engines.node` to `>=24.19.0 <25 || >=26.15.1 <27`, widening `engines.npm` to `>=11.17.0 <12` for Node `26.15.1`'s bundled npm, and enforcing the `26.15.1` security floor in `typeferry audit`.

## 2026-12-06

- chore(release): prepare TypeScript 0.23.0 GitHub Release
- feat(application): add managed ESLint 10 (`@eslint-react/eslint-plugin`) and Prettier (`prettier-plugin-tailwindcss`) CLI commands (`typeferry lint`, `typeferry format`) and preset exports (`typeferry/eslint`, `typeferry/prettier`)
- chore(release): prepare TypeScript 0.22.0 GitHub Release
- feat(security): emit baseline HTTP security response headers (`X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy`) by default and production-gated `Strict-Transport-Security` and `Content-Security-Policy` across TypeScript, Python, and Go transports with configurable overrides and CSP extension

## 2026-12-05

- chore(release): prepare TypeScript 0.21.0 GitHub Release
- feat(workos): add local principal resolution (`resolveLocalUser`), native iOS/Capacitor PKCE + single-use WebSocket handshake tickets, built-in Redis revocation/ticket stores + cluster pub/sub eviction, and public HTTP session helpers (`resolveRequestSession`, `isSessionRevoked`)

## 2026-12-04

- chore(release): prepare TypeScript 0.20.0 GitHub Release
- feat(client,cli): default browser `Client` to `window.location.origin`, accept `ClientOptions.backend` string shorthand, proxy `/typeferry-ws` upgrades in `typeferry develop`, and add Render Blueprint support in `template/`
- feat(redis): normalize `valkey://` and `valkeys://` URLs across TypeScript, Python, and Go transports and document Valkey compatibility in `PROTOCOL.md`
- feat(sqlite): add optional `node:sqlite` server runtime, live SQL publications, client view, and React hook (`typeferry/sqlite`, `typeferry/sqlite/server`, `typeferry/sqlite/react`) (#35)
- chore(release): prepare TypeScript 0.19.0 GitHub Release

## 2026-12-03

- chore(release): prepare TypeScript 0.18.2 GitHub Release
- chore(deps): refresh TypeScript runtime and development dependencies (`@hono/node-server` `2.1.11`, `@vitejs/plugin-react` `6.3.0`, `esbuild` `0.28.2`, `jiti` `2.7.0`, `playwright` `1.65.1`, `@babel/core` `7.29.13`, `mongodb` `7.9.1`, React `19.3.1`, Capacitor `8.6.3`)
- security(release): attach SLSA `intoto.jsonl` bundle, enable immutable releases, and pin CI dependencies
- fix(template): avoid synchronous `setState` in `App` initial load effect and bump `mongodb` to `7.9.1` (`CVE-2026-129929`, `CVE-2026-129930`)

## 2026-12-02

- fix(protocol): enforce strict WebSocket `rpc` and `rpc:void` envelope validation across TypeScript and Go
- test(conformance): adopt schema-validated `TFTest IR v1` cross-language conformance and Tier 2 declarative unit tables
- chore(release): prepare TypeScript 0.18.1 GitHub Release
- feat(workos): add WorkOS AuthKit BFF server plugin, RBAC, webhook revocation, React provider, and fake testing subpath
- security(ts): prevent EventEmitter2 from dispatching prototype methods
- security(ci): add full-stack SAST, attestations, fuzzing, and supply-chain CI checks
- remove(server): retire the Rust implementation
- test(conformance): attach duplicate WebSocket message listener before open
- chore(release): prepare TypeScript 0.18.0 GitHub Release

## 2026-11-25

- remove(server): retire the Ruby implementation

## 2026-11-07

- chore(release): prepare TypeScript 0.16.0 candidate
- test(release): refresh pinned-runtime recipe expectations

## 2026-11-06

- fix(release): preserve pinned Node and npm in release checks

## 2026-11-05

- security(auth): generate independent cryptographic session credentials
- security(python): use peer identity and expire inactive quota buckets
- security(python): bound HTTP request bodies before decoding
- security(typescript): use connection peers for quotas and request metadata
- security(template): restrict MongoDB publication to loopback
- security(rust): upgrade JWT claim validation to a patched release
- security(ruby): keep singleton process commands literal
- security(ci): pin actions and images and disable checkout credentials
- security(deps): restore npm registry integrity metadata
- chore(verification): pin Ruby for nested verification tools
- refactor(client): serialize href queries without query-string
- refactor(react): cache caller promises without memoizee

## 2026-11-04

- fix(go): enforce protocol admission and serialization contracts
- fix(go): reject explicitly empty origin headers
- fix(python): enforce protocol boundaries and complete EJSON parity
- fix(python): retire stale principals on authentication changes
- fix(ruby): align authentication, metadata, and quota semantics
- fix(rust): enforce protocol boundaries and full EJSON date support
- fix(rust): preserve default HTTP origin behavior
- fix(typescript): enforce fail-closed protocol boundaries
- fix(typescript): preserve identities and retire stale principals
- test(release): remove stale version and source assumptions
- test(protocol): add shared fixture verification gate
- test(protocol): force fresh Go fixture replay

## 2026-10-28

- fix(auth): preserve token age and serialize browser refresh recovery

## 2026-10-24

- security(server): bypass method caching for authenticated calls
- security(deps): update zod and undici to patched releases
- test(server): reproduce cached method authorization gaps

## 2026-10-22

- feat(client): add opt-in bounded RPC admission and cancellation
- fix(client): support cancellation on older native WebViews
- fix(auth): prevent obsolete refresh results from replacing a newer session

## 2026-10-21

- feat(server): revalidate event permissions before delivery
- security(deps): patch vitest and refresh safe hono and vite resolutions

## 2026-10-02

- feat(http): add host-aware development proxy and route body ceilings
- fix(client): preserve live sockets and deduplicate browser wake recovery
