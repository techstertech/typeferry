---
status: implemented
project: typeferry
project-root: /Users/leonardo/Repositories/typeferry
created: 2026-12-10
updated: 2026-12-10
owner: typeferry-ts/application
decision:
supersedes:
superseded-by:
implementation:
  commits:
    - 2e51a61
    - ed748e4
  pull-request:
---

# iOS Release Preparation, Host Signing, Explicit Upload, and Cleanup CLI

## Outcome

TypeFerry applications can verify native Swift bridge parity, prepare container-safe iOS release plans, run deterministic signed Xcode archives and IPA (iOS App Store Package) verification on macOS with zero host `node_modules`, perform strictly explicit uploads, and prune old release outputs without app-specific boilerplate.

## Problem and evidence

TypeFerry's existing `native` CLI handles `add`, `sync`, `open`, and iOS Simulator diagnostics/execution (`specs/2026-09-07-ios-simulator-cli.md`), which deliberately exclude distribution archives and TestFlight uploads. Downstream apps therefore duplicate multi-step release scripts covering native bridge parity checks, asset hashing, monotonic build numbering, `xcodebuild archive`/`-exportArchive`, `codesign`/entitlement verification, `DerivedData` cleanup, and release directory pruning.

Additionally, containerized workflows build web assets and run `cap copy ios` inside Linux containers, while Apple signing tools (`xcodebuild`, `codesign`, `/usr/libexec/PlistBuddy`) run only on macOS without host `node_modules`.

## Scope and non-goals

### In scope

- Typed optional configuration under `client.targets.ios.release` in `typeferry/config`.
- Native CLI subcommands:
  - `typeferry native verify-bridge ios`
  - `typeferry native prepare-release ios [--build <number>] [--output-dir <path>] [--skip-build]`
  - `typeferry native release ios [--build <number>] [--output-dir <path>] [--skip-build] [-- <xcodebuild-args...>]`
  - `typeferry native upload ios [<release-dir>] [--output-dir <path>] [--force] [-- <xcodebuild-args...>]`
  - `typeferry native clean-releases ios [--keep <n>] [--output-dir <path>] [--dry-run]`
- Two-stage container-to-macOS handoff via `<outputDir>/.typeferry-release/release-plan.json` (repo-relative paths) and a standalone, zero-dependency Node ESM runner `<outputDir>/.typeferry-release/ios-release-host.mjs` compiled from TypeScript inside `typeferry-ts`.
- Strict archive/IPA verification (`Info.plist`, deep strict `codesign`, team identifier, embedded asset parity, SHA-256 manifests, and configured IPA entitlements), `receipt.json` persistence, and safe artifact pruning retaining receipts and logs.

### Non-goals

- App Store Review submission, notarization, App Store Connect REST status polling, or `.p8` key storage.
- Adding npm dependencies to `typeferry-ts`.
- Hardcoding any consumer application identifier, team identifier, domain, or repository layout beyond conventional Capacitor defaults.
- Automatic uploads from `prepare-release` or `release` commands.

## Contracts

### Configuration (`typeferry/config`)

Optional `client.targets.ios.release`:

- `outputDir?: string` (defaults to `ios/App/output`)
- `sourcePackagesDir?: string` (optional Xcode `-clonedSourcePackagesDirPath`)
- `exportOptionsPlist?: string` (`.plist` path relative to application root for archive export verification)
- `uploadOptionsPlist?: string` (`.plist` path relative to application root for explicit upload)
- `teamId?: string` (`^[A-Z0-9]{10}$`)
- `nonExemptEncryption?: boolean` (checked against `ITSAppUsesNonExemptEncryption` in built `Info.plist`)
- `entitlements?: { getTaskAllow?: boolean; betaReportsActive?: boolean; associatedDomains?: readonly string[] }`

### Two-stage handoff and host runner

```text
Container or host workspace                  macOS host (zero host node_modules)
───────────────────────────                  ───────────────────────────────────
typeferry native prepare-release ios         node <outputDir>/.typeferry-release/ios-release-host.mjs
  ├── verify TypeFerryNative.swift parity      ├── archive [--build N] [-- xcodebuild-args]
  ├── build ios target + cap copy ios          ├── export + codesign + entitlement checks
  ├── verify dist/ios-web == ios public        ├── write receipt.json, clean tmp DerivedData
  └── emit release-plan.json (relative)      ├── upload [release-dir] [--force] [-- args]
       + ios-release-host.mjs (node:* only)    └── clean [--keep N] [--dry-run]
```

