---
status: implemented
project: typeferry
project-root: /Users/leonardo/Repositories/typeferry
created: 2026-12-15
updated: 2026-12-15
owner: typeferry-ts
decision: decisions/2026-12-15-typescript-server-http-utilities-scope.md
supersedes:
superseded-by:
implementation:
  commits:
    - f16fad3
  pull-request:
---

# Lazy Native Plugin Proxy (`typeferry/native`) and Server HTTP Utilities (`typeferry/server/http`)

## Outcome

Release `typeferry@0.41.0` adds two consumer-agnostic application utilities without modifying the wire protocol or adding production dependencies: (1) `createLazyNativePlugin<T>(name)` in `typeferry/native` so custom Capacitor plugins never trigger static `@capacitor/core` web-bundle preloads, and (2) `typeferry/server/http` providing RFC-compatible byte-range/disposition/conditional response helpers and a zero-dependency SSRF-safe DNS-pinned outbound HTTP fetcher.

## Problem and evidence

1. **Unexported lazy Capacitor plugin factory (`typeferry-ts/src/native/bridge.ts`)**:
   - `typeferry-ts/src/native/bridge.ts` (`lines 95–119`) already implements an internal `loadCapacitorPlugin` cache and `Proxy`/async-method pattern for `TypeFerryNative` and `TypeFerryPasskey` so web bundles dynamically `import('@capacitor/core')` only when native methods are invoked.
   - Because no generic `createLazyNativePlugin` helper is exported from `typeferry/native`, application-defined native plugins must either duplicate the `cachedPlugins` + dynamic-import wrapper or statically import `registerPlugin` from `@capacitor/core`, pulling `@capacitor/core` into Vite's web HTML preload graph.
2. **Existing `Client.prototype.fetch` needs no new TypeFerry API (`typeferry-ts/src/client/client.ts`)**:
   - `Client.prototype.fetch(url, options)` (`lines 828–854`, verified by `src/client/client.unit.spec.ts` `lines 606–637` and `1341–1366`) already exists and automatically attaches `x-api-key` (`TOKEN_HEADER_KEY`) and `credentials: 'include'` strictly when the resolved request origin matches `client.clientHttp.host`. No duplicate `client.fetch` surface is required in `typeferry-ts`.
3. **Duplicated private media range, `Content-Disposition`, and SSRF outbound fetch plumbing**:
   - Full-stack TypeScript applications repeatedly reimplement single byte-range parsing (`200`/`206`/`416`, suffix/open/closed ranges), `If-Match`/`If-None-Match`/`If-Range` conditional evaluation, RFC 5987 UTF-8 `Content-Disposition` encoding, `private, no-store, no-transform` headers, and SSRF-safe outbound HTTP fetching with DNS address pinning and post-decompression byte caps.
   - `typeferry-ts/package.json` is currently at `v0.40.3` and declares zero third-party HTTP client runtime dependencies (`undici` appears only in `overrides`). An outbound fetcher built directly on Node.js 24 built-ins avoids introducing new production dependencies.
   - `typeferry-ts/src/application/package-contract.unit.spec.ts` (`lines 13–14` and `97–144`) enforces that browser-safe subpaths (`src/react/`, `src/offline/`, `src/sync/`, `src/pwa/`, `src/client/`) cannot import `*/server*`, `node:*`, or `NodeJS` types. Exporting server HTTP helpers under `./server/http` (`src/server/http/`) preserves this isolation boundary automatically.

## Scope and non-goals

### In scope

- Export `createLazyNativePlugin<T extends object>(name: string): T` from `typeferry/native` (`typeferry-ts/src/native/bridge.ts` and `src/native/index.ts`), reusing `cachedPlugins` and `resetLazyNativePluginsForTesting()`.
- Add `typeferry-ts/src/server/http/` (`index.ts`, `byte-range.ts`, `content-disposition.ts`, `conditional-headers.ts`, `private-range-response.ts`, `ssrf-address.ts`, `pinned-fetch.ts`) exported via `./server/http` in `typeferry-ts/package.json`.
- Update `typeferry-ts/src/application/package-contract.unit.spec.ts` to assert the `./server/http` export and maintain existing static-import and browser-isolation checks.
- Update package documentation (`docs/typescript/native.md` or equivalent, `docs/typescript/server-http.md` or `docs/README.md`, `typeferry-ts/README.md`, `llms.txt`, and `skills/typeferry/`).

