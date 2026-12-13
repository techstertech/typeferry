# Build TypeFerry applications with an AI coding agent

Use this guide when an AI coding agent is creating or changing a consumer
application built with the published TypeScript package. For work on the
TypeFerry repository itself, use the separate
[maintainer task router](README.md).

## Install the optional skill

For task-specific help, copy the complete [TypeFerry skill](../../skills/typeferry/SKILL.md)
directory from a checkout into your agent's skills directory. The skill includes
its own references. It works independently of the checkout and package.

For Codex, run these commands from the TypeFerry repository root. Replace
`/path/to/app` with the application root. Use a fresh destination to avoid
overwriting an existing skill.

```sh
dest=/path/to/app/.agents/skills/typeferry
mkdir -p "$(dirname "$dest")" && mkdir "$dest" && cp -R skills/typeferry/. "$dest/"
```

In a new session, try `Use $typeferry to review this event subscription.`
The agent should open the events reference. It can skip unrelated database
and interface guides. For the full application workflow, continue below.

## Start with the supported path

Prefer the [application template](../../template/README.md) when starting a
React and Node.js application. It is executable reference code, not framework
source to import. For an existing application, check its installed version first.
For a new dependency, follow the [package installation guide](../../typeferry-ts/README.md).

Before editing, inspect the application's `package.json`, nearest `AGENTS.md`,
runtime manager, existing directory layout, environment contract, and tests.
Preserve application-owned choices unless the user asks to replace them.

Do not import TypeFerry's repository source, copy files from `dist/`, or invent
exports. Use only paths declared by the installed package:

| Concern                    | Public import                 |
| -------------------------- | ----------------------------- |
| Framework-agnostic client  | `typeferry/client`            |
| Node.js server             | `typeferry/server`            |
| RPC decorators             | `typeferry/server/decorators` |
| Transport adapters         | `typeferry/server/transports` |
| React integration          | `typeferry/react`             |
| Offline access store       | `typeferry/offline`           |
| PWA & service worker       | `typeferry/pwa`, `typeferry/pwa/sw` |
| Authentication             | `typeferry/auth`, `typeferry/auth/server/webauthn` |
| Native iOS & passkeys      | `typeferry/native`            |
| EJSON                      | `typeferry/ejson`             |
| MongoDB extension          | `typeferry/mongodb`           |
| SQLite client & descriptors | `typeferry/sqlite`           |
| SQLite server (`node:sqlite`) | `typeferry/sqlite/server`  |
| SQLite React hook          | `typeferry/sqlite/react`      |
| Application configuration  | `typeferry/config`            |
| Base TypeScript presets    | `typeferry/tsconfig/base.json`, `typeferry/tsconfig/config.json` |
| ESLint flat config preset  | `typeferry/eslint`            |
| Prettier config preset     | `typeferry/prettier`          |
| Vitest-compatible test API | `typeferry/test`              |

Consult the installed `typeferry/package.json` when validating an import not
listed here. Internal file paths are not public contracts.

## Conventional application contract

The canonical [application framework guide](../typescript/application-framework.md)
documents the complete CLI, configuration, migration, and troubleshooting
contract. The essentials for agent execution follow.

The package-owned commands understand this root-level structure:

```text
client/              browser and React code
  index.html          required client entry
common/              portable types, constants, and schemas
server/              Node-only code
  index.ts            required server entry
test/                optional shared test setup
dist/                 generated build output
```

The `@/` alias resolves to the application root. Keep portable contracts in
`common/`; use `import type` for inferred server contracts. Keep server runtime imports out of browser code. TypeFerry
provides zero-config `typeferry lint` and `typeferry format` commands alongside
`typeferry/eslint` and `typeferry/prettier` for optional local override files, as
well as managed Git hooks (`typeferry hooks install`, `typeferry pre-commit`,
and `hooks` configuration in `typeferry.config.ts`). Applications choose their TypeScript settings, runtime manager, environment and container setup.

Use these scripts unless the application already has equivalent wrappers:

```json
{
  "scripts": {
    "prepare": "typeferry hooks install",
    "develop": "typeferry develop",
    "build": "typeferry build",
    "lint": "typeferry lint",
    "lint:fix": "typeferry lint --fix",
    "format": "typeferry format",
    "format:check": "typeferry format --check",
    "test": "typeferry test",
    "test:unit": "typeferry test unit",
    "test:integration": "typeferry test integration",
    "test:browser": "typeferry test browser",
    "audit": "typeferry audit",
    "smoke:client-bundle": "typeferry smoke client"
  }
}
```

`typeferry develop` runs the browser application and watched Node server.
Arguments following `--` go to the server. `typeferry build` writes the client
to `dist/client/` and the server bundle to `dist/server/index.cjs` (externalizing
`'vite'`, enabling UTF-8 / `keepNames`, and checking bundle syntax via
`node --check`); production startup remains application-owned. Use
`typeferry package-runtime` inside minimal multi-stage container builds to copy
declared server externals cleanly into a standalone `runtime/` directory.

