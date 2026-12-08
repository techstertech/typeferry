---
status: accepted
project: typeferry
project-root: /Users/leonardo/Repositories/typeferry
created: 2026-12-07
updated: 2026-12-07
supersedes:
superseded-by:
related-specs:
  - specs/2026-12-07-managed-git-hooks.md
implementation:
  commits:
    - 587eb7c
  pull-request:
---

# Zero-Dependency Managed Git Hooks

## Context

[Managed ESLint and Prettier](2026-12-06-managed-eslint-and-prettier.md) eliminated duplicate ESLint and Prettier configurations, plugins, and packages from consumer apps. However, applications still maintained `.husky/` scripts, `husky`, `lint-staged`, `"lint-staged"` manifest config, and custom container Git-identity forwarding wrappers.

## Decision

1. Manage `pre-commit`, `post-commit`, and `pre-push` declaratively through an optional `hooks` section in `typeferry.config.ts` (`runner`, `preCommit`, `postCommit`, `prePush`).
2. Add `typeferry hooks <install|uninstall|run <hook>>` and `typeferry pre-commit [--no-format] [--no-lint] [--no-typecheck]` CLI commands isolated under `src/application/` and `src/cli/`.
3. Install POSIX shims into `<git-common-dir>/typeferry-hooks` via `git config --local core.hooksPath` without adding `husky` or `.husky/` directories.
4. Implement staged-file filtering, batched `typeferry format` / `typeferry lint --fix --cache`, index re-staging, and partial-staging backup/patch/rollback directly using Node built-ins and `git` without adding `lint-staged`.
5. Support `hooks.runner` (such as `['just', 'app']`) natively inside generated hook shims, automatically forwarding `GIT_AUTHOR_*` and `GIT_COMMITTER_*` environment variables when a runner is configured.
6. Coordinate multiple nested monorepo applications via `<git-common-dir>/typeferry-hooks/registry.json`, dispatching each app in a subshell scoped to changes touching its directory, and preserve pre-existing non-TypeFerry `core.hooksPath` settings unless `--force` is passed.

## Rejected alternatives

- **Bundling `husky` and `lint-staged`**: Adds 7 external packages, still requires consumer `.husky/` files and `"lint-staged"` config boilerplate, and does not natively handle containerized `runner` wrappers or `typecheck` sequencing.
- **Owning only `typeferry pre-commit` without `post-commit` / `pre-push` or hook installation**: Forces consumers to retain `.husky/` and manual hook scripts.

## Rationale

Native `git config core.hooksPath` plus direct `git diff --cached` / `git apply` / `git update-index` orchestration eliminates 100% of hook boilerplate and external packages while giving consumer apps a single typed configuration surface in `typeferry.config.ts`.

## Consequences

- Consumers run `"prepare": "typeferry hooks install"` in `package.json` and can delete `.husky/`, `husky`, `lint-staged`, and `"lint-staged"`.
- `typeferry-ts/package.json` runtime and tooling dependency graphs add zero new packages.
- `template/` and consumer migrations remain separate follow-up work once this version is released.
