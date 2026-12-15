---
status: accepted
project: typeferry
project-root: /Users/leonardo/Repositories/typeferry
created: 2026-12-15
updated: 2026-12-15
supersedes:
superseded-by:
related-specs:
  - specs/2026-12-15-lazy-native-plugins-and-server-http-utilities.md
implementation:
  commits:
    - f16fad3
  pull-request:
---

# Scope TypeScript Server HTTP Utilities (`typeferry/server/http`) to `typeferry-ts`

## Context

`AGENTS.md` requires every new server, transport, authentication, or security feature to achieve parity across all three backends (`typeferry-ts/src/server/`, `typeferry-py/`, and `typeferry-go/`) with corresponding updates to `PROTOCOL.md` and `TFTest IR v1` conformance fixtures, unless an intentional exception receives explicit user approval, a durable decision record, and clear scope boundaries.

During planning for `typeferry@0.41.0` (`specs/2026-12-15-lazy-native-plugins-and-server-http-utilities.md`), four reusable TypeScript HTTP server primitives were identified for extraction:

1. RFC-compatible single byte-range parsing (`parseHttpByteRange`).
2. RFC 5987 `Content-Disposition` encoding (`buildContentDisposition`).
3. Conditional ETag / private range HTTP `Response` construction (`evaluateConditionalHeaders`, `resolvePrivateRangeHeaders`, `createPrivateRangeResponse`).
4. SSRF-safe DNS-pinned outbound HTTP fetching (`isPublicNetworkAddress`, `createPinnedLookup`, `fetchPinnedResource`).

## Decision

1. **Scope `typeferry/server/http` exclusively to `typeferry-ts`**: Publish these helpers under `typeferry-ts/src/server/http/` (`typeferry/server/http`) without adding matching modules or conformance fixtures to `typeferry-py` or `typeferry-go`.
2. **Keep zero new production dependencies**: Implement `fetchPinnedResource` strictly with Node.js built-ins (`node:http`, `node:https`, `node:dns/promises`, `node:net`, `node:stream`, `node:zlib`) rather than adding `undici` or another third-party HTTP client to `typeferry-ts/package.json`.
3. **Preserve `PROTOCOL.md` and `TFTest IR v1` unchanged**: Because these utilities govern application-level media serving and application-initiated outbound fetches rather than TypeFerry wire frames, RPC envelopes, session handshakes, or WebSocket/HTTP transport adapters, they require no wire-protocol changes or cross-backend conformance fixtures.
4. **Enforce browser-bundle isolation**: Place all server HTTP modules under `src/server/http/` so existing package contract checks (`typeferry-ts/src/application/package-contract.unit.spec.ts`) block any accidental import into `src/react/`, `src/offline/`, `src/sync/`, `src/pwa/`, or `src/client/`.

## Rejected alternatives

- **Mirroring HTTP media-range and outbound SSRF utilities across `typeferry-py` and `typeferry-go`**: Rejected. Application route handlers in Python (ASGI/Starlette) and Go (`net/http`) already use idiomatic stdlib or framework primitives (`http.ServeContent`, Starlette range/file responses), whereas `typeferry/server/http` targets TypeScript Web `Response` / Node stream applications. Maintaining identical helper signatures in three languages for non-protocol application utilities adds drift and maintenance cost with no wire-protocol benefit.
- **Adding `undici` to `typeferry-ts` `dependencies`**: Rejected. `typeferry-ts` currently declares zero HTTP-client runtime dependencies (`undici` appears only in `overrides` for transitive hygiene). Node.js 24 built-in `node:http` and `node:https` support `lookup` pinning, `autoSelectFamily`, `maxHeaderSize`, TLS SNI, and abort signals natively without increasing the published tarball or supply-chain footprint.

## Rationale

- `typeferry-ts` already scopes TypeScript-specific application helpers—such as `typeferry/application/*`, `typeferry/auth/server/webauthn`, and `typeferry/pwa`—to the TypeScript package when they operate purely on Node.js or browser Web APIs above the wire protocol.
- Grouping server HTTP helpers under `./server/http` gives consumers explicit opt-in imports without inflating `typeferry/server` core startup or leaking Node-only modules (`node:dns/promises`, `node:net`, `node:http`) into browser bundles.
- Standardizing `isPublicNetworkAddress` and `fetchPinnedResource` with Node.js built-ins closes IPv4-mapped IPv6 hex canonicalization and tunnel-range gaps in one tested package boundary.

## Consequences

- `typeferry-py` and `typeferry-go` are explicitly not required to expose byte-range response builders, RFC 5987 disposition encoders, or outbound SSRF fetch helpers.
- `typeferry-ts` assumes Node.js `>=24.19.0` (matching `typeferry-ts/package.json#engines.node`) for `node:http`/`node:https` `autoSelectFamily` and Web `Response` stream interoperability.
- If a future cross-language TypeFerry feature ever embeds outbound URL fetching inside the wire server runtime itself, that work will require a separate protocol/parity specification across all three backends.
- Implementation of `specs/2026-12-15-lazy-native-plugins-and-server-http-utilities.md` remains gated on explicit user approval accepting this decision record.
