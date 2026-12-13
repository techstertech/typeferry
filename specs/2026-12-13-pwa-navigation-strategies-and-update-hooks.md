# PWA navigation strategies, headless update controller, and Vite build plugin

- **Status:** `implemented`
- **Date:** `2026-12-13`
- **Scope:** `typeferry-ts` (`src/pwa`, `src/react`, `src/application`)

## Problem Statement

TypeFerry currently standardizes `network-first` HTML navigation caching and automatic idle activation in `typeferry/pwa` and `typeferry/pwa/sw`, plus full-application builds in `typeferry/application/pwa-build`. Applications with specialized requirements still duplicate custom service workers, update polling loops, React update hooks, and standalone Vite build glue:

1. Local-first or low-latency shells need an opt-in `cache-first` navigation strategy, optional `stale-while-revalidate` asset handling, strict warm-cache failure reporting, configurable `fetch` cache modes, and explicit service-worker script path bypass.
2. Applications with interactive, stateful views (such as live terminal or editor sessions) need to opt out of automatic idle `SKIP_WAITING` reloads and coordinate manual update banners—optionally combining browser service-worker readiness with application-specific server build-hash checks.
3. Applications bundled directly with Vite without `typeferry build` need a structural Vite build plugin in `typeferry/application/pwa-build` without introducing any `'vite'` runtime dependency inside `typeferry`.

All extensions in `typeferry` remain strictly application-agnostic. Visual banner UI components stay owned by each consumer application.

## Contract Changes

### 1. `typeferry/pwa/sw` (`typeferry-ts/src/pwa/sw.ts`)

Extend `ServiceWorkerRuntimeOptions` and `WarmShellCacheOptions` with backward-compatible defaults:

- `navigationStrategy?: 'network-first' | 'cache-first'` (default `'network-first'`):
  - `'network-first'`: preserves existing behavior—fetches navigation requests from network, updates the cached shell response, and falls back to cached shell / `createOfflineShellResponse`.
  - `'cache-first'`: checks the active shell cache for the request or `offlineShellPath` / `'/'` first and returns it immediately when present; refreshes asynchronously in background when `staleWhileRevalidateFallback` is enabled, or falls back to network and `createOfflineShellResponse` on cache miss.
- `staleWhileRevalidateFallback?: boolean` (default `false`):
  - When `true`, cached navigation hits under `cache-first` trigger a background refresh, and unmatched same-origin GET asset requests use stale-while-revalidate against the active shell cache instead of leaving the cache stale.
- `serviceWorkerPath?: string` (default `'/sw.js'`):
  - Exact pathname bypassed cleanly in `handleFetch` so browser service-worker script checks always reach the network.
- Segment-safe `networkBypassPrefixes`:
  - Prefixes ending with `'/'` continue matching via `pathname.startsWith(prefix)`; prefixes without a trailing `'/'` match `pathname === prefix || pathname.startsWith(\`\${prefix}/\`)`.
- `warmFailOnError?: boolean` (default `false`) and `WarmShellCacheOptions.failOnError?: boolean`:
  - When `true`, `warmShellCache` rejects if any warm request throws, returns a non-OK HTTP status, or returns unexpected `text/html` for a non-shell, non-root URL (`url !== '/' && url !== offlineShellPath`).
- `warmFetchCacheMode?: RequestCache` (default `'no-store'`) and `WarmShellCacheOptions.fetchCacheMode?: RequestCache`:
  - Controls the `cache` option passed to `fetch` during shell warming.
- Root `'/'` and `offlineShellPath` are both accepted as valid `text/html` responses in `warmShellCache`.

### 2. `typeferry/pwa` (`typeferry-ts/src/pwa/client.ts`, `update-controller.ts`, `index.ts`)

- Add `autoActivateOnIdle?: boolean` (default `true`) to `ServiceWorkerRegistrationObserverOptions` (inherited by `RegisterServiceWorkerOptions`).
  - When `false`, `onServiceWorkerRegistration` still dispatches `updateReadyEventName` and invokes `onUpdateReady(worker)`, but does not start `startIdleServiceWorkerActivation`.
- Add `createAppUpdateController(options?: AppUpdateControllerOptions): AppUpdateController` exported from `typeferry/pwa`:
  - Coordinates service-worker update-ready window events (`DEFAULT_SERVICE_WORKER_UPDATE_READY_EVENT` by default), optional custom trigger window events (`extraTriggerEventNames`), visibility/online focus checks throttled by `checkIntervalMs` (default `60_000`), optional async `updateRegistration`, and optional async server check (`checkForUpdate`) returning `{ available: boolean; versionKey?: string } | boolean`.
  - Exposes `getSnapshot()`, `subscribe(listener)`, `start()`, `checkNow(force?: boolean)`, `dismiss()`, `applyUpdate()`, and `dispose()`.
  - Remains strictly browser-safe (`src/pwa/` contract: zero `node:*`, `vite`, `esbuild`, `mongodb`, `zod`, or `NodeJS` references).

