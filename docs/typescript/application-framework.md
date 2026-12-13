# TypeScript application framework

TypeFerry provides a conventional development, production-build, lint, format,
and test toolchain through the published `typeferry` package. Applications use
the framework commands without maintaining TypeFerry-specific Vite, Vitest,
esbuild, proxy, ESLint, Prettier, or process-orchestration files.

For a first run, use [Getting started](../getting-started.md). For an existing
application, choose a task:

- [Develop](#develop) · [Test](#test) · [Lint and format](#lint-and-format) · [Git hooks](#git-hooks)
- [Build](#build) · [Deploy](deployment.md) · [Build for iOS](ios-applications.md)
- [Configure](#optional-configuration) · [Migrate](#migrate-an-existing-application) · [Upgrade](#upgrade) · [Troubleshoot](#troubleshooting)

## Install and add scripts

```sh
npm install https://github.com/techstertech/typeferry/releases/download/v0.38.1/typeferry-0.38.1.tgz
```

Expose the package-owned commands through the application manifest:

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
    "typecheck": "typeferry typecheck",
    "test": "typeferry test",
    "test:unit": "typeferry test unit",
    "test:integration": "typeferry test integration",
    "test:browser": "typeferry test browser"
  }
}
```

Run commands from the application or any descendant directory. TypeFerry finds
the nearest ancestor `package.json` and treats that directory as the
application root.

## Conventional structure

No TypeFerry configuration file is required when the application follows these
paths:

```text
client/
  index.html          browser entry
common/               browser/server portable contracts
server/
  index.ts            Node.js entry
test/                  optional shared test setup
dist/                  generated output
```

The `@/` alias resolves to the application root. Keep portable code in
`common/`; browser code must not import Node-only `server/` modules. The build
fails when `client/index.html` or `server/index.ts` is missing. TypeFerry owns
`dist/`; `typeferry build` removes it before writing a new build.

## Develop

```sh
npm run develop
```

`typeferry develop`:

- serves the React client through Vite on port `8000` by default;
- builds and watches the Node server;
- starts the bundled server with Node's watch mode and `.env.server`;
- proxies TypeFerry HTTP routes and `/typeferry-ws` WebSocket upgrades from the client server to server port `8002`;
- resolves React from the application to preserve a single runtime instance;
- writes tagged process output to the terminal and `dev.log`; and
- shuts down the client server, compiler, and backend process together.

Forward application-specific arguments to `server/index.ts` after `--`:

```sh
typeferry develop -- --seed
```

Arguments placed before `--` are rejected.

The development server proxies TypeFerry's `/__h`, `/oauth`, `/mcp`, and
`/.well-known` HTTP routes as well as `/typeferry-ws` WebSocket upgrades
automatically (without intercepting Vite's own HMR WebSocket). Matching uses
complete path segments, so `/mcp` and `/mcp/...` reach the backend while
`/mcp-tools` remains a client route. The browser-visible host is preserved for
protocol and authorization metadata, and `/__h` cookies are normalized for the
localhost origin.

## Build

```sh
npm run build
```

The client and server build concurrently and produce:

```text
dist/
  client/              production client assets and Vite manifest
  server/
    index.cjs           bundled Node.js entry
    index.cjs.map       source map when enabled
```

The stable production artifacts are `dist/client/` and
`dist/server/index.cjs`.

Production startup remains application-owned. A typical manifest uses:

```json
{
  "scripts": {
    "start": "node dist/server/index.cjs"
  }
}
```

The framework does not own the production environment, process supervisor,
Dockerfile, Compose services, TLS proxy, database, or secret injection. See
[deployment](deployment.md) for operational requirements.

### Opt-in PWA offline shell

Applications that want an offline web shell can enable `build.pwa` in
`typeferry.config.ts`. After building the client and server, TypeFerry collects
the shell entrypoint HTML, module scripts, stylesheets, CSS font dependencies,
and matched root assets into `__OFFLINE_SHELL_WARM_URLS__`, resolves the Git
revision into `__COMMIT_HASH__`, and bundles `client/sw.ts` into
`dist/client/sw.js` for the web target (`ios` targets skip service worker emit
unless configured explicitly in `build.pwa.targets`):

```ts
import { defineConfig } from "typeferry/config";

export default defineConfig({
  build: {
    pwa: {
      enabled: true,
      warmUrls: {
        rootAssetPatterns: [/^pwa-icon-[^/]+\.png$/],
        excludePatterns: [/-(?:cyrillic|greek|vietnamese).*\.woff2$/i],
      },
    },
  },
});
```

Inside `client/sw.ts`, call `installServiceWorkerRuntime(...)` from
`typeferry/pwa/sw` (defaulting to `'network-first'` HTML navigation, with
opt-in `'cache-first'`, `staleWhileRevalidateFallback`, `serviceWorkerPath`,
`warmFailOnError`, and `warmFetchCacheMode`). On the browser client, use
`registerServiceWorker` (with optional `autoActivateOnIdle: false`),
`createAppUpdateController`, `reloadForUpdate`, and `syncPushSubscription` from
`typeferry/pwa`, `useAppUpdate` and `ConnectivityProvider` /
`useConnectivity` / `useServerReachable` from `typeferry/react`, and
`createOfflineAccessStore` from `typeferry/offline`. Applications bundled with
standalone Vite without `typeferry build` can also use `createPwaVitePlugin` from
`typeferry/application/pwa-build`.

### External server packages

The server bundle includes runtime dependencies by default. Keep a package
external when it cannot be bundled safely—for example, because it contains a
native Node.js addon or loads assets relative to its installed package:

```ts
import { defineConfig } from "typeferry/config";

export default defineConfig({
  build: {
    server: {
      external: ["sharp", "mongodb", "@scope/runtime/subpath"],
    },
  },
});
```

Every external must be a bare npm package specifier. Scoped packages and
package subpaths are supported; relative paths, absolute paths, Node built-ins,
URLs, and wildcard patterns are not. TypeFerry verifies that the owning package
is a direct entry in the application's `dependencies`. A package available only
through `devDependencies` or transitive hoisting is rejected because it may not
survive a production-only install.

The configured list applies to the watched development server and the
production server build (`'vite'` is always externalized, and server bundles
default to `charset: 'utf8'`, `keepNames: true`, and automatic `node --check`
syntax verification after emit). TypeFerry leaves each matching import in the
generated server artifact; it does not install or copy the package. Production
images and other deployment environments must ship the lockfile-derived runtime
graph. A multi-stage image can either run `npm prune --omit=dev` or extract
only the declared server closure with `typeferry package-runtime`:

```sh
typeferry package-runtime --source node_modules --output runtime --roots-file server-runtime-packages.json
```

When `--roots-file` and `--root` are omitted, `typeferry package-runtime`
defaults to `build.server.external` (excluding `'vite'`).

### Security audit and client smoke checks

Run `typeferry audit` to verify both the exact pinned `engines.node` release
against the official Node.js security release index and package advisories via
bounded `npm audit --audit-level=low` retries (`--skip-node`, `--skip-packages`,
`--max-attempts N`).

Run `typeferry smoke client` after `typeferry build` to serve `dist/client/`
on a temporary loopback HTTP server and verify in headless Chromium that the
compiled app boots without uncaught `pageerror`s or a fatal error boundary
(`--dir`, `--settle-ms`, `--fatal-heading`).

## Test

Run every project or select one environment:

```sh
typeferry test
typeferry test unit
typeferry test integration
typeferry test browser
typeferry test unit --watch
typeferry test unit -- server/example.unit.spec.ts
```

| Project     | Discovery pattern          | Runtime behavior                                            |
| ----------- | -------------------------- | ----------------------------------------------------------- |
| Unit        | `*.unit.spec.ts(x)`        | Serial pure and non-DOM tests with decorator transform      |
| Integration | `*.integration.spec.ts(x)` | Serial execution, decorator transform, configurable timeout |
| Browser     | `*.browser.spec.ts(x)`     | Serial Playwright browser tests with React and Tailwind     |

The launcher sets `NODE_ENV=test` when the application has not supplied an
explicit value, matching Vitest's CLI convention without replacing a custom
test environment.

Discovery covers `client/`, `common/`, `server/`, and `test/`. Add optional
application setup in:

- `test/setup-unit.ts`
- `test/setup-integration.ts`
- `test/setup-browser.ts`

Import the test API through TypeFerry instead of depending on a hoisted
transitive Vitest installation:

```ts
import { describe, expect, it, vi } from "typeferry/test";
```

`typeferry/test` mirrors the Vitest version installed by TypeFerry plus
browser coordinate/input helpers (`toBrowserPagePoint`,
`waitForBrowserInputFrame`, `revealBrowserInputSurface`). Dedicated subpaths
keep Node-only test helpers isolated from browser bundles:

- `typeferry/test/browser`: browser-safe DOM coordinate and input frame helpers.
- `typeferry/test/server`: `createMethodCaller`, `normalizeTestContextUser`,
  `createNodeTestHonoApp`, `getTypeFerryHttpServer`, `parseRpcAuthResponse`,
  `loginHttpUser`, `callHttpMethod`, `getTestMongoUri`, `clearTestMongoDatabase`,
  `dropTestMongoDatabase`, and `createIntegrationSetup`.

Vitest exports follow the installed Vitest release and do not receive an
independent TypeFerry compatibility guarantee. Browser tests also expose Vitest
globals; use the global `vi` when browser transformation cannot mock through the
re-export.

Arguments after `--` are forwarded to Vitest. Use this boundary for focused
file filters and runner options; TypeFerry command options such as `--watch`
must remain before it.

Testing Library and other libraries imported directly by application tests
remain application dependencies.

## Lint and format

TypeFerry bundles ESLint (`10.x`), Prettier, and the baseline `@eslint-react`,
`react-hooks`, TypeScript, security, import-sorting, and Tailwind CSS plugins:

```sh
typeferry lint
typeferry lint --fix
typeferry lint -- --max-warnings 5 client/app.tsx
typeferry format
typeferry format --check
typeferry format -- client/app.tsx
typeferry typecheck
typeferry typecheck --group runtime --concurrency 4
typeferry typecheck --files client/main.ts common/contract.ts
typeferry typecheck --changed --base origin/main
typeferry typecheck --staged --no-cache
typeferry clean [--cache]
```

Both commands run zero-config out of the box when the application has no local
ESLint or Prettier configuration. `typeferry lint` defaults to `--max-warnings 0`,
enforces strict TypeScript, React and React hooks rules, `simple-import-sort`,
`complexity: 10`, security checks, Prettier formatting, and `client/` /
`common/` / `server/` layer boundaries. `typeferry format` writes formatting by
default (`--check` verifies without modifying files), enables `jsxSingleQuote`,
sorts Tailwind CSS classes, and always applies TypeFerry's generated-artifact
ignores alongside any local `.prettierignore`.

`typeferry typecheck` checks `tsconfig.json`, optional `tsconfig.develop.json`,
and configured `typecheck.projects` (applications can extend
`typeferry/tsconfig/base.json` and `typeferry/tsconfig/config.json`). By default,
non-emitting projects run concurrently up to `typecheck.concurrency` (default
`min(4, availableParallelism)`), write managed incremental `.tsbuildinfo` caches
under `node_modules/.cache/typeferry/typecheck/`, buffer per-project output
without interleaving, report all failing projects in one pass (or stop early
with `--fail-fast`), and print a per-project timing summary:

- `--group <name>` (repeatable): restrict checking to named groups defined in
  `typecheck.groups` or per-project `groups`.
- `--concurrency <N>`: cap concurrent `noEmit` compiler processes.
- `--files <path...>` / `--changed [--base <ref>]` / `--staged`: resolve touched
  files to owning `tsconfig` projects (including `extends` and project-reference
  dependents).
- `--engine <tsc|tsgo>`: run `tsc` or a consumer-installed
  `@typescript/native-preview` (`tsgo`) binary.
- `--no-cache` / `--incremental`: disable or force managed `.tsbuildinfo`
  caching (or pass `--force` to `mode: 'build'` projects).
- `-- <tsc-args...>`: forward raw TypeScript flags; explicit `-p`, `-b`, or
  metadata flags (`--version`, `--help`, `--showConfig`, `--init`) bypass
  multi-project orchestration.

`typeferry clean` removes `node_modules/.vite`, the managed typecheck cache
directory (`typecheck.cacheDir`), and `dist/` (`--cache` clears only caches).

`typeferry migrate create <name> [--dir dir] [--import-path spec] [--symbol name]`
scaffolds a timestamped MongoDB migration file and appends its import to `index.ts`
using `migrations` defaults configured in `typeferry.config.ts` (default
`dir: 'server/migrations'`, `importPath: '@/server/migrator'`, `symbol: 'Migrator'`).

To override defaults or enable IDE extension auto-discovery, add thin local
configuration files that extend the exported presets:

```ts
// eslint.config.ts
import { defineEslintConfig } from "typeferry/eslint";

export default defineEslintConfig({
  ignores: ["generated/**"],
  globals: { __BUILD_ID__: "readonly" },
  overrides: [{ rules: { complexity: "off" } }],
});
```

```js
// prettier.config.mjs
import { definePrettierConfig } from "typeferry/prettier";

export default definePrettierConfig({ printWidth: 100 });
```

When a local `eslint.config.*`, Prettier config file, or `.prettierignore`
exists at the application root, `typeferry lint` and `typeferry format` defer to
it automatically, and `defineEslintConfig` respects the local Prettier settings
without overriding them. Pass `prettier: false` to `defineEslintConfig` to
disable `prettier/prettier` inside ESLint.

## Git hooks

TypeFerry manages `pre-commit`, `post-commit`, and `pre-push` Git hooks without
requiring `husky`, `lint-staged`, or a `.husky/` directory:

```sh
typeferry hooks install [--force]
typeferry hooks uninstall
typeferry pre-commit
typeferry pre-commit --no-format --no-lint --no-typecheck
typeferry hooks run post-commit
```

Add `"prepare": "typeferry hooks install"` in `package.json` to install executable
shims in `<git-common-dir>/typeferry-hooks` and configure `core.hooksPath`
automatically after `npm install` (set `TYPEFERRY_SKIP_HOOKS=1` to skip in
containers or CI). By default, `typeferry pre-commit` formats staged files with
`typeferry format`, runs `typeferry lint --fix --cache`, preserves any unstaged
hunks on partially staged files, and runs `npm run typecheck` (or `tsc --noEmit`).
Set `hooks.preCommit.typecheck` to `{ mode: 'staged', group?: 'runtime' }` to
delegate directly to `typeferry typecheck --staged`.

Configure hook behavior, container runners, or `post-commit` / `pre-push` commands
in `typeferry.config.ts`:

```ts
import { defineConfig } from "typeferry/config";

export default defineConfig({
  hooks: {
    runner: ["just", "app"],
    preCommit: {
      format: true,
      lint: true,
      typecheck: { mode: "staged", group: "runtime" },
      commands: [],
    },
    postCommit: ["git rev-parse HEAD > commit"],
    prePush: ["npm run audit"],
  },
});
```

When `hooks.runner` is set, the installed POSIX shim automatically forwards
`GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`, `GIT_COMMITTER_NAME`, and
`GIT_COMMITTER_EMAIL` through `env` so nested containers preserve commit
identity.

In monorepos with nested applications (for example under `apps/`), each
installed application registers in `<git-common-dir>/typeferry-hooks/registry.json`
and runs in a change-scoped subshell when staged changes, commits, or pushed
commits touch that application directory. `typeferry hooks install` preserves any
pre-existing non-TypeFerry `core.hooksPath` while still updating
`<git-common-dir>/typeferry-hooks` so existing repo hooks can chain to it (or
pass `--force` to replace `core.hooksPath`).

## Optional configuration

Create `typeferry.config.ts` only when a supported default must change:

```ts
import { defineConfig } from "typeferry/config";

export default defineConfig({
  development: {
    clientPort: 8000,
    serverPort: 8002,
    serverEnvironmentFile: ".env.server",
    proxyRoutes: [
      { pathPrefix: "/api" },
      { pathPrefix: "/assets", preserveHostHeader: true },
      {
        pathPrefix: "/blog",
        hostnames: ["showcase.localhost"],
        preserveHostHeader: true,
      },
    ],
  },
  build: {
    target: "es2023",
    sourceMaps: true,
    server: {
      external: [],
    },
  },
  test: {
    integration: {
      timeout: 30_000,
    },
    browser: {
      browser: "chromium",
    },
  },
  typecheck: {
    projects: [
      {
        path: "tsconfig.json",
        name: "runtime",
        groups: ["runtime", "all"],
        maxOldSpaceSizeMb: 4096,
      },
      {
        path: "tsconfig.tests.json",
        name: "tests",
        groups: ["all"],
        mode: "noEmit",
      },
    ],
    groups: {
      fast: ["runtime"],
    },
    defaultGroup: "all",
    concurrency: 4,
    incremental: true,
    cacheDir: "node_modules/.cache/typeferry/typecheck",
    engine: "tsc",
  },
});
```

The application-root `@/` alias is available while loading this file, so
extensions can import application-owned helpers through the same stable paths
used by client and server code.

Supported browser values are `chromium`, `firefox`, and `webkit`. Configuration
validation rejects unknown fields, invalid ports, empty strings, and
non-positive timeouts. Application proxy prefixes must be non-root paths
without queries, fragments, or trailing slashes. They default to the backend
host header and no cookie rewriting; `preserveHostHeader` and
`rewriteLocalhostCookies` opt into the corresponding behavior. Optional
`hostnames` restricts an application route to exact hostnames (case-insensitive,
without ports); other hostnames continue through the ordinary Vite middleware.
Host allowlists do not rewrite the outgoing Host header, so domain-sensitive
backend routes should also set `preserveHostHeader: true`. Server external
lists additionally reject duplicates and non-package specifiers. The
`DEVELOP_ENV_FILE` environment variable overrides
the default development environment file only when the configuration does not
set `serverEnvironmentFile`.

### Customize Tailwind CSS

TypeFerry installs Tailwind CSS through its Vite plugin. Tailwind v4
customization belongs in the application's client stylesheet, not in
`typeferry.config.ts` or an application-owned Vite configuration.

Use Tailwind's CSS-first directives alongside the required import:

```css
@import "tailwindcss";

@theme {
  --color-brand: oklch(62% 0.19 255);
}

@source "../common";
@plugin "@tailwindcss/typography";
```

Paths in `@source`, `@plugin`, and `@config` resolve from the stylesheet. An
application retaining a legacy JavaScript configuration at its root can load
it explicitly from `client/styles.css`:

```css
@import "tailwindcss";
@config "../tailwind.config.js";
```

Tailwind v4 does not automatically discover JavaScript configuration files,
and some legacy options are no longer supported. Prefer CSS-first
configuration for new applications. The TypeFerry Vite extension remains
available for genuine Vite customization, but it should not be used to load or
translate Tailwind configuration.

The configuration intentionally exposes high-level TypeFerry concepts rather
than raw Vite, Vitest, or esbuild objects for conventional behavior. Complex
applications can use the typed `extensions` callbacks as a deliberate escape
hatch:

```ts
import { defineConfig } from "typeferry/config";

export default defineConfig({
  extensions: {
    vite: (config, { command }) => ({
      ...config,
      define: { __DEVELOPMENT__: JSON.stringify(command === "develop") },
    }),
    test: (config) => ({
      ...config,
      test: { ...config.test, reporters: ["default"] },
    }),
  },
});
```

Callbacks receive the complete framework configuration after defaults are
applied and must return the complete replacement configuration. They may add
plugins or tune application-specific behavior, but the application then owns
the compatibility of every overridden field. `afterBuild` runs after the selected
target succeeds. Check `target` before using server output because the iOS build
only builds the client. Prefer the high-level fields whenever they
represent the requirement. The `test` callback receives all three named Vitest
projects, so it can extend their reporters, timeouts, setup, transforms, and
dependency optimization. TypeFerry disables file parallelism for every project
by default; an application may explicitly override that policy in this callback.

## Migrate an existing application

1. Install a TypeFerry version that provides the application CLI.
2. Make sure the application has `client/index.html` and `server/index.ts`.
3. Replace direct development, Vite build, esbuild, and Vitest scripts with the
   package-owned commands.
4. Rename tests to the unit, integration, or browser discovery conventions.
5. Move shared setup into the optional `test/setup-*.ts` files.
6. Import runner APIs from `typeferry/test`.
7. Remove obsolete `vite.config.*`, `vitest.config.*`, and custom development
   orchestration only after their behavior is represented by TypeFerry.
8. Retain application-owned TypeScript, environment, production-container, and
   infrastructure configuration. ESLint and Prettier may be migrated to
   `typeferry lint`, `typeferry format`, `typeferry/eslint`, and
   `typeferry/prettier` with optional local override files.
9. Run all test projects and a production build before deleting the old path.

Do not silently discard application-specific plugins or build behavior. If the
typed configuration cannot represent a requirement, keep the existing tooling
until TypeFerry supports it or choose not to adopt the package-owned command for
that workflow.

## Upgrade

Choose a [release](https://github.com/techstertech/typeferry/releases) and review its changes.
Use the [install command](#install-and-add-scripts) with the chosen version in both the tag and filename.
Then verify the application from its root.

```sh
npm run typecheck
npm test
npm run build
```

TypeFerry updates its internal
toolchain through the package, while applications continue to own dependencies
they import directly.

## Troubleshooting

- **No application root:** run inside a directory beneath the intended
  `package.json`.
- **Missing client or server entry:** add `client/index.html` and
  `server/index.ts` at the application root.
- **Development environment does not load:** create `.env.server`, configure
  `serverEnvironmentFile`, or set `DEVELOP_ENV_FILE`.
- **A test is not discovered:** use the correct suffix and place it beneath
  `client/`, `common/`, `server/`, or `test/`.
- **Browser test dependency is missing:** install every library imported by the
  test directly; TypeFerry supplies the runner and browser provider, not the
  complete application test stack.
- **Raw Vite, Vitest, or esbuild options are needed:** use the corresponding
  typed `extensions` callback and retain the framework defaults that the
  application still requires.

The [application template](../../template/README.md) is the canonical runnable
example. Installed packages also ship an offline copy of the consumer guide at
`node_modules/typeferry/dist/AGENTS.md`, and `npx typeferry --help` prints the
CLI usage and version-pinned template reference. Set
`TYPEFERRY_NO_TEMPLATE_NOTICE=1` (or `CI=true`) to suppress non-error CLI
reference notices during `typeferry develop` and `typeferry hooks install`. The
[toolchain architecture](../architecture/application-framework-toolchain.md)
explains ownership and implementation boundaries in greater depth.

## Route-specific HTTP body ceilings

`ServerOptions.maxRequestBodySize` remains the global ceiling. Applications
with a large upload route can set smaller ceilings for sensitive application
surfaces using `requestBodySizeLimits`:

```ts
import { Server } from "typeferry/server";

const server = new Server({
  maxRequestBodySize: 1024 * 1024 * 1024,
  requestBodySizeLimits: [
    { pathPrefix: "/api/editor", maxSize: 1024 * 1024 },
    { pathPrefix: "/api/editor/images", maxSize: 512 * 1024 },
  ],
});
```

The first HTTP middleware chooses the minimum of the global ceiling and every
matching rule before the body is read. Segment boundaries prevent `/api/editor`
from matching `/api/editorial`; percent-encoded equivalent paths cannot bypass
the ceiling. Chunked bodies are bounded while read, rather than first buffering
under the larger global limit. Route limits cannot raise the global ceiling.
Prefixes must be non-root paths without query, fragment, percent encoding,
whitespace, backslashes or trailing slashes; sizes must be positive safe integers.

These ceilings do not authorize requests or validate file formats. Application
middleware must authenticate and authorize before parsing or processing content.

### Opt-in streaming uploads

Set `bodyMode: "streaming"` on a route ceiling to authenticate and consume chunks
before the client finishes sending an upload:

```ts
requestBodySizeLimits: [
  { pathPrefix: "/api/media", maxSize: 512 * 1024 * 1024, bodyMode: "streaming" },
]
```

Omitted mode remains `"buffered"`. Every matching rule must explicitly select
streaming; any buffered match retains pre-handler chunked overflow rejection.
Malformed path encoding also retains buffered handling at the minimum cap.
Streaming preserves the global/route minimum, rejects excessive Content-Length
before routing, and rejects actual overflow with HTTP 413 while consuming bytes.
Authentication can reject an unfinished request without buffering it first.

Streaming handlers must consume and validate EOF before committing upload effects
or reporting success. The transport applies byte limits and backpressure; routes
own file validation, storage admission, disk budgets and idle/total deadlines.
Request cancellation propagates through the raw request signal and body, including
when an optional request observer is installed. See the [streaming contract](../../specs/2026-10-09-opt-in-streaming-http-bodies.md).

## HTTP security headers

`NodeHonoTransport` emits baseline defensive headers by default in every
environment (`X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`,
`Referrer-Policy: strict-origin-when-cross-origin`, and a restrictive
`Permissions-Policy`), and strips `X-Powered-By`.

When `NODE_ENV === "production"`, `Server` also enables:

- `Strict-Transport-Security: max-age=31536000` (without `includeSubDomains` or
  `preload` by default).
- A SPA-ready `Content-Security-Policy` allowing `'self'` scripts, connections,
  and fonts, `'self' 'unsafe-inline'` styles, `'self' data:` images,
  `object-src 'none'`, and `frame-ancestors 'none'`.

`Cross-Origin-Resource-Policy` and `Cross-Origin-Embedder-Policy` stay disabled
by default so public SVG badges or Open Graph cards continue working
cross-origin. Route handlers that set a header explicitly keep their value.

Extend CSP for external origins through `ServerOptions.securityHeaders`:

```ts
import { Server } from "typeferry/server";

const server = new Server({
  securityHeaders: {
    contentSecurityPolicy: {
      extend: {
        styleSrc: ["https://fonts.googleapis.com"],
        fontSrc: ["https://fonts.gstatic.com"],
      },
    },
  },
});
```

When `contentSecurityPolicy.enabled` is omitted, `extend` and `directives` stay
inactive outside production so Vite HMR works during development while
activating automatically when `NODE_ENV === "production"`. See the
[HTTP security headers specification](../../specs/2026-12-06-http-security-headers.md).
