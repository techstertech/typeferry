---
status: implemented
project: typeferry
project-root: /Users/leonardo/Repositories/typeferry
created: 2026-12-09
updated: 2026-12-09
owner: typeferry-ts/client, typeferry-ts/react
decision:
supersedes:
superseded-by:
implementation:
  commits:
    - 8ccf793
  pull-request:
---

# Typed Client RPC Proxy (`client.rpc`), `useRpc`, and Path-Inferred Call APIs

## Outcome

TypeFerry TypeScript and React consumers gain clear, non-breaking RPC ergonomics across every calling style:

1. `client.rpc.<namespace>.<method>(...)` as the primary property-proxy entrypoint on `Client<MethodsType>`, keeping `client.m` as a `@deprecated` alias.
2. `useRpc<Api>()` in `typeferry/react` returning `client.rpc` directly for React components.
3. Compile-time dot-path, parameter, and return-type inference on `client.call(...)`, `client.void(...)`, and `useMethod(...)`, while preserving untyped `ServerMethods` fallback and existing `UseMethodParams<TParams, TResult>` usage.

## Problem and evidence

- `Client.m` (`typeferry-ts/src/client/client.ts`) uses an opaque single-letter property name whose meaning is unclear to readers.
- `callMethodProxy` (`typeferry-ts/src/client/call-method-proxy.ts`) guards `toString`, `valueOf`, and `toJSON`, but not `then`, risking accidental thenable coercion if a proxy node is returned from an `async` function or passed to `Promise.resolve(...)`.
- `client.call(...)`, `client.void(...)`, and `useMethod(...)` accept untyped `method: string` even when a typed `Api` schema (`InferNamespace<...>`) is already available on `Client<Api>` or passed explicitly.
- React components using `useClient<Api>()` still write `client?.m.<namespace>.<method>(...)` when they only need RPC calls.

## Scope and non-goals

### In scope

- Type-level path and signature extraction utilities in `typeferry-ts/src/utils/types.ts` (re-exported as type exports from `typeferry/client`): `MethodPath`, `MethodAtPath`, `MethodParamsOf`, `MethodResultOf`, `MethodCallArgs`, and `MethodRequiresParams`.
- `then` property guard on `callMethodProxy` (`typeferry-ts/src/client/call-method-proxy.ts`).
- `client.rpc` primary property, `@deprecated` `client.m` alias, `InferClientMethods` update (`T['rpc']`), and typed overloads on `Client.call` and `Client.void` (`typeferry-ts/src/client/client.ts`).
- `useRpc<T>()` hook (`typeferry-ts/src/react/hooks/use-rpc.tsx`) exported from `typeferry/react`.
- Typed `useMethod<TApi, TPath>` overloads and `UseMethodResult` / `TypedUseMethodParams` types (`typeferry-ts/src/react/hooks/use-method.tsx`), backwards compatible with `UseMethodParams<TParams, TResult>` and untyped calls.
- Unit tests and compile-time type tests (`contracts.type-test.ts`) covering all new surfaces and backwards-compatibility contracts.
- Documentation updates in `README.md`, `typeferry-ts/README.md`, `docs/typescript/client.md`, `docs/typescript/react.md`, `llms.txt`, and `typeferry-ts/src/server/decorators/infer.ts`.

### Non-goals

- Changing the TypeFerry wire protocol (`PROTOCOL.md`), server transports, or Python/Go servers.
- Modifying `template/` (pinned to the published `v0.28.0` release tarball; deferred until post-release adoption).
- Removing `client.m` or breaking untyped `Client` / `useMethod` callers.

## Contracts

### Architecture and type flow

```text
InferNamespace<Methods, 'ns'>  (MethodsType)
  │
  ├──► Property Proxy Surface
  │      ├── client.rpc.<ns>.<method>(...)   (primary)
  │      ├── client.m.<ns>.<method>(...)     (deprecated alias, same Proxy)
  │      └── useRpc<Api>()                   (React hook returning client.rpc | null)
  │
  └──► Dotted-Path Surface (typeferry-ts/src/utils/types.ts)
         ├── MethodPath<MethodsType>         (skips index signatures; handles '&' intersections)
         ├── client.call(path, ...args)      (infers params & return type; untyped fallback)
         ├── client.void(path, ...args)      (infers params; untyped fallback)
         └── useMethod<Api, Path>(opts)      (pairs method path with params, defaultValue, parse, result)
```

