# TypeFerry application template instructions

This directory is a standalone TypeScript application template. Run commands
from `template/`; it is not an npm workspace member of the parent repository.
Use the canonical
[consumer-agent guide](https://github.com/techstertech/typeferry/blob/main/docs/agents/application-development.md)
for TypeFerry
application workflows and this file for template-specific constraints.

## Toolchain

- Mise is the only runtime version manager. Pin Node in `.mise.toml` and use
  that Node distribution's bundled npm; do not add a separate npm tool,
  `.nvmrc`, `.node-version`, Volta, or asdf files.
- Keep `.npmrc` tracked and credential-free. It owns repository-local npm
  behavior, not runtime installation or registry credentials.
- From this directory, run `export PATH="$(dirname "$(mise which node)"):$PATH"`
  before npm commands. Check `node -v` and `npm -v` against `package.json`.
- Install dependencies with npm so `package.json` and `package-lock.json` stay
  synchronized. Run `npm audit --audit-level=low` after dependency changes.
- The `justfile` is a convenience interface over npm and Docker. Keep its core
  recipes aligned with package scripts and the documented container command.

## TypeFerry release pin

In the TypeFerry repository, run `just verify-template-release` from the
repository root. This read-only check needs curl, jq and GitHub API access.
It compares the latest release asset URL, manifest, lockfile version and
resolution, and checks that an integrity digest exists. It cannot establish
provenance or compatibility. If GitHub is unavailable, report the failure.

When the pin is stale, verify the released archive and its attestations.
From `template/`, run `npm install "<verified-archive-url>"`
with the exact GitHub Release asset URL. Use the current public APIs in the
example and tests. Run the checks below and repeat the root check. Commit
the manifest, lockfile and affected examples together.

## Architecture

- Client code lives in root-level `client/`, portable contracts in `common/`,
  Node-only code in `server/`, and shared test setup in `test/`. There is no
  intermediate `src/` directory. Use `@/` imports, which resolve from the
  template root, and preserve these layer boundaries.
- Application UI is React with Tailwind CSS. Keep `styles.css` as the Tailwind
  entry point and express component styling with utilities rather than adding
  a parallel raw-CSS component system.
- Consume only published `typeferry` exports. Never alias or import its
  source tree.
- The template ships database-agnostic with a typed `MessageStore` port and
  ephemeral `InMemoryMessageStore` seam in `server/data/message-store.ts`.
  Replace it with your chosen database adapter (such as `typeferry/mongodb`,
  `typeferry/sqlite`, or a SQL client) before production without leaking storage
  details into `client/` or `common/`.
- Protected persisted changes emit owner-scoped TypeFerry events only after the
  database write succeeds. Clients treat events as invalidations and refetch
  authoritative RPC state.
- The sample bearer token is a development seam, not a production identity
  system. Replace it with the application's real authentication contract.
- The production image runs as a non-root user and contains only built output.
  Keep secrets out of image layers, preserve `/healthz`, and verify static,
  RPC, and WebSocket routes whenever container or server routing changes.
- Local development, builds, linting, and formatting use the package-owned
  TypeFerry commands. Keep Vite, Vitest, proxy, and process-orchestration
  configuration out of the application, and extend ESLint/Prettier through
  `typeferry/eslint` and `typeferry/prettier`.

## Type and quality contracts

- Keep TypeScript strict. Do not add `any`, non-null assertions, unchecked
  index access, or weaker compiler options.
- Keep the thin ESLint (`typeferry/eslint`) and Prettier (`typeferry/prettier`)
  configurations aligned. Lint runs with zero warnings and enforces React,
  React hooks, security, type, import sorting, formatting, and layer
  boundaries.
- Use semantic comments only for non-obvious invariants. Public or complex
  contracts should use multiline JSDoc/TSDoc.

## Tests and verification

- Pure and non-DOM tests use `*.unit.spec.ts(x)` with Vitest Unit.
- Server integration tests use `*.integration.spec.ts(x)` with the integration
  test setup and store reset hooks.
- React and DOM tests use `*.browser.spec.tsx` with Vitest Browser and Chromium;
  never add jsdom.
- Design tests before implementation. Run the affected split suite first, then
  `npm run format:check`, `npm run lint`, `npm run typecheck`, both builds, and
  `npm audit --audit-level=low` before committing.
- Keep commits semantic and path-limited to the unit of work. Do not bypass Git
  hooks unless explicitly instructed.