### Explicit non-goals

- No changes to `PROTOCOL.md`, RPC wire frames, EJSON tags, or `TFTest IR v1` conformance fixtures (`decisions/2026-12-15-typescript-server-http-utilities-scope.md`).
- No Python (`typeferry-py/`) or Go (`typeferry-go/`) implementations for `./server/http`.
- No changes to `Client.prototype.fetch` in `typeferry/client`.
- No new runtime `dependencies` in `typeferry-ts/package.json` (`node:http`, `node:https`, `node:dns/promises`, `node:net`, `node:stream`, and `node:zlib` only).
- No S3, filesystem-cache, ORM/ODM, or product-specific authorization bindings inside `typeferry/server/http`.
- No consumer names, accounts, signing teams, bundle IDs, domains, or product conventions anywhere in TypeFerry source, tests, specs, docs, or skills.

## Contracts

### 1. Lazy Capacitor Plugin Proxy (`typeferry/native`)

- **Signature**:
  ```ts
  export function createLazyNativePlugin<T extends object>(name: string): T;
  ```
- **Invariants**:
  - Returns a synchronous `Proxy` over a non-thenable target without importing `@capacitor/core` during proxy construction.
  - Traps `prop === 'then' || prop === 'catch' || prop === 'finally'` and returns `undefined` so returning or resolving the proxy across `Promise`/React contexts never triggers `registerPlugin` or native method calls.
  - Traps `Symbol.toStringTag` -> `'LazyNativePlugin'`, and returns `undefined` for other `symbol` keys.
  - Traps string property reads as an async wrapper `(...args: unknown[]) => Promise<unknown>` that calls `loadCapacitorPlugin<T>(name)` on invocation, caches the registered plugin in the shared `cachedPlugins` `Map` (cleared by `resetLazyNativePluginsForTesting()`), and invokes `Reflect.apply(member, plugin, args)` so `this` binding is preserved.
  - Rejects with a descriptive `TypeError` (`Native plugin "${name}" does not expose method "${String(prop)}".`) if the resolved Capacitor plugin member is not a function.
  - Callers retain compile-time TypeScript interface types by importing `type { NativePluginListenerHandle } from 'typeferry/native'` (no runtime `@capacitor/core` import).
  - Synchronous non-Promise plugin properties are outside this contract; all native Capacitor bridge methods and `addListener` return `Promise<...>`.

### 2. Private HTTP Byte-Range, Disposition, and Conditional Helpers (`typeferry/server/http`)

- **Byte-range parser**:

  ```ts
  export interface HttpByteRange {
    readonly start: number;
    readonly end: number;
  }

  export type HttpByteRangeResult =
    | { readonly kind: "full" }
    | { readonly kind: "partial"; readonly range: HttpByteRange }
    | { readonly kind: "unsatisfiable" };

  export interface ParseHttpByteRangeOptions {
    readonly maxHeaderBytes?: number; // default: 256
  }

  export function parseHttpByteRange(
    header: string | undefined,
    size: number,
    options?: ParseHttpByteRangeOptions,
  ): HttpByteRangeResult;
  ```
  - Returns `{ kind: 'full' }` when `header` is omitted/empty.
  - Returns `{ kind: 'unsatisfiable' }` when `size` is not a positive safe integer, `header` exceeds `maxHeaderBytes` (default `256`), `header` lacks `bytes=` prefix, contains commas (multi-range rejected), fails `/^(\d*)-(\d*)$/` syntax, specifies neither start nor end, has a non-positive suffix length, or specifies `start < 0`, `start >= size`, or `end < start`.
  - Clamps explicit `end` to `size - 1` and suffix `start` to `Math.max(0, size - suffixLength)`.