- `release-plan.json` (`schemaVersion: 1`) stores repo-relative paths only, never container-specific mount paths such as `/workspace/...`.
- `ios-release-host.mjs` uses only `node:*` built-in modules (`native-release-host.ts` is checked by unit test for zero external or relative imports).
- All child processes run with `shell: false` and explicit timeout/signal handling.

### Upload safety boundary

- `prepare-release` and `release` never upload builds to App Store Connect.
- `upload` refuses when `receipt.json` already records `upload.succeeded === true`, unless `--force` is explicitly provided.
- `upload` compares post-upload app hashes against `pre-upload-app-hashes.txt` and fails if any bundle file drifted.
- Credentials passed via `-- <xcodebuild-args...>` are never logged or persisted in receipts or plans.

### Security and data

No network listener, runtime protocol message, database schema, or authentication policy changes. Only explicitly configured paths, command arguments, and local Xcode/Apple CLI tools are used.

## Acceptance criteria

- [x] `typeferry/config` validates `client.targets.ios.release` strictly and rejects invalid `.plist` paths, malformed `teamId` values, empty `associatedDomains`, null bytes, and unknown keys.
- [x] CLI parser supports `verify-bridge`, `prepare-release`, `release`, `upload`, and `clean-releases` with `--` forwarding for `release` and `upload`, rejecting malformed build numbers, keep counts, duplicate flags, and unsupported combinations.
- [x] `verifyNativeBridge` confirms `ios/App/App/TypeFerryNative.swift` matches `IOS_NATIVE_TEMPLATES` exactly and fails actionably when missing or drifted.
- [x] `prepareIosRelease` builds/copies assets (unless `--skip-build`), verifies web asset parity, selects monotonic `YYYYMMDDNN` build numbers, writes repo-relative `release-plan.json`, and emits an executable standalone zero-dependency `ios-release-host.mjs`.
- [x] `runHostArchive` archives via `xcodebuild`, dynamically locates `Products/Applications/*.app`, validates `Info.plist`, deep strict `codesign`, Team ID, embedded `public/` asset parity, exports `.ipa` (when configured), verifies `.ipa` signature and entitlements, removes temporary `DerivedData`, and writes `receipt.json`.
- [x] `runHostUpload` rejects already-uploaded receipts without `--force`, forwards Xcode authentication flags safely, checks post-upload hash parity, and updates `receipt.json` (verified with mocked runner; live App Store Connect upload skipped).
- [x] `runHostClean` prunes only heavy archive/export/upload directories older than `--keep N` while preserving `receipt.json`, logs, and hash manifests, and supports `--dry-run`.
- [x] Complete `typeferry-ts` verification (`lint`, `typecheck`, split test suites, `build`, `verify:consumer`, `verify-release-package`) and a real macOS dry-run archive/export against a consumer project pass without regression or TestFlight upload.

## Verification results

Executed in `~/Repositories/typeferry` via `just verify-release` (Mise Node `24.19.0`, npm `11.17.0`):

- `npm run lint`: passed (`eslint src/` exited 0).
- `npm run typecheck`: passed (`tsc --noEmit` exited 0).
- `npm run test:unit`: passed (`181` files, `2,219` tests, including `ios-release-config`, `cli-arguments`, `native-release-host`, `native-release`, `package-contract`).
- `npm run test:integration`: passed (`19` files, `128` tests).
- `npm run test:browser`: passed (`5` files, `25` tests on Chromium).
- `npm run build` & `npm run verify:consumer`: passed (including `verifyNativeIosReleaseCli`: `verify-bridge` error/pass and `clean-releases --dry-run`).
- `node ../scripts/verify-release-package.mjs`: passed (`743` allowed package files, `523,098` bytes packed).
- macOS consumer dry-run validation: `verifyNativeBridge`, `prepareIosRelease`, `ios-release-host.mjs archive` (`xcodebuild archive`, `-exportArchive`, strict `codesign`, entitlement checks, `DerivedData` cleanup, `receipt.json`), and `ios-release-host.mjs clean --dry-run` passed; live TestFlight upload was skipped by design.

## Risks and recovery

- **Unbuilt TypeScript execution in tests**: When `prepareIosRelease` runs directly from `src/` `.ts` files during Vitest tests, sibling `dist/application/native-release-host.js` does not exist; `prepareIosRelease` uses `esbuild` single-file TypeScript stripping as fallback while `dist/` reads the compiled artifact directly.
- **Rollback**: Revert the additive `native-release*` modules and `config.ts`/`cli-arguments.ts` extensions; existing `native add|sync|open` and simulator commands are unchanged.
