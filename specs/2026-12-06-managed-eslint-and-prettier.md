---
status: implemented
project: typeferry
project-root: /Users/leonardo/Repositories/typeferry
created: 2026-12-06
updated: 2026-12-06
owner: typeferry-ts/application
decision: decisions/2026-12-06-managed-eslint-and-prettier.md
supersedes:
superseded-by:
implementation:
  commits:
    - 3043d85
  pull-request:
---

# Managed ESLint and Prettier Toolchain

## Outcome

TypeFerry applications can run `typeferry lint` and `typeferry format` with zero local lint or formatting configuration and optionally import `typeferry/eslint` and `typeferry/prettier` in thin local config files for overrides and IDE extension discovery.

## Problem and evidence

Each consumer application currently duplicates a large ESLint flat config, Prettier config, ignore rules, and ~10 lint/format dev dependencies (`eslint`, `@eslint/js`, `typescript-eslint`, `eslint-plugin-react`, `eslint-plugin-react-hooks`, `eslint-plugin-security`, `eslint-plugin-simple-import-sort`, `eslint-plugin-import-x`, `eslint-plugin-prettier`, `eslint-config-prettier`, `prettier`, `prettier-plugin-tailwindcss`, `globals`). When rules or plugin versions change, every application must synchronize copies manually.

Meanwhile, `typeferry` already owns `develop`, `build`, `test`, and `native` commands plus `typeferry/config` and `typeferry/test`. Extending that toolchain with `typeferry lint`, `typeferry format`, `typeferry/eslint`, and `typeferry/prettier` brings the same single-dependency upgrade model to linting and formatting while keeping IDE auto-discovery and per-app overrides intact.

## Scope and non-goals

### In scope

- CLI commands: `typeferry lint` and `typeferry format`.
- Subpath exports: `typeferry/eslint` and `typeferry/prettier`.
- Production dependencies in `typeferry-ts/package.json` for ESLint (`^10.16.0`), `@eslint-react/eslint-plugin`, Prettier, and the baseline plugins.
- Generic rule baseline (strict TypeScript, React, React hooks, security, `simple-import-sort`, `complexity: 10`, `jsxSingleQuote: true`, `prettier-plugin-tailwindcss`, and `client`/`common`/`server` import boundaries).
- Local config auto-discovery and override precedence (ESLint config files, Prettier config files, `.prettierignore`, and programmatic preset options).
- Tooling isolation tests ensuring runtime entrypoints never import ESLint or Prettier modules.
- Packed-consumer smoke verification (`scripts/verify-application-consumer.mjs`) covering both zero-config and local-override modes.
- Documentation updates across framework, architecture, agent, and package README guides.

### Non-goals

- Modifying `template/` in this change (`template/package.json` consumes a published GitHub Release tarball and `ci-template` tests it standalone; `template/` migration is follow-up work after `v0.23.0` is released).
- App-specific rules, paths, or globals (such as custom Vite defines or app-specific module boundaries) in the shared preset.
- TypeScript `tsconfig` presets, Mise management, Dockerfiles, or Compose configuration.
- Re-configuring TypeFerry's own internal monorepo lint setup (`typeferry-ts/eslint.config.js`).

## Contracts

### CLI commands

- `typeferry lint [--fix] [--cache] [-- eslint-args...]`
  - Resolves application root (nearest ancestor `package.json`).
  - Uses local `eslint.config.{js,mjs,cjs,ts,mts,cts}` when present (unless `--config` / `-c` is passed after `--`), otherwise passes `--config` pointing to TypeFerry's built-in default ESLint config.
  - Defaults to `--max-warnings 0` unless `--max-warnings` appears in forwarded args.
  - Appends `.` as target only when no positional target arguments appear after `--` (while correctly skipping values of ESLint value-taking flags such as `--format`, `--config`, `-c`, `--cache-location`, `--max-warnings`, etc.).
  - Preserves ESLint's exit code on `process.exitCode`.
- `typeferry format [--check] [-- prettier-args...]`
  - Runs `--write` by default, or `--check` when `--check` is passed (omits injecting either when `--write`, `-w`, `--check`, or `-c` appears after `--`).
  - Uses local Prettier config when present (unless `--config` is passed after `--`), otherwise passes `--config` pointing to TypeFerry's built-in default Prettier config.
  - Uses local `.prettierignore` when present (unless `--ignore-path` is passed after `--`), otherwise generates a temporary ignore file with `DEFAULT_PRETTIER_IGNORES` in `os.tmpdir()` and deletes it in `finally`.
  - Appends `.` as target only when no positional target arguments appear after `--` (skipping values of Prettier value-taking flags).
  - Preserves Prettier's exit code on `process.exitCode`.

### Subpath exports

- `typeferry/prettier` (`src/application/prettier-config.ts`):
  - `DEFAULT_PRETTIER_OPTIONS` (`semi: false`, `trailingComma: 'all'`, `singleQuote: true`, `jsxSingleQuote: true`, `printWidth: 80`, `tabWidth: 2`, `bracketSpacing: true`, `arrowParens: 'avoid'`, plus resolved `prettier-plugin-tailwindcss` path).
  - `DEFAULT_PRETTIER_IGNORES`: `['node_modules', '.DS_Store', 'dist', 'dist-ssr', '*.local', '.eslintcache', 'package-lock.json', 'ios/App/App/public', 'ios/**/build', 'ios/DerivedData']`.
  - `defaultPrettierConfig` and `definePrettierConfig(overrides?)`.
  - `hasLocalPrettierConfig(directory)` and `hasLocalPrettierIgnore(directory)`.