### Type-level rules

- **Index-signature detection**: `MethodPath<ServerMethods>` evaluates to `never` so untyped `Client` (`Client<ServerMethods>`) falls back cleanly to `(method: string, params?, options?)` on `call()` and `void()`.
- **Zero-parameter methods**: Distinguishes `(options?: CallOptions) => Promise<R>` (`InferNamespace` zero-param) and `(params: CallOptions | void, options: void) => Promise<R>` (`ServerMethodDefinition<z.ZodUndefined, R>`) from parameterized methods so zero-param calls accept `(method)` or `(method, undefined, options)` without requiring a params object.
- **Thenable safety**: `callMethodProxy` returns `undefined` for `prop === 'then'` so `Promise.resolve(client.rpc)` never invokes `client.call('then')`.
- **Variance**: `Client<TypedApi>` remains assignable to `Client` (`Client<ServerMethods>`) everywhere `Client` is accepted (`ClientProvider`, `ClientChannel`, live views).

### Security and data

Compile-time TypeScript types and client-side ergonomic APIs only. Authentication, authorization, request admission, serialization, persisted state, untrusted input validation, and external trust boundaries do not change.

## Acceptance criteria

- [x] `client.rpc` exposes the same runtime proxy as `client.m`, and `client.m` carries `@deprecated Use \`client.rpc\` instead.`
- [x] Accessing `.then` at root or nested proxy depth on `callMethodProxy` returns `undefined` and `await Promise.resolve(proxy)` does not invoke `client.call`.
- [x] `client.call` and `client.void` on a typed `Client<Api>` infer valid dotted paths, required/optional/zero parameters, and return types (including intersected namespaces, empty-prefix namespaces, and `ServerMethodDefinition`), while rejecting unknown paths or mismatched parameters at compile time.
- [x] Untyped `Client` (`new Client()`) retains `call<P, R>(method: string, ...)` and `void<T>(method: string, ...)` compatibility, and `Client<TypedApi>` remains assignable to `Client`.
- [x] `useRpc<Api>()` returns `client.rpc` from `ClientContext`, throws `'Client Not Found'` when no provider exists, and returns `null` during SSR (`Environment.isServer`).
- [x] `useMethod<Api, Path>` infers `params`, `defaultValue`, `parse`, and `result` (non-nullable when `defaultValue` is provided, `TResult | null` otherwise) while keeping existing `useMethod<TParams, TResult>` and untyped `useMethod({ method: '...' })` callers compiling unchanged.
- [x] Documentation and type exports reflect `client.rpc`, `useRpc`, and typed `call`/`void`/`useMethod` without altering `template/`.

## Risks and recovery

- **Variance or overload inference regressions**: Covered by compile-time `contracts.type-test.ts` checks on both `client` and `react` under strict TS flags (`exactOptionalPropertyTypes: true`, `noUncheckedIndexedAccess: true`, `verbatimModuleSyntax: true`).
- **Rollback**: All additions are backwards-compatible; reverting the commit restores the prior API surface without wire or state impact.

## Verification results

Executed in `typeferry-ts/` with pinned Mise Node `24.19.0` and npm `11.17.0` after final code/test edits:

- `npm run typecheck`: passed (`tsc --noEmit` exited `0`, including `src/client/contracts.type-test.ts` and `src/react/contracts.type-test.ts`).
- `npm run lint`: passed (`eslint src/` exited `0`).
- `npm run test:unit`: passed (`178` files, `2183` tests).
- `npm run test:integration -- src/sqlite/react/sqlite-react.integration.spec.tsx`: passed (`1` file, `1` test).
- `npm run test:browser`: passed (`5` Chromium Playwright files, `25` tests).
- `npm run build` and `npm pack --dry-run --silent`: passed (`typeferry-0.28.0.tgz`; verified emitted declarations in `dist/client/` and `dist/react/`).
- `node ../scripts/verify-release-package.mjs`: passed (`737` allowed package files, `498236` bytes packed).
- Full `npm run test:integration` stopped at `180s` (`ECONNREFUSED 127.0.0.1:6379` and MongoDB/Redis-dependent integration specs skipped/unavailable because local MongoDB and Redis services were not running).