## Configure only when necessary

Do not create `typeferry.config.ts` for a conventional application. When a
supported default must change, use the installed configuration types. For example,

```ts
import { defineConfig } from 'typeferry/config'

export default defineConfig({
  development: {
    clientPort: 8000,
    serverPort: 8002,
    serverEnvironmentFile: '.env.server',
  },
  build: {
    target: 'es2023',
    sourceMaps: true,
  },
  test: {
    integration: { timeout: 30_000 },
    browser: { browser: 'chromium' },
  },
})
```

The browser may be `chromium`, `firefox`, or `webkit`. Unknown keys fail
validation. Do not add raw Vite or Vitest configuration alongside the
framework commands; first verify that the requested behavior is supported by
`TypeFerryConfig`.

Configure Tailwind v4 in the client stylesheet. Keep `@import "tailwindcss"`
and add CSS-first `@theme`, `@source`, or `@plugin` directives there. If a
legacy root `tailwind.config.js` is unavoidable, load it explicitly from
`client/styles.css` with `@config "../tailwind.config.js"`. Do not add Tailwind
options to `typeferry.config.ts` or attempt to pass a configuration object to
the Tailwind Vite plugin.

## Implement one vertical slice

For a new RPC feature, keep one end-to-end contract visible:

1. Define portable input, result, event names, and runtime schemas in
   `common/`.
2. Implement and register a namespace under `server/` using public decorators.
3. Validate every network input at runtime; TypeScript types are not runtime
   validation.
4. Configure authentication centrally, then enforce resource authorization
   inside protected methods.
5. Export the inferred namespace API type for typed consumers.
6. Call it through `typeferry/client` or `typeferry/react` and handle loading,
   error, reconnecting, and empty states.
7. Test the smallest behavior first, then expand to the affected project.

Use server events as invalidations when durable data has another source of
truth. Emit only after a successful write, scope protected events to the
authorized identity or room, and refetch authoritative state in the client.

Detailed contracts and examples:

- [Server and RPC](../typescript/server-rpc.md)
- [Client](../typescript/client.md)
- [React](../typescript/react.md)
- [Authentication](../typescript/authentication.md)
- [Events and channels](../typescript/events-and-channels.md)
- [MongoDB](../typescript/mongodb.md)
- [EJSON](../typescript/ejson.md)
- [Deployment](../typescript/deployment.md)
- [iOS applications](../typescript/ios-applications.md)

## Test by project

Name tests according to the environment they require:

| Test kind                    | Filename                   | Command                      |
| ---------------------------- | -------------------------- | ---------------------------- |
| Pure or non-DOM              | `*.unit.spec.ts(x)`        | `typeferry test unit`        |
| Database/service integration | `*.integration.spec.ts(x)` | `typeferry test integration` |
| Real browser and React       | `*.browser.spec.tsx`       | `typeferry test browser`     |

Optional setup files are `test/setup-unit.ts`, `test/setup-integration.ts`, and
`test/setup-browser.ts`. Import Vitest APIs from `typeferry/test`, browser
iframe/gesture helpers from `typeferry/test/browser`, and server/HTTP/MongoDB
integration harnesses (`createMethodCaller`, `createIntegrationSetup`,
`getTestMongoUri`) from `typeferry/test/server`. Browser tests also have Vitest
globals because browser mocking cannot be reliably mirrored through a
re-export; use the global `vi` there.

Do not replace integration tests with mocks when the behavior depends on a
database, transaction, change stream, transport, or process lifecycle. Do not
use a DOM shim in place of the real browser project.

## Security and production boundaries

- Never copy sample tokens, secrets, origins, or database credentials into a
  production configuration.
- `@Protected()` requires authentication but does not prove authorization for
  a requested resource.
- Allow only necessary context keys and origins.
- Keep secrets in runtime environment injection, not browser source or image
  layers.
- Provide readiness for critical dependencies and graceful shutdown for the
  server and application-owned resources.
- Verify WebSocket upgrades as well as HTTP routes behind a production proxy.
- Use shared event propagation when clients on different replicas must observe
  the same events.

## Agent completion contract

Before claiming completion, report which checks actually ran and any skipped
checks or environmental limitations. For a normal application change, run the
narrowest relevant test first and then, when the application defines them:

```sh
npm run format:check
npm run lint
npm run typecheck
npm run test:unit
npm run test:integration
npm run test:browser
npm run build
npm run smoke:client-bundle
npm run audit
```

Confirm that `dist/client/` and `dist/server/index.cjs` exist after a successful
build. For deployment changes, also start the production artifact, check its
readiness endpoint, exercise an RPC request and WebSocket connection, and
confirm the process runs with the intended identity and injected environment.

Stop and ask for direction before changing authentication architecture,
persisted data formats, production dependencies, deployment topology, or a
public contract. Do not silently broaden a feature request into framework or
infrastructure replacement.