- `typeferry/eslint` (`src/application/eslint-config.ts`):
  - `DEFAULT_ESLINT_IGNORES`, `defineEslintConfig(optionsOrOverrides?)`, `defaultEslintConfig`, and `hasLocalEslintConfig(directory)`.
  - `defineEslintConfig` accepts either `Linter.Config[]` overrides or `{ ignores?, globals?, prettier?, overrides?, root? }`.
  - When `options.prettier` is omitted, `prettier/prettier` defers to any local Prettier config found from `options.root ?? process.cwd()` (`'prettier/prettier': 'error'`) rather than overriding local Prettier settings; otherwise it embeds `defaultPrettierConfig`.
  - Places `eslint-config-prettier` after base rules and before user `overrides` so explicit user overrides take precedence.

### Security and data

No runtime network listeners, authentication flows, authorization checks, persisted data formats, or untrusted input paths are altered. Bundled dependencies are restricted to `typeferry-ts/package.json` `dependencies` and verified via `verify-install-scripts.mjs`, `npm audit --audit-level=low`, and `npm audit signatures`.

## Acceptance criteria

- [x] `typeferry lint` runs ESLint zero-config on a TypeFerry app with strict TS, React, React hooks, security, `simple-import-sort`, `complexity: 10`, `prettier/prettier`, and `client`/`common`/`server` import boundaries, failing on violations and exiting 0 on clean code.
- [x] `typeferry format` and `typeferry format --check` format and check code using `DEFAULT_PRETTIER_OPTIONS` (including `jsxSingleQuote: true` and `prettier-plugin-tailwindcss`), respecting `.prettierignore` or default ignores and forwarding explicit paths after `--`.
- [x] Local `eslint.config.*` and `prettier.config.*` / `.prettierrc.*` configs importing `typeferry/eslint` and `typeferry/prettier` override defaults without needing direct plugin dependencies in the app, and `typeferry lint` / `typeferry format` defer to those local configs automatically.
- [x] Existing runtime exports (`typeferry/client`, `typeferry/server`, `typeferry/ejson`, `typeferry/minimongo`, `typeferry/sqlite`, `typeferry/sqlite/server`) import zero ESLint or Prettier modules.
- [x] Release package verification (`verify-release-package.mjs`) and packed consumer smoke verification (`verify:consumer`) pass.

## Risks and recovery

- **React rule naming**: Switching from legacy `eslint-plugin-react` to `@eslint-react/eslint-plugin` enables ESLint 10 (`^10.16.0`), using `@eslint-react/*` rule names instead of `react/*` while keeping `react-hooks/*` unchanged.
- **Native resolver check**: `eslint-plugin-import-x` depends on `unrs-resolver`, which on `1.13.0` carries no install script (`hasInstallScript` unset), keeping `scripts/verify-install-scripts.mjs` allowlist unchanged.
- **Rollback**: Reverting the commits restores application-owned ESLint/Prettier without touching wire protocol or runtime APIs.

## Execution checklist

- [x] Planning artifacts created (`specs/2026-12-06-managed-eslint-and-prettier.md`, `decisions/2026-12-06-managed-eslint-and-prettier.md`, cross-link in `decisions/2026-09-03-package-owned-application-commands.md`).
- [x] `typeferry-ts` dependencies, exports, lockfile, and `brace-expansion` override updated and audited (`eslint@^10.16.0`, `@eslint/js@^10.0.1`, `@eslint-react/eslint-plugin@^5.30.8`; `scripts/verify-install-scripts.mjs` unchanged).
- [x] Unit tests written for CLI args, package contracts, Prettier config/args, and ESLint preset/args.
- [x] Presets and CLI runners implemented (`prettier-config.ts`, `eslint-config.ts`, `lint.ts`, `format.ts`, `tool-process.ts`, `cli-arguments.ts`, `cli/run.ts`).
- [x] Packed consumer smoke test extended and passing (`scripts/verify-application-consumer.mjs`).
- [x] Documentation updated (`application-framework.md`, `application-framework-toolchain.md`, `application-development.md`, `typeferry-ts/README.md`).
- [x] Full unit and packaging verification suite green and spec updated with results.

## Verification results

Executed in `typeferry-ts/` with pinned Mise Node `v24.19.0` and npm `11.17.0`:

- `node ../scripts/verify-install-scripts.mjs typeferry-ts`: passed (`1 allowlisted install scripts, 0 unexpected`).
- `npm audit --audit-level=low`: passed (`0 vulnerabilities`).
- `npm audit signatures`: passed (`478 packages have verified registry signatures`, `175 packages have verified attestations`).
- `npm run lint`: passed (`eslint src/` exited 0).
- `npm run typecheck`: passed (`tsc --noEmit` exited 0).
- `npm run test:unit -- --no-file-parallelism`: passed (`166` test files, `2052` tests passed).
- `npm run build`: passed (`tsc -p tsconfig.build.json && node scripts/prepare-dist.mjs`).
- `node ../scripts/verify-release-package.mjs`: passed (`700` allowed package files, `441135` bytes packed).
- `npm run verify:consumer`: passed (verified zero-config `format:check` / `lint`, deliberate failure detection, `typeferry format -- <file>`, `eslint.config.ts` + `prettier.config.mjs` overrides, `build`, `test`, and `runtime-smoke` against a packed tarball).

Not run / deferred:

- `npm run test:integration` and `npm run test:browser`: not run (no runtime, transport, database, or browser code changed).
- `template/` migration: deferred until `v0.23.0` is released so `template/package.json` can continue targeting a published GitHub Release tarball.
