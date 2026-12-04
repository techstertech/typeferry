---
status: implemented
project: typeferry
project-root: /Users/leonardo/Repositories/typeferry
created: 2026-12-04
updated: 2026-12-04
owner: client transport, dev server, and deployment UX
---

# Zero-Config Browser Origins, Dev WebSocket Proxy, and Render Deployment

Eliminate manual origin boilerplate for browser applications deployed to
single-origin platforms such as Render (as well as local `typeferry develop`),
while adding string shorthand and clearer diagnostics for explicit
`ClientOptions.backend` configuration.

## Scope and boundaries

```text
  <ClientProvider /> / new Client() (no backend/host/port/httpPort/secure)
    ├── iOS native build (__TYPEFERRY_RUNTIME__.backendOrigin) ──► explicit runtime origin
    ├── Browser HTTP(S) page (window.location.origin)          ──► same-origin HTTP + WS(S)
    └── Node.js / SSR / non-HTTP schemes                       ──► localhost / secure: false

  typeferry develop (Vite :8000 ──► Node :8002)
    ├── HTTP routes (/__, /oauth, /mcp, /.well-known, ...)     ──► HTTP proxy (existing)
    ├── /typeferry-ws HTTP Upgrade: websocket                  ──► WS tunnel (new)
    └── / (Vite HMR upgrade)                                   ──► untouched (Vite owns HMR)
```

- Existing callers that pass `backend`, `host`, `port`, `httpPort`, or `secure`
  retain their exact behavior.
- Wire protocol envelopes (`PROTOCOL.md`) do not change.
- Strict WebSocket origin validation (`ws://` or `wss://` without path, query,
  fragment, or credentials) stays intact so misconfigured origins still fail
  closed without echoing secret credentials.
- No new runtime or development dependencies are added to `typeferry-ts` or
  `template`.

## Contract

1. **Explicit `ClientOptions.backend` ergonomics (`typeferry/client`):**
   - `export type BackendOption = string | BackendOrigins` accepted by
     `ClientOptions.backend` and `resolveBackendOrigins(backend: BackendOption)`.
   - Passing a string such as `'https://api.example.com'` is equivalent to
     `{ httpOrigin: 'https://api.example.com' }` and infers
     `wss://api.example.com` automatically.
   - `resolveBackendOrigins` keeps strict validation on `httpOrigin` (`http:` /
     `https:`) and `webSocketOrigin` (`ws:` / `wss:`) and appends an actionable
     hint on WebSocket origin errors:
     `'WebSocket backend must be a WS(S) origin without path, query, fragment, or credentials (omit webSocketOrigin to infer it from httpOrigin)'`.
   - `resolveDefaultBrowserBackend()` resolves `__TYPEFERRY_RUNTIME__.backendOrigin`
     first, then `window.location.origin` when `window.location.protocol` is
     `'http:'` or `'https:'` and `origin !== 'null'`, and returns `undefined` in
     Node.js, SSR, or non-HTTP(S) browser contexts.
2. **`Client` default origin selection (`typeferry/client`):**
   - When `options` specifies none of `backend`, `host`, `port`, `httpPort`, or
     `secure`, `new Client(options)` applies `resolveDefaultBrowserBackend()` if
     available.
   - When any explicit connection option is provided (or no browser HTTP(S)
     origin is available), `Client` retains the legacy `host: 'localhost'` /
     `secure: false` behavior.
3. **WebSocket upgrade proxy in `typeferry develop` (`src/application/proxy.ts`):**
   - `createTypeFerryDevProxy` attaches an `upgrade` listener on
     `server.httpServer` that matches only exact pathname `TYPEFERRY_WS_PATH`
     (`/typeferry-ws`, ignoring query strings).
   - Non-matching upgrade requests (including Vite HMR on `/`) return
     immediately without touching the socket.
   - Matching upgrades forward `request.headers` (preserving `Host`, `Origin`,
     cookies, and WebSocket negotiation headers) to `127.0.0.1:${backendPort}`,
     relay `101 Switching Protocols` and bidirectional frames cleanly, forward
     non-101 rejection responses (such as `403` origin denial), handle backend
     unavailability with `502 Bad Gateway`, and clean up both sockets on error
     or close.