- **RFC 5987 `Content-Disposition` builder**:

  ```ts
  export function buildContentDisposition(
    filename: string,
    disposition?: "attachment" | "inline", // default: 'attachment'
  ): string;
  ```
  - Replaces lone UTF-16 surrogates with `\uFFFD`.
  - Emits ASCII fallback `filename="..."` replacing non-printable/non-ASCII bytes (`[^\x20-\x7E]`) with `_` and escaping `\` and `"`.
  - Emits `filename*=UTF-8''<encoded>` with `encodeURIComponent` plus RFC 5987 percent-encoding for `!`, `'`, `(`, `)`, and `*`.

- **Conditional header evaluator**:

  ```ts
  export interface ConditionalHeaderValues {
    readonly ifMatch?: string | undefined;
    readonly ifNoneMatch?: string | undefined;
  }

  export interface ConditionalHeaderOptions {
    readonly maxHeaderBytes?: number; // default: 2048
  }

  export function evaluateConditionalHeaders(
    headers: ConditionalHeaderValues,
    etag: string,
    options?: ConditionalHeaderOptions,
  ): 304 | 412 | null;
  ```
  - Strong comparison for `If-Match` (returns `412` when header exceeds `maxHeaderBytes` or no comma-separated token equals `*` or exact `etag`).
  - Weak comparison for `If-None-Match` (returns `304` when any comma-separated token within `maxHeaderBytes` equals `*` or `W/`-stripped `etag`, and returns `null` when absent, unmatched, or exceeding `maxHeaderBytes`).

- **Private range response planner and Web `Response` builder**:
  ```ts
  export interface ResolvePrivateRangeHeadersOptions {
    readonly method: string;
    readonly sizeBytes: number;
    readonly contentType: string;
    readonly rangeHeader?: string | undefined;
    readonly ifRangeHeader?: string | undefined;
    readonly ifMatchHeader?: string | undefined;
    readonly ifNoneMatchHeader?: string | undefined;
    readonly etag?: string | undefined;
    readonly filename?: string | undefined;
    readonly disposition?: "attachment" | "inline" | undefined;
    readonly vary?: string | undefined;
    readonly cacheControl?: string | undefined;
    readonly extraHeaders?: Readonly<Record<string, string>> | undefined;
  }

  export type PrivateRangePlan =
    | {
        readonly kind: "immediate";
        readonly status: 200 | 304 | 412 | 416;
        readonly headers: Headers;
      }
    | {
        readonly kind: "content";
        readonly status: 200 | 206;
        readonly headers: Headers;
        readonly range: HttpByteRange | null;
        readonly storageRange?: string;
        readonly byteLength: number;
      };

  export function resolvePrivateRangeHeaders(
    options: ResolvePrivateRangeHeadersOptions,
  ): PrivateRangePlan;

  export function createPrivateRangeResponse(
    plan: PrivateRangePlan,
    body?: BodyInit | null,
  ): Response;
  ```
  - Always sets `Accept-Ranges: bytes`, `Cache-Control: private, no-store, no-transform` (unless overridden via `cacheControl`), and `X-Content-Type-Options: nosniff`.
  - Applies `ETag`, `Content-Disposition` (via `buildContentDisposition`), and `Vary` when provided.
  - Evaluates `If-Match` (`412`) and `If-None-Match` (`304`) before range parsing when `etag` is supplied.
  - Honors `If-Range`: when `ifRangeHeader` is present and does not strictly equal `etag`, degrades range requests to `{ kind: 'full' }` (`200`).
  - Returns `{ kind: 'immediate', status: 416 }` with `Content-Range: bytes */<sizeBytes>` on unsatisfiable ranges.
  - Returns `{ kind: 'immediate', status: 200 }` with full `Content-Length` when `method === 'HEAD'`, allowing routes to check metadata without opening a readable stream.
  - For partial `GET`, sets `Content-Range: bytes <start>-<end>/<sizeBytes>`, `Content-Length: <end - start + 1>`, and `storageRange: 'bytes=<start>-<end>'`.

### 3. SSRF-Safe Pinned Outbound Fetcher (`typeferry/server/http`)

