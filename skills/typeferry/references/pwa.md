# Service workers

Keep browser registration and headless update coordination (`registerServiceWorker`,
`createAppUpdateController`, `reloadForUpdate`) in `typeferry/pwa`, thin headless
React bindings (`useAppUpdate`) in `typeferry/react`, Vite/esbuild SW bundling
(`buildPwaServiceWorker`, `createPwaVitePlugin`) in `typeferry/application/pwa-build`,
and worker handlers (`installServiceWorkerRuntime`, `createServiceWorkerHandlers`)
in `typeferry/pwa/sw`. Set `autoActivateOnIdle: false` on interactive apps
that require user confirmation before reloading. Inspect the existing worker
entry and cache scope before changing activation. Test an update with an open
tab and verify that cached responses never expose another user's data.