4. **Render deployment experience (`template/` and docs):**
   - `template/server/config/environment.ts` falls back `CLIENT_ORIGIN` to
     `RENDER_EXTERNAL_URL` when `CLIENT_ORIGIN` is unset or empty, while keeping
     explicit `CLIENT_ORIGIN` higher precedence and strict URL validation.
   - Add `template/render.yaml` Blueprint example for single-service Docker
     deployment on Render (`/healthz`, `PORT`, `RENDER_EXTERNAL_URL`, secrets
     marked `sync: false`).
   - Update `docs/typescript/deployment.md`, `docs/typescript/client.md`,
     `docs/typescript/react.md`, `docs/typescript/application-framework.md`,
     `template/README.md`, and `CHANGELOG.md`.

## Acceptance criteria

1. `new Client()` / `<ClientProvider />` in an `http:` or `https:` browser
   environment connects to `window.location.origin` (`https://` -> `wss://`,
   `http://` -> `ws://`) with zero connection options, while Node/SSR and
   explicit option callers retain legacy behavior.
2. `ClientOptions.backend` accepts both `'https://...'` string shorthand and
   `{ httpOrigin, webSocketOrigin? }`, rejects non-WS(S) `webSocketOrigin`
   values with the updated actionable hint, and passes all Tier 2
   `client.backend_origin` IR unit cases.
3. `typeferry develop` proxies `/typeferry-ws` WebSocket upgrades end-to-end
   (including real `Client` RPC + events + rejected origins + backend-down `502`)
   without interfering with non-`/typeferry-ws` upgrades.
4. `template/server/config/environment.ts` resolves `CLIENT_ORIGIN` from
   `RENDER_EXTERNAL_URL` when `CLIENT_ORIGIN` is omitted, and `template` unit,
   lint, and typecheck suites pass.
5. Documentation covers zero-config browser clients, dev WebSocket proxying,
   and Render deployment.

## Planned verification

- Focused unit tests in `typeferry-ts`: `backend-origin.unit.spec.ts`,
  `client-http.unit.spec.ts`, `client-socket.unit.spec.ts`,
  `client.unit.spec.ts`, `proxy.unit.spec.ts`, `ir-tier2-tables.unit.spec.ts`.
- Live integration test in `typeferry-ts`: `proxy.integration.spec.ts`
  (real Vite server + real TypeFerry `Server` + real `Client` / `WebSocket`
  through `/typeferry-ws` proxy).
- Full `typeferry-ts` `lint`, `typecheck`, `test:unit`, `build`, and
  `verify-release-package.mjs`.
- `template/` `npm run test:unit`, `npm run typecheck`, `npm run lint`, and
  `npm run format:check`.

## Executed verification

- **TypeScript (`typeferry-ts`):**
  - `npm run lint` (`eslint src/`): passed.
  - `npm run typecheck` (`tsc --noEmit`): passed.
  - `npm run test:unit`: all `159` unit test files (`2,012/2,012` tests) passed,
    including `src/client/backend-origin.unit.spec.ts` (`21/21`),
    `src/application/proxy.unit.spec.ts` (`5/5`), and
    `src/test/conformance/ir-tier2-tables.unit.spec.ts` (`40/40`).
  - `npm run test:integration -- src/application/proxy.integration.spec.ts`:
    `3/3` passed (real Vite dev server with HMR enabled + real TypeFerry
    `Server` + real `Client` over `/typeferry-ws` and `/__h`, `403` origin
    rejection relay, and `502` backend-down handling).
  - `npm run build` and `node ../scripts/verify-release-package.mjs`: passed
    (`667` allowed package files, `398,831` bytes packed).
- **Template (`template/`):**
  - `npm run test:unit`: `4` files (`11/11` tests, including `4/4` in
    `server/config/environment.unit.spec.ts`) passed.
  - `npm run typecheck`, `npm run lint` (`--max-warnings 0`), and
    `npm run format:check` (including `render.yaml`): passed.