- **Address classifier**:

  ```ts
  export function isPublicNetworkAddress(address: string): boolean;
  ```
  - Strips optional IPv6 zone ID (`%...`) and surrounding brackets (`[...]`).
  - Validates syntax via `node:net` `isIP`.
  - Rejects all non-public IPv4 CIDRs: `0.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10`, `127.0.0.0/8`, `169.254.0.0/16`, `172.16.0.0/12`, `192.0.0.0/24`, `192.0.2.0/24`, `192.168.0.0/16`, `198.18.0.0/15`, `198.51.100.0/24`, `203.0.113.0/24`, `224.0.0.0/4`, and `240.0.0.0/4`.
  - Rejects all non-public IPv6 ranges: unspecified (`::/128`), loopback (`::1/128`), ULA (`fc00::/7`), link-local (`fe80::/10`), multicast (`ff00::/8`), documentation (`2001:db8::/32`), NAT64 (`64:ff9b::/96` and `64:ff9b:1::/48`), Teredo (`2001:0000::/32`), 6to4 (`2002::/16`), discard-only (`100::/64`), and **both** dotted (`::ffff:127.0.0.1`) and hex-canonicalized (`::ffff:7f00:1`) IPv4-mapped/IPv4-compatible IPv6 addresses (`::ffff:0:0/96`, `::/96`) by converting the trailing 32 bits to IPv4 and re-checking `isPublicIpv4`.

- **Pinned DNS lookup adapter**:

  ```ts
  export function createPinnedLookup(
    addresses: readonly LookupAddress[],
  ): LookupFunction;
  ```
  - Defers callback via `queueMicrotask` so `node:http`/`node:https` can attach socket error listeners synchronously.
  - Supports both `{ all: true }` and single-address Node `LookupFunction` signatures; errors with `new Error('address-not-found')` when `addresses` is empty.

- **Pinned resource fetcher**:
  ```ts
  export interface PinnedRemoteResource {
    readonly body: Buffer;
    readonly contentType: string;
    readonly contentDisposition?: string;
    readonly etag?: string;
    readonly lastModified?: string;
    readonly url: string;
    readonly aborted: boolean;
  }

  export interface FetchPinnedResourceOptions {
    readonly maxBytes: number;
    readonly timeoutMs?: number; // default: 5_000
    readonly maxRedirects?: number; // default: 4
    readonly userAgent?: string; // default: 'TypeFerry-Fetch/1.0'
    readonly accept?: string; // default: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.1'
    readonly truncateOnLimit?: boolean; // default: false
    readonly signal?: AbortSignal;
    readonly shouldAbortBody?: (info: {
      readonly contentType: string;
      readonly contentDisposition?: string;
      readonly url: string;
    }) => boolean;
    /** Restricted to local HTTP tests binding to loopback addresses. */
    readonly allowPrivateAddressesForTest?: boolean;
  }

  export function fetchPinnedResource(
    initialUrl: string,
    options: FetchPinnedResourceOptions,
  ): Promise<PinnedRemoteResource>;
  ```
  - Rejects non-HTTP(S) URLs with `Error('unsupported-protocol')`.
  - Resolves every hop (initial URL + every `3xx` `Location` target) by stripping surrounding IPv6 brackets (`[...]`) from `parsedUrl.hostname` before calling `dns.lookup(unbracketedHostname, { all: true, verbatim: true })`, throwing `Error('address-not-found')` on empty results or `Error('non-public-address')` if any returned address fails `isPublicNetworkAddress` (unless `allowPrivateAddressesForTest` is `true`).
  - Uses `node:http` or `node:https` with a dedicated per-step `Agent` (`keepAlive: false`, `maxHeaderSize: 65_536`), custom `lookup: createPinnedLookup(addresses)`, `autoSelectFamily: true`, `timeout: timeoutMs`, and explicit TLS `servername` SNI for HTTPS domain hosts (omitting `servername` when `isIP(unbracketedHostname) !== 0` per RFC 6066).
  - Sends `accept-encoding: gzip, deflate, br`, `accept`, and `user-agent`.
  - Validates redirect counts against `maxRedirects` (throwing `Error('too-many-redirects')`), destroys redirect response bodies before following the next hop, and throws `Error('remote-status-<statusCode>')` on non-2xx/3xx responses.
  - Honors `shouldAbortBody(...)` before decompressing or accumulating body bytes (`aborted: true`, empty `Buffer`).
  - Decompresses `gzip`/`x-gzip`, `deflate`, and `br` responses while counting **decompressed** bytes against `maxBytes`: throws `Error('response-too-large')` when exceeded and `truncateOnLimit` is falsy, or truncates cleanly to `maxBytes` when `truncateOnLimit` is `true`.
  - Always destroys streams, decompressors, requests, and per-hop `Agent` instances inside `finally` / settled teardown paths.

