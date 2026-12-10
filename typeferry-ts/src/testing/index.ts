/**
 * Mirrors the installed Vitest release for TypeFerry application tests along
 * with browser-safe coordinate and gesture helpers.
 *
 * Node/server/MongoDB helpers live in `typeferry/test/server` so browser suites
 * importing `typeferry/test` never pull in Node built-ins.
 */
export * from 'vitest'
export * from './browser'
