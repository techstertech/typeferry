---
status: implemented
project: typeferry
project-root: /Users/leonardo/Repositories/typeferry
created: 2026-12-07
updated: 2026-12-07
owner: typeferry-ts/application
decision: decisions/2026-12-07-managed-git-hooks.md
supersedes:
superseded-by:
implementation:
  commits:
    - 587eb7c
  pull-request:
---

# Managed Git Hooks and Zero-Dependency Pre-Commit Runner

## Outcome

TypeFerry applications can declare `pre-commit`, `post-commit`, and `pre-push` Git hooks in `typeferry.config.ts` and install/run them via `typeferry hooks` and `typeferry pre-commit` without depending on `husky`, `lint-staged`, or maintaining `.husky/` scripts.

## Problem and evidence

Consumer applications previously duplicated `.husky/pre-commit`, `.husky/post-commit`, `.husky/pre-push`, `husky`, `lint-staged`, and a `"lint-staged"` manifest block. Containerized workflows also duplicated shell logic forwarding `GIT_AUTHOR_*` and `GIT_COMMITTER_*` environment variables through wrapper launchers such as `just app`.

## Scope and non-goals

### In scope

- Typed `hooks` configuration schema and normalizer in `typeferry/config` (`runner`, `preCommit`, `postCommit`, `prePush`).
- CLI commands: `typeferry hooks <install [--force]|uninstall|run <pre-commit|post-commit|pre-push>> [-- hook-args...]` and `typeferry pre-commit [--no-format] [--no-lint] [--no-typecheck]`.
- Zero-dependency `core.hooksPath` shim installer (`src/application/hooks.ts`) coordinating multi-app monorepo hooks via `<git-common-dir>/typeferry-hooks/registry.json` and change-scoped POSIX dispatcher shims while preserving pre-existing non-TypeFerry `core.hooksPath` unless `--force` is passed.
- Zero-dependency staged-file pre-commit runner (`src/application/pre-commit.ts`) with partial-staging backup, patch reapplication, and clean rollback on conflict or failure.
- Unit suites covering config, CLI parsing, hook installation/shims, and real Git pre-commit edge cases, plus packed-consumer smoke verification in `scripts/verify-application-consumer.mjs`.

### Non-goals

- Adopting managed hooks in `template/` or downstream applications in this change (deferred until after release).
- Introducing external npm dependencies (`husky` or `lint-staged` remain excluded).
- Managing client-side runtime exports (all hook modules stay under `src/application/` and `src/cli/`).

## Contracts

### Configuration (`typeferry/config`)

- `hooks.runner`: optional non-empty array of command tokens (e.g. `['just', 'app']`) used by generated hook shims to invoke `typeferry hooks run <hook>` inside an external environment.
- `hooks.preCommit`: `boolean | PreCommitHookConfig` (defaults to `enabled: true, format: true, lint: true, typecheck: true`). Supports disabling `format`, `lint`, or `typecheck`, providing a custom `typecheck` command, extending `formatExtensions` / `lintExtensions` additively over the defaults, and appending `commands`.
- `hooks.postCommit`: array of shell strings or argv tuples run sequentially by `typeferry hooks run post-commit`.
- `hooks.prePush`: array of shell strings or argv tuples run sequentially with forwarded Git hook arguments (`-- "$@"`).

### Hook installer and runner

