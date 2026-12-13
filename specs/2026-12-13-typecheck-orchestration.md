---
status: implemented
project: typeferry
project-root: /Users/leonardo/Repositories/typeferry
created: 2026-12-13
updated: 2026-12-13
owner: typeferry-ts/application
decision:
supersedes:
superseded-by:
implementation:
  commits:
    - 50e4ecf
    - eca25b8
    - 6dd8d50
    - b6b3117
    - f8536f3
  pull-request:
---

# Multi-Project Typecheck Orchestration (`typeferry typecheck`)

## Outcome

`typeferry typecheck` orchestrates multi-project TypeScript verification concurrently with named project groups, managed incremental `.tsbuildinfo` caching, `tsc -b` project-reference builds, file- and Git-change-scoped project selection, per-project heap and engine (`tsc` or consumer-installed `tsgo`) overrides, and deterministic per-project timing summaries.

## Problem and evidence

In `typeferry-ts/src/application/typecheck.ts`, `runTypecheck` previously executed `tsconfig.json`, `tsconfig.develop.json`, and `config.typecheck.projects` sequentially with inherited stdio and stopped on the first failing project. `config.ts` offered only a flat `typecheck.projects` string array and a global `maxOldSpaceSizeMb`. Large multi-project applications lacked:

1. Concurrent project execution with non-interleaved output and full failure reporting in a single pass.
2. Named project groups (tiers) so local checks stay fast while CI runs broader suites.
3. Managed `.tsbuildinfo` incremental caching (integrated with `typeferry clean --cache`) and `tsc -b` project-reference support.
4. File-scoped and Git-changed checking (`--files`, `--changed`, `--staged`) and staged pre-commit routing.
5. Per-project V8 heap limits and optional consumer-installed `tsgo` (`@typescript/native-preview`) execution.
6. Per-project pass/fail timing summaries.

## Scope and non-goals

### In scope

- Typed configuration extensions in `typeferry-ts/src/application/config.ts` (`typecheck` and `hooks.preCommit.typecheck`).
- CLI flag parsing and usage updates in `typeferry-ts/src/application/cli-arguments.ts` and dispatch in `typeferry-ts/src/cli/run.ts`.
- Cache directory cleanup in `typeferry-ts/src/application/clean.ts` (`typeferry clean --cache`).
- Project/group resolution, TypeScript-config file ownership mapping, and Git change discovery in `typeferry-ts/src/application/typecheck-projects.ts`.
- Parallel execution pool, managed `.tsbuildinfo` caching, `tsc -b` build sequencing, `tsgo` resolution, buffered diagnostics, and timing summary in `typeferry-ts/src/application/typecheck-runner.ts` and `typeferry-ts/src/application/typecheck.ts`.
- Opt-in staged/group pre-commit integration in `typeferry-ts/src/application/pre-commit.ts`.
- Unit suites, packed consumer verification in `scripts/verify-application-consumer.mjs`, and documentation updates in `docs/typescript/application-framework.md`.

### Non-goals

- Adding `typescript` or `@typescript/native-preview` as TypeFerry production dependencies.
- Generating synthetic overlay `tsconfig` files or bypassing TypeScript project boundaries.
- Changing wire protocol, runtime exports, or cross-language (`typeferry-py`, `typeferry-go`) behavior.

## Contracts

### Configuration (`typeferry/config`)

- `typecheck.projects`: array of relative `tsconfig` paths (`string`) or structured `TypecheckProjectConfig` entries (`{ path, name?, groups?, maxOldSpaceSizeMb?, mode?, engine?, incremental? }`). Normalized paths and explicit `name` values must be unique.
- `typecheck.groups`: record mapping group identifiers to arrays of project names, project paths, or standalone `.json` config paths.
- `typecheck.defaultGroup`: optional group identifier applied when CLI `--group` is omitted; must exist in `typecheck.groups` or a project's `groups`.
- `typecheck.concurrency`: optional positive integer capping parallel `noEmit` workers (defaults to `min(4, os.availableParallelism())`).
- `typecheck.incremental`: boolean defaulting to `true` for managed `--noEmit` caching.
- `typecheck.cacheDir`: relative path contained within `config.root`, defaulting to `node_modules/.cache/typeferry/typecheck`.
- `typecheck.engine`: `'tsc' | 'tsgo'`, defaulting to `'tsc'`.
- `typecheck.maxOldSpaceSizeMb`: optional positive integer fallback heap limit for `tsc` invocations.
- `hooks.preCommit.typecheck`: accepts `boolean`, `HookCommand`, or `{ mode?: 'full' | 'staged', group?: string }`.

