# Project setup, CLI or builds

For a new TypeScript app, use a verified GitHub Release archive from
`techstertech/typeferry`. Match Node and npm to its manifest. The reference
template pins a specific archive and uses development credentials and memory storage.

For the conventional layout, start with `client/index.html` and `server/index.ts`.
The `@/` alias starts at the app root. Put portable schemas in `common/`.
Use the app scripts for `typeferry develop` and `typeferry build`. Add
`defineConfig` from `typeferry/config` only for supported overrides.
Check the web output in `dist/client/` and `dist/server/index.cjs`.
Verify runtime dependencies, readiness and WebSocket upgrades before deployment.