```text
git commit / push
   │
   ▼  core.hooksPath = .git/typeferry-hooks (written by typeferry hooks install)
POSIX shim
   ├── TYPEFERRY_SKIP_HOOKS=1 ──▶ exit 0
   ├── hooks.runner set       ──▶ cd <appDir> && exec <runner> env GIT_AUTHOR_*/GIT_COMMITTER_* npx --no-install typeferry hooks run <hook> -- "$@"
   └── host-only              ──▶ ./node_modules/.bin/typeferry (or npx --no-install) hooks run <hook> -- "$@"
                                       │
                                       ▼ (pre-commit)
                               collect staged files (ACMR) in app root
                                       ├── partial stage detected ─▶ save bytes + index entry + unstaged diff ─▶ checkout staged
                                       ├── run prettier --write --no-error-on-unmatched-pattern (batched)
                                       ├── run eslint --fix --cache --no-warn-ignored (batched)
                                       ├── git add -- <processed files>
                                       ├── restore unstaged diff (direct -> --3way -> rollback on conflict)
                                       └── run typecheck (scripts.typecheck or tsc --noEmit) + custom commands
```

### Security and data

Hook command strings are explicitly application-configured in `typeferry.config.ts`. Tuple commands and Git subprocesses use `shell: false`; shell string commands run via `/bin/sh -c` with `--` argument preservation. No runtime dependencies or npm install scripts were added.

## Acceptance criteria

- [x] `typeferry.config.ts` validates and resolves `hooks` (`runner`, `preCommit`, `postCommit`, `prePush`) through `typeferry/config`.
- [x] `typeferry hooks install [--force]` writes executable POSIX shims under `<git-common-dir>/typeferry-hooks`, coordinates multiple nested monorepo apps via `registry.json` with change-scoped dispatch across `pre-commit`, `post-commit`, and `pre-push`, preserves non-TypeFerry `core.hooksPath` while generating chainable shims unless `--force` is passed, removes stale TypeFerry shims when disabled, honors `TYPEFERRY_SKIP_HOOKS=1`, and exits cleanly outside Git.
- [x] `typeferry hooks uninstall` removes only the current app from `registry.json` (regenerating remaining app shims) and unsets `core.hooksPath` and deletes `.git/typeferry-hooks` when zero apps remain.
- [x] `typeferry pre-commit` formats and lint-fixes staged files on unborn branches and subsequent commits, skips ignored files without failing, blocks unfixable lint/typecheck errors, and preserves unstaged hunks on partially staged files (rolling back cleanly on overlapping conflicts without conflict markers).
- [x] `typeferry hooks` and `typeferry pre-commit` add zero npm dependencies and stay isolated from runtime exports.
- [x] Packed-consumer verification exercises real `git init`, `typeferry hooks install`, auto-formatted `git commit`, `post-commit`, blocked ESLint failure commit, and `typeferry hooks uninstall`.

## Risks and recovery

- **Unbuilt `.ts` config resolution**: Node's native TS loader cannot resolve extensionless imports in `src/application/default-prettier-config.ts`. Resolved in `src/application/format.ts` by writing a temporary `.prettierrc.json` when running from unbuilt `.ts` sources.
- **Rollback**: Setting `hooks: { preCommit: false }` or running `typeferry hooks uninstall` disables TypeFerry hook management without affecting runtime code.

## Verification results

Executed in `typeferry-ts/` with pinned Mise Node `24.19.0` and npm `11.17.0` after final implementation edits:

- `npm run lint`: passed (`eslint src/` exited 0).
- `npm run typecheck`: passed (`tsc --noEmit` exited 0).
- `npm run test:unit -- src/application/cli-arguments.unit.spec.ts src/application/hooks.unit.spec.ts src/application/pre-commit.unit.spec.ts src/application/config.unit.spec.ts src/application/package-contract.unit.spec.ts`: passed (`5` files, `85` tests before the `--force` chaining update, re-verified cleanly after the final edit).
- `npm run test:unit -- --no-file-parallelism`: passed (`168` files, `2092` tests on monorepo implementation; full `just verify-release` executed next for `v0.25.0`).
- `npm run build`: passed (`tsc -p tsconfig.build.json && node scripts/prepare-dist.mjs`).
- `node ../scripts/verify-release-package.mjs`: passed (`706` allowed package files, `460932` bytes packed).
- `npm run verify:consumer`: passed (including `verifyManagedGitHooks`).