### CLI surface (`typeferry typecheck`)

```text
typeferry typecheck
  [--group <name>]...
  [--concurrency <N>]
  [--files <path...>]...
  [--changed [--base <ref>]]
  [--staged]
  [--engine <tsc|tsgo>]
  [--no-cache | --incremental]
  [--fail-fast]
  [-- tsc-args...]
```

- Raw TypeScript project or info flags (`-p`, `--project`, `-b`, `--build`, `-v`, `--version`, `-h`, `--help`, `--showConfig`, `--init`) passed after `--` bypass multi-project orchestration and run directly without timing summaries.
- Conflicting flag combinations (`--base` without `--changed`, `--staged` with `--changed` or `--files`, `--no-cache` with `--incremental`) fail fast with explicit usage errors.

### Managed cache and build mode

- For `mode: 'noEmit'` (default) with `incremental: true`, `typecheck` passes `--incremental --tsBuildInfoFile <cacheDir>/<slug>-<hash>.tsbuildinfo` unless the caller already supplied `--incremental`, `-i`, or `--tsBuildInfoFile` after `--`.
- For `mode: 'build'`, `typecheck` runs `tsc -b <project>` sequentially before parallel `noEmit` projects, omits `--noEmit` and `--tsBuildInfoFile`, and appends `--force` when `--no-cache` is explicitly passed.
- `typeferry clean --cache` deletes both `node_modules/.vite` and the resolved contained `typecheck.cacheDir`.

### File ownership and Git change discovery

- When `--files`, `--changed`, or `--staged` is set, TypeScript's config parser (`ts.readConfigFile` / `ts.parseJsonConfigFileContent`) loaded dynamically via `createRequire` determines which candidate projects own the touched files, `tsconfig` files, `extends` chains, or downstream `references`.
- Deleted TypeScript/JavaScript source files or root `package.json` edits conservatively select all candidate projects; non-TypeScript files matching no project exit `0` with a skip notice.

### Engine resolution (`tsc` and `tsgo`)

- `tsc` resolves `typescript/bin/tsc` via `resolvePackageBinaryFromRoot(config.root, ...)` and receives `NODE_OPTIONS` with `--max-old-space-size=<mb>` per project unless already set in the environment.
- `tsgo` resolves `@typescript/native-preview` (or `node_modules/.bin/tsgo`) from `config.root`, never injects Node V8 heap flags into `NODE_OPTIONS`, and fails with an actionable installation message if missing.

## Design

```text
typeferry typecheck [flags] [-- tsc-args...]
       │
       ▼
+---------------------------+     +------------------------------+
| Project Resolver & Groups | ──▶ | File / Git Change Filter     |
| (default + config + tier) |     | (--files, --changed, staged) |
+---------------------------+     +------------------------------+
                                                 │
                                                 ▼
                                  +------------------------------+
                                  | Execution Scheduler          |
                                  | 1. mode: 'build' (serial)    |
                                  | 2. mode: 'noEmit' (pool N)   |
                                  +------------------------------+
                                       │                    │
                                       ▼                    ▼
                             +------------------+   +------------------+
                             | tsc (Node heap + |   | tsgo (consumer   |
                             | .tsbuildinfo dir)|   | native binary)   |
                             +------------------+   +------------------+
                                       \                    /
                                        ▼                  ▼
                                  +------------------------------+
                                  | Ordered Buffered Output +    |
                                  | Per-Project Timing Summary   |
                                  +------------------------------+
```

## Security and data

Authentication, authorization, wire protocols, untrusted network boundaries, and TypeFerry runtime dependencies do not change. `cacheDir` and configured `tsconfig` paths are strictly validated as relative paths contained inside `config.root`. All child `tsc`, `tsgo`, and `git` processes spawn with `shell: false` (except Windows `.cmd` shims) and capture streams until `'close'`.