### 3. `typeferry/react` (`typeferry-ts/src/react/hooks/use-app-update.ts`, `index.ts`)

- Add thin headless hook `useAppUpdate(options?: UseAppUpdateOptions): UseAppUpdateResult` exported from `typeferry/react`:
  - Wraps `createAppUpdateController` with `useSyncExternalStore` and lifecycle management (`start()` / `dispose()` on mount/unmount).
  - Returns current snapshot fields (`updateAvailable`, `applying`, `dismissed`, `dismissedVersionKey`, `availableVersionKey`, `reason`) plus bound `checkNow`, `dismiss`, and `applyUpdate` callbacks.
  - Renders no JSX or styles and adds zero Capacitor or WebAuthn imports.

### 4. `typeferry/application/pwa-build` (`typeferry-ts/src/application/pwa-build.ts`)

- Extend `CollectPwaShellWarmUrlsOptions` with optional `assetPatterns?: readonly RegExp[]` to include relative POSIX files inside `clientDistDir` (such as hashed lazy bundles or fonts under `assets/`) matching any pattern while still honoring `excludePatterns`.
- Add `PwaVitePluginOptions` and `createPwaVitePlugin(options: PwaVitePluginOptions)` returning a structural Vite build plugin (`name`, `apply: 'build'`, `configResolved`, `closeBundle`) with zero runtime `'vite'` import:
  - Scans the resolved Vite `outDir` via `collectPwaShellWarmUrls`, computes either a configured `revision` or a deterministic SHA-256 content hash over the warmed output files, and bundles the configured `swEntry` with esbuild into `<outDir>/<swOutFile>` (`'sw.js'` default) with `__COMMIT_HASH__` and `__OFFLINE_SHELL_WARM_URLS__` injected (plus optional extra `define` mappings).

## Acceptance Criteria

1. `sw.unit.spec.ts` covers `navigationStrategy: 'cache-first'`, `staleWhileRevalidateFallback`, `serviceWorkerPath`, segment-safe `networkBypassPrefixes`, `warmFailOnError`, `warmFetchCacheMode`, and `'/'` HTML warming without breaking default `network-first` tests.
2. `update-controller.unit.spec.ts` and `client.browser.spec.ts` verify `autoActivateOnIdle: false` prevents idle auto-reload while `updateReadyEventName` still fires, and verify `createAppUpdateController` state transitions (worker ready, server check, dismiss per version, apply update, cleanup).
3. `use-app-update.unit.spec.tsx` verifies React hook state synchronization, dismissal, update application, and unmount cleanup.
4. `pwa-build.unit.spec.ts` verifies `assetPatterns` matching and `createPwaVitePlugin` `configResolved` + `closeBundle` emitting a bundled service worker with deterministic content hash and injected warm URLs, without violating `package-contract.unit.spec.ts`.
5. Documentation (`typeferry-ts/README.md`, `docs/typescript/application-framework.md`, `skills/typeferry/references/pwa.md`, `RELEASING.md` if applicable) accurately documents the new exports and options, `typeferry-ts/package.json` + `package-lock.json` bump cleanly to `0.39.0`, and `just verify-release` passes cleanly.
6. Local tarball validation succeeds in independent consumer repositories before publishing immutable release `v0.39.0`.

## Verification Executed

- Targeted PWA unit specs (`sw.unit.spec.ts`, `update-controller.unit.spec.ts`, `use-app-update.unit.spec.tsx`, `pwa-build.unit.spec.ts`, `package-contract.unit.spec.ts`), `client.browser.spec.ts`, `tsc --noEmit`, and `eslint src/`.
- Full release verification gate (`just verify-release`: Node `v24.19.0`, npm `11.17.0`, `npm ci`, `lint`, `typecheck`, unit, MongoDB/Redis integration, Playwright Chromium browser suite, `build`, `verify:consumer`, and `verify-release-package.mjs`).
- Local tarball validation (`/tmp/typeferry-0.39.0.tgz`) in two independent consumer applications covering `cache-first` + SWR Vite service worker builds, manual `autoActivateOnIdle: false` banner activation, and `app.commitHash` hybrid update notifications.
