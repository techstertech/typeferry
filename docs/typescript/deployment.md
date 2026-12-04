# Deployment

Deploy the TypeScript server as a Node.js application that owns one HTTP listener for health, HTTP RPC, WebSocket upgrades, and—when desired—static assets.

## Build contract

Applications consume TypeFerry's compiled ESM package exports. Do not point bundlers or TypeScript aliases at package source. The framework build is verified from `typeferry-ts/` with:

```sh
npm ci
npm run typecheck
npm test
npm run build
npm pack --dry-run
```

Applications install TypeFerry from npm. The [template](../../template/README.md)
builds and tests against the published package rather than the repository source
tree.

For conventional applications, `typeferry build` owns the client and server
compilation and produces `dist/client/` plus `dist/server/index.cjs`. See the
[application framework guide](application-framework.md) for the build contract;
production startup and infrastructure remain application-owned.

Server dependencies are bundled by default. Applications may configure
`build.server.external` for packages that must resolve from `node_modules` at
runtime. TypeFerry accepts only direct production dependencies and leaves their
imports in `dist/server/index.cjs`; the application remains responsible for
shipping the matching lockfile-derived production installation. In a
multi-stage npm container, prune with `npm prune --omit=dev` only after the
build, then copy the resulting `node_modules`, manifest, and lockfile into the
runtime image. Do not curate or reinstall external packages separately because
that can drift from the graph used to verify the build.

## Production checklist

- Terminate TLS at the application or a proxy that supports WebSocket upgrades.
- Forward the client IP/protocol headers only through trusted proxies and configure origins explicitly.
- Inject database, Redis or Valkey (`redis://`, `rediss://`, `valkey://`, `valkeys://`), OAuth, signing, and session secrets at runtime.
- Ship every configured server external from the verified production dependency graph.
- Replace sample authentication and enforce authorization on every protected resource.
- Expose readiness that checks critical dependencies; use graceful shutdown for the HTTP server, clients, database, and observers.
- Use Redis or Valkey event propagation when clients connected to different replicas must share events.
- Keep sticky sessions only if application state truly requires them; prefer shared external state.
- Set request, body, idle, auth, and shutdown timeouts appropriate to the environment.

## Deploying to Render (and similar single-port platforms)

Render, Railway, Fly.io, and similar platforms terminate TLS in front of one
HTTP port (`PORT`) and forward both HTTP and WebSocket upgrades to the same
process:

1. **Client (`typeferry/client` / `typeferry/react`)**: Omit `backend`,
   `host`, `port`, and `secure` when the browser loads your app from the same
   origin as the TypeFerry server. `<ClientProvider>` and `new Client()`
   automatically use `window.location.origin` (`https://` maps to `wss://`, and
   `http://` maps to `ws://`). For split frontend/backend deployments, pass a
   string origin (`backend: 'https://api.example.com'`); TypeFerry infers
   `wss://api.example.com` automatically unless `webSocketOrigin` is needed for
   a separate host.
2. **Server (`typeferry/server`)**: Bind `host: '0.0.0.0'` on
   `Number(process.env.PORT ?? 8002)`, serve `dist/client/` from the same Hono
   app, and allow the public origin in `origins` (for example,
   `process.env.CLIENT_ORIGIN || process.env.RENDER_EXTERNAL_URL`; set
   `CLIENT_ORIGIN` explicitly when you attach a custom domain).
3. **Health check**: Point Render's health check path at `/healthz`.

The template's production build writes a Vite client and bundled Node server, serves them from one process, includes `/healthz`, provides a multi-stage non-root container, and includes a [`render.yaml`](../../template/render.yaml) Blueprint example. Review its [production instructions](../../template/README.md#production-build) as an application example, not a universal deployment prescription.