### 4. Package Exports and Isolation Contract

- Add `"./server/http": { "types": "./dist/server/http/index.d.ts", "import": "./dist/server/http/index.js" }` to `typeferry-ts/package.json#exports`.
- Assert `./server/http` in `typeferry-ts/src/application/package-contract.unit.spec.ts`.

## Design

### Lazy Native Plugin Invocation Flow

```text
  Web/Native Import Time                 First Method Call (e.g. plugin.play())
  ----------------------                 --------------------------------------
  createLazyNativePlugin('MyPlugin')     Proxy get('play') -> async (...args)
        |                                       |
        v                                       v
  Returns Proxy (0 imports)              import('@capacitor/core') [cached]
  Traps then/catch/finally -> undefined         |
  Web chunk stays free of @capacitor/core       v
                                         registerPlugin('MyPlugin').play(...args)
```

### SSRF-Pinned Fetch & Decompression Pipeline

```text
  URL (hop 0..maxRedirects)
        |
        v
  http/https check --> dns.lookup(all, verbatim) --> isPublicNetworkAddress (all IPs)
                                                            |
                                                     fail-closed throw
                                                            |
  http/https request (pinned lookup + autoSelectFamily + SNI + maxHeaderSize=64KiB)
        |
        +--> 3xx Location --> destroy body --> next hop (re-validates DNS + IP)
        +--> shouldAbortBody() --> destroy stream --> { aborted: true, body: <empty> }
        +--> 2xx body --> optional gunzip/inflate/brotli --> byte cap (maxBytes)
```

## Security and data

- **No wire or persisted-data impact**: `PROTOCOL.md`, RPC envelopes, EJSON tags, auth tokens, and storage schemas remain unchanged.
- **SSRF defense hardening**: Checking all DNS-returned addresses (not only the first), re-checking every redirect hop, pinning the socket `lookup` callback to the exact validated addresses (preventing DNS rebinding), capping response headers at `64 KiB`, and enforcing `maxBytes` on **decompressed** streams prevents private-network probing, DNS rebinding TOCTOU, redirect smuggling, and zip-bomb memory exhaustion. Fixing hex-canonicalized IPv4-mapped IPv6 (`::ffff:7f00:1`) plus NAT64/Teredo/6to4 closes IPv6 bypass vectors.
- **Response isolation**: `resolvePrivateRangeHeaders` defaults to `Cache-Control: private, no-store, no-transform` and `X-Content-Type-Options: nosniff`, and evaluates `If-Match`/`If-None-Match` and `If-Range` without leaking file bytes on `HEAD`, `304`, `412`, or `416`.
- **Web bundle isolation**: `createLazyNativePlugin` keeps `@capacitor/core` out of web bundles; `./server/http` remains blocked from browser modules by `package-contract.unit.spec.ts`.

## Acceptance criteria

1. **Zero static `@capacitor/core` web coupling**: Calling `createLazyNativePlugin(name)` in a browser bundle executes without loading `@capacitor/core`, returns `undefined` for `.then`, `.catch`, and `.finally` checks, and invokes the Capacitor plugin dynamically only when a plugin method is called.
2. **Complete RFC single-range and conditional header semantics**: `parseHttpByteRange`, `buildContentDisposition`, `evaluateConditionalHeaders`, and `resolvePrivateRangeHeaders` handle closed/open/suffix ranges, unsatisfiable (`416`) boundaries, `If-Range` fallback to `200`, `If-Match` (`412`), `If-None-Match` (`304`), `HEAD` metadata-only plans, and non-ASCII UTF-8 filenames via RFC 5987.
3. **Fail-closed SSRF and bounded decompression**: `fetchPinnedResource` rejects loopback, private, link-local, documentation, NAT64, Teredo, 6to4, dotted IPv4-mapped IPv6 (`::ffff:127.0.0.1`), and hex-canonicalized IPv4-mapped IPv6 (`::ffff:7f00:1`) addresses on both initial URLs and redirects before any TCP connection is opened, and either throws `'response-too-large'` or returns a bounded prefix when compressed payloads expand past `maxBytes`.
4. **Zero dependency and protocol creep**: `typeferry-ts/package.json#dependencies` adds no new packages, `PROTOCOL.md` and `TFTest IR v1` fixtures remain untouched, and `package-contract.unit.spec.ts` passes with `./server/http` excluded from browser-safe subpaths.

