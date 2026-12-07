---
status: accepted
project: typeferry
project-root: /Users/leonardo/Repositories/typeferry
created: 2026-12-06
updated: 2026-12-06
supersedes:
superseded-by:
related-specs:
  - specs/2026-12-06-managed-eslint-and-prettier.md
implementation:
  commits:
    - 3043d85
  pull-request:
---

# Package-owned ESLint and Prettier toolchain

## Context

[Package-owned application commands](2026-09-03-package-owned-application-commands.md) moved Vite, Vitest, esbuild, and development proxy orchestration into `typeferry`, while leaving ESLint and Prettier application-owned. In practice, every consumer application still duplicated ~150–250 lines of flat ESLint config, a Prettier config, ignore files, and a dozen lint/formatting dev dependencies. Meanwhile, IDE ESLint and Prettier extensions expect discoverable local config files when projects need custom overrides.

## Decision

1. Bundle ESLint (`10.x`), Prettier, and the TypeFerry baseline plugins (`@eslint/js`, `typescript-eslint`, `@eslint-react/eslint-plugin`, `eslint-plugin-react-hooks`, `eslint-plugin-security`, `eslint-plugin-simple-import-sort`, `eslint-plugin-import-x`, `eslint-plugin-prettier`, `eslint-config-prettier`, `prettier-plugin-tailwindcss`, `globals`) as `typeferry` `dependencies` (isolated under `src/application/` and `src/cli/`).
2. Add `typeferry lint` and `typeferry format` CLI commands that run zero-config by default and automatically defer to local application configs when present.
3. Export `typeferry/eslint` (`defineEslintConfig`, `defaultEslintConfig`) and `typeferry/prettier` (`definePrettierConfig`, `defaultPrettierConfig`) so applications can write thin override files (`eslint.config.ts`, `prettier.config.mjs`) for IDE integration and custom rules without re-declaring plugin dependencies.
4. Use `@eslint-react/eslint-plugin` instead of legacy `eslint-plugin-react`, enabling ESLint 10 (`^10.16.0`) and native flat-config React 19 linting without ESLint 9 peer dependency ceilings.
5. Use `eslint-plugin-import-x` instead of legacy `eslint-plugin-import`, and resolve `prettier-plugin-tailwindcss` via `import.meta.resolve` so nested `node_modules` resolution works from packed installations.
6. Continue leaving TypeScript (`tsconfig.json`), Mise, Dockerfiles, and Compose configuration application-owned.

## Rejected alternatives

- **Exported presets only (no CLI commands)**: Forces applications to install `eslint`, `prettier`, and peer plugins directly or rely on hoisting.
- **CLI commands only (no exported presets or local override discovery)**: Breaks IDE ESLint/Prettier extension auto-discovery and blocks per-app overrides.
- **Shipping a static `.prettierignore` asset under `dist/`**: Violates `verify-release-package.mjs`'s `.js`/`.d.ts`/`.js.map`-only release archive contract; generating a temporary ignore file in `os.tmpdir()` when no local `.prettierignore` exists preserves zero-config formatting without loosening release packaging checks.
- **Legacy `eslint-plugin-react` + ESLint 9**: Avoided because `eslint-plugin-react@7.37.5` caps ESLint at v9 and requires deprecated ESLint 9 rule-context APIs; `@eslint-react/eslint-plugin` provides native flat-config and ESLint 10 compatibility.

## Rationale

Combining CLI zero-config defaults with thin preset exports delivers both single-dependency upgrades and full IDE/override flexibility, matching the established `typeferry/config` and `typeferry/test` pattern without altering any runtime package entrypoint.

## Consequences

- `typeferry` gains ESLint/Prettier packages in `dependencies` (with `verify-install-scripts.mjs` and `npm audit signatures` remaining clean), while runtime modules remain strictly isolated from them.
- Applications using `typeferry lint` and `typeferry format` need zero ESLint/Prettier dev dependencies of their own.
- `template/` retains its current local ESLint/Prettier setup until `v0.23.0` is published, because `ci-template` verifies `template/` against the published GitHub Release tarball.
