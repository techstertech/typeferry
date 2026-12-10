---
status: accepted
project: typeferry
project-root: /Users/leonardo/Repositories/typeferry
created: 2026-12-10
updated: 2026-12-10
supersedes:
superseded-by:
related-specs:
  - specs/2026-12-07-runtime-dependency-replacement.md
implementation:
  commits:
  pull-request:
---

# Retain esbuild for Server Bundling, Decorator Lowering, and Config Loading

## Context

`typeferry-ts` uses Vite 8 (backed by Rolldown and Oxc, with `rolldown` installed transitively) for client bundling, while declaring `esbuild` directly in `typeferry-ts/package.json`. Following [Runtime dependency replacement](../specs/2026-12-07-runtime-dependency-replacement.md), which dropped `jiti` and Babel decorator packages by consolidating tooling onto `esbuild`, we evaluated whether Rolldown alone can now replace `esbuild` across the remaining TypeFerry application toolchain.

TypeFerry server and data-layer decorators (`@Namespace`, `@Method`, `@Public`, `@Protected`, `@Schema`, `@Cached`, `@Use`, `@Collection`, `@Watch`) use **TC39 Stage 3 (`2023-11`)** semantics `(target, context)` rather than legacy TypeScript `experimentalDecorators` semantics `(target, propertyKey, descriptor)`. Because current Node.js LTS releases within TypeFerry's support range (`>=24.19.0 <27`) do not execute native decorator syntax directly, TypeFerry must lower Stage 3 decorators before running server code or Vite/Vitest suites.

## Decision

Retain `esbuild` as a direct dependency of `typeferry` for server bundling, watched server rebuilds, TC39 Stage 3 decorator lowering, `typeferry.config.ts` loading, and unbuilt-source host-runner TypeScript stripping. Keep Vite 8 (Rolldown) responsible for client builds.

```text
+-------------------------------------------------------------------------+
|                       typeferry-ts Application Tooling                  |
+-------------------------------------------------------------------------+
| Client builds (`typeferry build`, `typeferry dev`)                      |
|   -> Vite 8 (Rolldown / Oxc)                                            |
|                                                                         |
| Server bundling & dev watch (`server-build.ts`, `build.ts`,             |
|   `develop.ts`)                                                         |
|   -> esbuild (`format: 'cjs'`, `supported: { decorators: false }`)      |
|                                                                         |
| Vite / Vitest decorator transform (`decorator-transform.ts`)            |
|   -> esbuild (`supported: { decorators: false }`,                       |
|               `experimentalDecorators: false`,                          |
|               `useDefineForClassFields: true`)                          |
|                                                                         |
| Config & unbuilt host script (`config.ts`, `native-release.ts`)         |
|   -> esbuild (`build` for `typeferry.config.ts`, `transform` for host)  |
+-------------------------------------------------------------------------+
```

Six source modules under `typeferry-ts/src/application/` currently own this `esbuild` integration:

1. `server-build.ts` (`createServerBuildOptions`): defines shared Node CommonJS bundle options (`format: 'cjs'`, `platform: 'node'`, `supported: { decorators: false }`, prefix-matched `external`, and the `extensions.serverBuild` hook).
2. `build.ts` (`runBuild`): emits the production server bundle (`dist/server/index.cjs`) alongside Vite client builds.
3. `develop.ts` (`startBackendCompiler`): runs incremental watched server rebuilds through `esbuild.context`.
4. `decorator-transform.ts` (`createDecoratorTransformPlugin`): runs a Vite `enforce: 'pre'` transform on `.ts`/`.tsx` files containing `@` decorators so Vitest and Vite-backed runners match `server-build.ts` Stage 3 output.
5. `config.ts` (`loadApplicationConfig`): compiles `typeferry.config.ts` with `@/` path-alias resolution and externalized packages into a disposable temporary `.mjs` file without `jiti`.
6. `native-release.ts` (`loadStandaloneHostRunnerSource`): strips TypeScript from `native-release-host.ts` when tests execute directly against `src/` without built `dist/`.

## Rejected alternatives

- **Replace `esbuild` with Rolldown alone**: Verified with Rolldown `1.2.14` against TypeFerry server bundles targeting Node 24 and Node 26. Default Rolldown output, `transform: { target: 'es2022' }`, and `transform: { target: 'es2022', decorator: { legacy: false } }` leave raw `@Decorator(...) class` syntax in `dist/server/index.cjs`, failing `node --check` with `SyntaxError: Invalid or unexpected token`.
- **Enable Rolldown legacy decorators (`decorator: { legacy: true }`)**: Emits syntactically valid Node JavaScript only by lowering to legacy `experimentalDecorators` calls `(prototype, propertyKey, descriptor)` instead of TC39 Stage 3 `(target, context)`, breaking TypeFerry's `context`-based metadata registration at runtime.
- **Pair Rolldown with Babel (`@rollup/plugin-babel`, `@babel/core`, `@babel/plugin-proposal-decorators`)**: Restores `2023-11` decorator lowering only by re-introducing the 14-package Babel subtree intentionally removed under [Runtime dependency replacement](../specs/2026-12-07-runtime-dependency-replacement.md) and adding slower transform overhead to server rebuilds.

## Rationale

- **Native TC39 Stage 3 decorator lowering without Babel**: `esbuild` is currently the smallest, fastest dependency in TypeFerry's graph that compiles `2023-11` decorators to Node-executable JavaScript natively via `supported: { decorators: false }`.
- **Single-tool coverage across non-client workflows**: The same `esbuild` package replaces `jiti` for `typeferry.config.ts` loading, supplies fast incremental watch contexts for `typeferry develop`, matches `pkg` externals across `pkg` and `pkg/subpath` without custom predicate glue, and emits single-file CommonJS server bundles (`dist/server/index.cjs`) containing dynamic imports without extra `codeSplitting: false` workarounds.
- **Public extension surface stability**: `extensions.serverBuild` in `typeferry.config.ts` ([typed application tooling extensions](2026-09-03-typed-application-tooling-extensions.md)) types its callback around `esbuild` `BuildOptions`. Retiring `esbuild` therefore requires a coordinated public API decision alongside tooling parity.

## Consequences

- `esbuild` stays in `typeferry-ts/package.json` under `dependencies` alongside Vite 8 (`vite`) and `allowScripts.esbuild`.
- Client bundling continues to benefit from Vite 8 / Rolldown, while server bundling, Vite/Vitest Stage 3 decorator transforms, config loading, and `src/` fallback stripping remain unified on `esbuild`.
- `extensions.serverBuild` continues to accept and return `esbuild` `BuildOptions`.

### Re-evaluation criteria

Revisit retiring `esbuild` only when all of the following hold:

1. Rolldown / Oxc ships native TC39 Stage 3 (`2023-11`) decorator lowering without Babel dependencies, or all supported Node.js LTS releases in TypeFerry's `engines.node` range natively execute Stage 3 decorators.
2. Rolldown (or an alternative zero-Babel pipeline) matches `esbuild` across server CJS single-file bundling (including dynamic imports and subpath externals), watched incremental dev rebuilds, and `typeferry.config.ts` loading without re-introducing `jiti`.
3. Any change to the `extensions.serverBuild` option type is planned explicitly as a documented contract update.