## Acceptance criteria

- [x] `typeferry typecheck` executes multiple `noEmit` projects concurrently up to the configured concurrency cap, buffers per-project diagnostics without interleaving, reports every failing project in one pass (unless `--fail-fast`), and prints a per-project timing summary.
- [x] Named groups (`typecheck.groups`, per-project `groups`, `defaultGroup`, `--group`) restrict execution to the selected project subset and fail on unknown groups.
- [x] Managed `.tsbuildinfo` caches are stored inside `node_modules/.cache/typeferry/typecheck/` (or custom `cacheDir`) by default, bypassed with `--no-cache` or `incremental: false`, and removed by `typeferry clean --cache`.
- [x] Projects configured with `mode: 'build'` execute `tsc -b <project>` sequentially ahead of `noEmit` projects without invalid `--noEmit` or `--tsBuildInfoFile` flags.
- [x] `--files`, `--changed [--base]`, `--staged`, and `hooks.preCommit.typecheck: { mode: 'staged', group? }` resolve touched files to owning `tsconfig` projects (including reference dependents) and skip non-matching non-TS files cleanly.
- [x] Per-project `maxOldSpaceSizeMb` overrides apply cleanly to `tsc` processes, and `--engine tsgo` / project `engine: 'tsgo'` resolves consumer-installed `@typescript/native-preview` without injecting `NODE_OPTIONS` heap flags or failing silently when missing.
- [x] Existing `resolveTypecheckProjects`, `buildTypecheckEnvironment`, `buildTypecheckInvocations`, raw `tsc` passthrough flags (`-p`, `-b`, `--version`), and `typeferry/config` backward compatibility remain intact.

## Risks and recovery

- **Memory exhaustion on large suites**: Default concurrency is capped at `min(4, availableParallelism)` and users can override `--concurrency` or `typecheck.concurrency`.
- **Stale incremental cache**: `typeferry clean --cache` and `--no-cache` (including `--force` for `tsc -b`) clear or bypass cached `.tsbuildinfo` graphs cleanly.
- **Symlinked temporary paths on macOS**: Path matching canonicalizes existing files with `realpathSync` to prevent `/var` vs `/private/var` mismatches.

## Execution checklist

- [x] Config schema (`config.ts`), CLI parser (`cli-arguments.ts`), CLI wiring (`cli/run.ts`), and `clean.ts` + unit tests.
- [x] Project/group resolver, TypeScript file-ownership mapper, and Git change collector (`typecheck-projects.ts`) + unit tests.
- [x] Parallel runner, managed cache, `tsc -b`, `tsgo`, and timing summary (`typecheck-runner.ts`, `typecheck.ts`) + unit tests.
- [x] Staged/group-scoped `pre-commit.ts` integration + unit tests.
- [x] Documentation (`docs/typescript/application-framework.md`), packed consumer gate (`scripts/verify-application-consumer.mjs`), and full release verification.

## Verification results

Executed in `typeferry-ts/` under Mise-pinned Node `24.19.0` and npm `11.17.0`:

- `npm run lint` (`eslint src/`): passed (`0` errors).
- `npm run typecheck` (`tsc --noEmit`): passed (`0` errors).
- `npm run test:unit`: `207` test files, `2,368` tests passed.
- `npm run build` (`rm -rf dist && tsc -p tsconfig.build.json && node scripts/prepare-dist.mjs`): passed.
- `npm run verify:consumer` (`node ../scripts/verify-application-consumer.mjs`): passed (`Verified packed TypeFerry application consumer.`, including multi-project parallel execution, `--group`, `--files`, managed `.tsbuildinfo` creation, and `typeferry clean --cache`).
- `node ../scripts/verify-release-package.mjs`: passed (`Verified typeferry@0.35.0: 838 allowed package files (620619 bytes packed).`).
- Skipped: `npm run test:integration` and `npm run test:browser` (require external MongoDB/Redis/Playwright browser runner and do not exercise the `src/application/typecheck*.ts` unit surface); live `tsgo` binary execution was tested via unit binary-resolution fixtures without installing `@typescript/native-preview`.