## Risks and recovery

- **Node `node:http`/`node:https` redirect & socket edge cases**: Unlike `undici`, Node's `http.request` does not provide a single `headersTimeout` + `bodyTimeout` option object directly on one call; `fetchPinnedResource` must enforce an explicit per-step `AbortController` + `timeoutMs` timer covering headers, redirects, and body streaming, and clear it in `finally`.
- **HTTPS IP literal vs hostname SNI**: For HTTPS hostname URLs, custom `lookup` preserves hostname TLS SNI automatically; reject or avoid invalid SNI on literal IP URLs cleanly when `servername` is passed to `https.Agent` / `request`.
- **Rollback**: All additions are strictly additive (`createLazyNativePlugin` and `./server/http` subpath). Removing or reverting before tagging `v0.41.0` leaves existing TypeFerry consumers unaffected.

## Execution checklist

- [x] Mark `decisions/2026-12-15-typescript-server-http-utilities-scope.md` as `accepted` after user approval.
- [x] Implement `createLazyNativePlugin` in `typeferry-ts/src/native/bridge.ts`, export from `src/native/index.ts`, and add unit/browser tests covering promise-safety (`then`/`catch`/`finally`), caching, missing-method errors, and `@capacitor/core` lazy loading.
- [x] Implement `typeferry-ts/src/server/http/` (`byte-range.ts`, `content-disposition.ts`, `conditional-headers.ts`, `private-range-response.ts`, `ssrf-address.ts`, `pinned-fetch.ts`, `index.ts`) using Node.js built-ins only, with thorough unit tests (including IPv6 hex-mapped, NAT64, Teredo, 6to4, redirects, TLS/HTTP timeout aborts, and zip-bomb decompression limits).
- [x] Export `./server/http` in `typeferry-ts/package.json` and update `typeferry-ts/src/application/package-contract.unit.spec.ts`.
- [x] Update TypeFerry docs (`docs/`, `typeferry-ts/README.md`, `llms.txt`, `skills/typeferry/`).
- [x] Run full TypeFerry release verification and prepare `v0.41.0`.

## Verification results

Observed on `typeferry@0.41.0` (`Node.js 24.19.0`, `npm 11.17.0`):

- `just audit-npm-dependencies`: passed (`0` vulnerabilities in both `typeferry-ts` and `template`).
- `just verify-release`: passed `npm ci --no-audit --no-fund`, `npm run lint` (`eslint src/`), `npm run typecheck` (`tsc --noEmit`), `230` unit files (`2,485` tests), `20` Docker-backed MongoDB/Redis integration files (`133` tests), `11` Chromium browser files (`38` tests), `npm run build`, `npm run verify:consumer` (packed tarball consumer check), and `scripts/verify-release-package.mjs` (`Verified typeferry@0.41.0: 946 allowed package files (731136 bytes packed).`).
- Consumer isolation check (`rg -in "mentagen|fulgor|9FKD2DP4P7|sapienza|leonardo"` across all changed `typeferry-ts`, `docs`, and `skills` files): exited `1` (zero matches).
- Disclosed skipped check: `PROTOCOL.md` / `typeferry-py` / `typeferry-go` were not run because `decisions/2026-12-15-typescript-server-http-utilities-scope.md` scopes `./server/http` strictly to `typeferry-ts` with zero wire-protocol changes.
- `just verify-template-release`: queued immediately after `v0.41.0` GitHub Release asset publication.
