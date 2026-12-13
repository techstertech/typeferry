# TypeFerry React template

Run a React client and a Node.js server from this directory. Send a message
in one browser tab and see it appear in another. The [manifest](package.json) and [lockfile](package-lock.json) pin the TypeFerry
release. The sample stores messages in memory. No database setup is required.

## Requirements

- [Mise](https://mise.jdx.dev/)

The project pins Node 26.5.1 through `.mise.toml` and uses its bundled npm
11.17.0. The commands below assume Mise's shell activation is enabled; in
non-interactive automation, prefix them with `mise exec --`.

## Start the template

```sh
mise install
npm ci
cp .env.server.example .env.server
npm run develop
```

Open <http://localhost:8000> in two tabs. Wait for **Connected** and send a
message in one tab. Both tabs should show the message.

TypeFerry serves the React client and proxies both
TypeFerry HTTP routes and `/typeferry-ws` WebSocket upgrades to the backend on
port 8002 during development, so the client uses `window.location.origin`
without manual host, port, or protocol configuration.

## Sample architecture

Application code is intentionally flat beneath the project root: React lives
in `client/`, portable contracts in `common/`, Node-only code in `server/`, and
shared test setup in `test/`. The `@/` alias resolves to the project root, so
layer-qualified imports such as `@/common/messages` remain explicit without an
intermediate `src/` directory.

The `messages` namespace demonstrates the intended flow:

1. The TypeFerry server authenticates the development token and exposes protected
   `messages.list` and `messages.create` methods.
2. `messages.create` persists through the `MessageStore` seam in
   `server/data/message-store.ts`.
3. After the acknowledged write, the server emits `messages:changed` on the
   authenticated owner's private channel.
4. React receives the event through `useRemoteEvent` and refetches the
   authoritative list instead of treating the event payload as durable state.

The sample uses one account. Both tabs subscribe to `SAMPLE_USER_ID`.
The server checks the channel against the authenticated user. When adding
real accounts, take the channel from the signed-in session and keep that check.

Both `InMemoryMessageStore` and the committed `SAMPLE_AUTH_TOKEN` are
development seams. Replace `InMemoryMessageStore` (via `setMessageStore(...)`
or by implementing `MessageStore` with your chosen database such as PostgreSQL,
`typeferry/sqlite`, or `typeferry/mongodb`) and replace `SAMPLE_AUTH_TOKEN` with
a real authentication provider before shipping to production.

## Commands

The core workflow is available through `just`:

```sh
just install
just develop
just test
just lint
just typecheck
just build
just docker-build
just docker-run
```

The recipes delegate to the same npm and Docker commands shown below, so either
interface remains suitable for automation.

```sh
npm run develop          # Vite + watched Node backend
npm run test:unit        # pure/config/store tests
npm run test:integration # server method + store integration tests
npm run test:browser     # Chromium React tests
npm run typecheck
npm run lint
npm run format:check
npm run build
npm audit --audit-level=low
```

Run `npx playwright install chromium` before the first browser test.

TypeFerry owns the Vite, Vitest, ESLint, and Prettier presets behind these
commands. Add `typeferry.config.ts`, `eslint.config.ts`, or `prettier.config.mjs`
overrides only when changing supported framework defaults.

## Environment

Server configuration is validated at startup:

- `CLIENT_ORIGIN`: allowed browser origin (falls back to `RENDER_EXTERNAL_URL`
  on Render when unset; set explicitly when using a custom domain).
- `LOG_LEVEL`: `debug`, `info`, `warn`, or `error`.
- `NODE_ENV`: `development`, `test`, or `production`.
- `PORT`: TypeFerry HTTP/WebSocket port.
- `SAMPLE_AUTH_TOKEN`: development authentication token, at least 16 characters.

The browser bundle includes `VITE_SAMPLE_AUTH_TOKEN` or the default sample
token from `.env.server.example`. Treat this value as public.

## Production build

`npm run build` writes the Vite client to `dist/client` and bundles the Node
entry and its runtime dependencies to `dist/server/index.cjs`. Bundling keeps
CommonJS-only transitive packages interoperable with the Node server while the
application source remains ESM.

To preview the build locally, stop the development server. Load the sample
environment and set production mode so the server serves the built client.

```sh
NODE_ENV=production CLIENT_ORIGIN=http://localhost:8002 \
  node --env-file=.env.server dist/server/index.cjs
```

Open <http://localhost:8002>. If the host supplies all environment variables,
including `NODE_ENV=production`, use `npm start` instead. Keep `.env.server`
and all real credentials out of version control.

## Production container

The multi-stage Docker image builds the React client and bundled Node server,
then copies only `dist` into a non-root runtime image. TypeFerry's Hono app serves
the Vite assets, SPA routes, `/healthz`, RPC, and WebSocket traffic on one port.

```sh
docker build -t typeferry-template .
docker run --rm \
  --env-file .env.server \
  --env NODE_ENV=production \
  --env CLIENT_ORIGIN=http://localhost:8002 \
  --publish 127.0.0.1:8002:8002 \
  typeferry-template
```

Container environments should inject configuration through Docker or the
deployment platform; `.env.server` is not copied into the image. `/healthz`
checks `getMessageStore().checkHealth()` and drives the image health check.

For Render, deploy directly from the included [`render.yaml`](render.yaml)
Blueprint using the same Docker image. Render injects `PORT` and
`RENDER_EXTERNAL_URL` automatically; configure `SAMPLE_AUTH_TOKEN` and (for a
custom domain) `CLIENT_ORIGIN` in the Render dashboard alongside any database
environment variables added by your application.
