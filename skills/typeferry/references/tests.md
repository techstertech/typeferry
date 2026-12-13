# TypeScript test projects

Use the app's wrapper for `typeferry test unit` with `*.unit.spec.ts`,
`typeferry test integration` with `*.integration.spec.ts`, or
`typeferry test browser` with `*.browser.spec.tsx`. Check existing setup
under `test/setup-<project>.ts`.

Use `typeferry/test` for Vitest APIs, `typeferry/test/server` for
`createMethodCaller` and integration helpers, and `typeferry/test/browser`
for browser gestures. Use global `vi` for browser mocks. Close handles
in teardown even after failures.
