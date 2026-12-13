# TypeFerry Release Status

The TypeScript implementation (`typeferry-ts/`) is marked `"private": true` to prevent publication to the public npm registry. Versioned TypeScript releases are distributed exclusively as verified `npm pack` tarballs (`typeferry-<version>.tgz`) attached to GitHub Releases on [`techstertech/typeferry`](https://github.com/techstertech/typeferry/releases). Python and Go releases remain disabled or untagged unless separately approved.

## Distribution Identities

| Implementation | Distribution identity | Version | Status |
|---|---|---|---|
| TypeScript | [`techstertech/typeferry` GitHub Releases](https://github.com/techstertech/typeferry/releases) (`typeferry-<version>.tgz`) | `0.38.0` | Published at [`v0.38.0`](https://github.com/techstertech/typeferry/releases/tag/v0.38.0); npm publication retired |
| Python | `typeferry-py` | `0.2.0` | Temporary identity; publication disabled |
| Go | `github.com/leonardoventurini/typeferry/typeferry-go` | Untagged | Approved API; local and remote parity passed; no release tag |

The [template](template/package.json) tracks the latest published archive.
Run `just verify-template-release` after publication to [check the pin](template/AGENTS.md#typeferry-release-pin).
For the current package, see the [installation guide](typeferry-ts/README.md).
For maintainers, see the [verification gate](#release-verification-gate) and
[publication steps](#publish-a-github-release).

## Go candidate review

The candidate implements the shared server protocol and interoperates with the
unchanged TypeScript client. Its [parity specification](specs/2026-09-29-go-server-parity.md)
records full Go unit/race/vet and Redis verification, 25 focused client cases,
and the complete TypeScript package checks. The user approved the public Go API,
import path and pinned adapter dependencies on 2026-09-30. All four jobs in
[CI run 36806767551](https://github.com/leonardoventurini/typeferry/actions/runs/36806767551)
pass on `32480dd`, including Go/Redis race/vet and real TypeScript client
interoperability. The server parity implementation is accepted. No Go tag,
registry upload or automated Go publication workflow has been created.

Review the import path above and the package boundaries in this order:

1. `ejson` ordered values, custom codecs and numeric spelling; `protocol` envelopes.
2. `runtime` typed registration, context, methods/events, presence and close ownership.
3. `httptransport` and `websocket` application-owned `net/http` attachment.
4. Optional `redistransport` cluster delivery and `auth` JWT/session/cookie/OAuth helpers.
5. `authoring.Group` declaration helpers and the runnable `examples/server` integration.

Core imports do not require the optional adapters. WebSocket callbacks must
honor cancellation; transport retirement joins them before application services
close. Runtime retirement rejects new work and clears presence but keeps already
admitted application callbacks under their caller's lifetime.

Go uses pinned `github.com/coder/websocket` and `github.com/redis/go-redis/v9`
adapter dependencies. MongoDB live views, a Go client and extra OAuth providers
are outside the accepted shared server scope.

## TypeScript release

See [GitHub Releases](https://github.com/techstertech/typeferry/releases) for
the complete release history and downloadable assets. The entries below
preserve selected earlier verification records.

### `v0.28.0` GitHub Release

`v0.28.0` hardens `typeferry/mongodb` migrations (`runMongoMigrations`, `getMongoMigrationState`, `assertMongoMigrationList`) with automatic lease heartbeat renewal (`leaseRenewalIntervalMs`), explicit `'fail-closed'` lock mode with opt-in `recoverLocksBefore` and `recoverLocksWithoutTimestamp`, `'high-water-mark'` tracking mode alongside `'applied-versions'`, `lockedAt`/expiry diagnostics, `onMigrationComplete`, primary-error preservation when cleanup fails, and expanded AST isolation tests (`client-bundle-isolation.unit.spec.ts`), alongside signed SLSA build provenance and SPDX SBOM attestations via [GitHub Release `v0.28.0`](https://github.com/techstertech/typeferry/releases/tag/v0.28.0) on tag commit `a148479` (workflow run `48201348278`).

- Tarball URL: `https://github.com/techstertech/typeferry/releases/download/v0.28.0/typeferry-0.28.0.tgz`
- Size: `493,719` bytes
- SHA-256: `c3d01a0a7393bd1b104344f7291be0d11c6e933b6caf70761636634d212b84ac`
- Provenance bundle URL: `https://github.com/techstertech/typeferry/releases/download/v0.28.0/typeferry-0.28.0.tgz.intoto.jsonl`
- SBOM URL: `https://github.com/techstertech/typeferry/releases/download/v0.28.0/typeferry-0.28.0.tgz.spdx.json`
- Attestations: `gh attestation verify` passed for both `https://slsa.dev/provenance/v1` (online and offline `--bundle`) and `https://spdx.dev/Document`.

### `v0.27.0` GitHub Release

`v0.27.0` bundles the offline consumer agent guide (`dist/AGENTS.md`) and emits template reference CLI notices, isolates `typeferry/react` and `mongodb/live/client` from optional peer `mongodb` (`canonicalId` extracted into `src/mongodb/live/canonical-id.ts` and verified in `verify-application-consumer.mjs`), and adds the ordered lease-locked MongoDB migration runner (`runMongoMigrations`, `assertMongoMigrationList`, `MongoMigration`, `RunMongoMigrationsOptions`) to `typeferry/mongodb`, alongside signed SLSA build provenance and SPDX SBOM attestations via [GitHub Release `v0.27.0`](https://github.com/techstertech/typeferry/releases/tag/v0.27.0) on tag commit `5d1a589` (workflow run `48197669936`).

- Tarball URL: `https://github.com/techstertech/typeferry/releases/download/v0.27.0/typeferry-0.27.0.tgz`
- Size: `490,955` bytes
- SHA-256: `ff61d6c61cf0dac09f0d90b2d5c6c13f5aeb5ca5740730b99e1aa27101936834`
- Provenance bundle URL: `https://github.com/techstertech/typeferry/releases/download/v0.27.0/typeferry-0.27.0.tgz.intoto.jsonl`
- SBOM URL: `https://github.com/techstertech/typeferry/releases/download/v0.27.0/typeferry-0.27.0.tgz.spdx.json`
- Attestations: `gh attestation verify` passed for both `https://slsa.dev/provenance/v1` (online and offline `--bundle`) and `https://spdx.dev/Document`.

### `v0.26.0` GitHub Release

`v0.26.0` replaces 11 direct TypeScript runtime dependencies and removes unused `@lukeed/uuid` with standard-library and internal implementations (`node:crypto` + `fetch` for JWT/Google OAuth, `esbuild` + `node:child_process` for decorator transforms/config/process termination, internal `useDebouncedCallback` + `deepEqual` yielding a zero-dependency browser bundle, internal `TokenBucketRateLimiter` replacing `limiter`, and internal `Resp2RedisClient` over `node:net`/`node:tls` replacing `redis`, cutting the server + auth bundle by 76%), updates `ClientNode.limiter` and `RedisTransportOptions`/`pub`/`sub` types as documented in `decisions/2026-12-07-internal-rate-limiter-and-resp2-redis-client.md`, and replaces `ua-parser` and `pyjwt` in `typeferry-py` with Python standard library alongside signed SLSA build provenance and SPDX SBOM attestations via [GitHub Release `v0.26.0`](https://github.com/techstertech/typeferry/releases/tag/v0.26.0) on tag commit `7026e42` (workflow run `47984078686`).

- Tarball URL: `https://github.com/techstertech/typeferry/releases/download/v0.26.0/typeferry-0.26.0.tgz`
- Size: `481,484` bytes
- SHA-256: `a40448dfe95ae66d334d12a70e91a688598a71c2932a31024c5a8338a8623c1f`
- Provenance bundle URL: `https://github.com/techstertech/typeferry/releases/download/v0.26.0/typeferry-0.26.0.tgz.intoto.jsonl`
- SBOM URL: `https://github.com/techstertech/typeferry/releases/download/v0.26.0/typeferry-0.26.0.tgz.spdx.json`
- Attestations: `gh attestation verify` passed for both `https://slsa.dev/provenance/v1` (online and offline `--bundle`) and `https://spdx.dev/Document`.

### `v0.25.0` GitHub Release

`v0.25.0` adds monorepo nested-application support for TypeFerry-managed Git hooks (`registry.json`, change-scoped dispatcher shims for `pre-commit`/`post-commit`/`pre-push`, staged-change filtering in nested apps, and `typeferry hooks install [--force]` preserving non-TypeFerry `core.hooksPath` while generating chainable shims) alongside signed SLSA build provenance and SPDX SBOM attestations via [GitHub Release `v0.25.0`](https://github.com/techstertech/typeferry/releases/tag/v0.25.0) on tag commit `9614012` (workflow run `47969974132`).

- Tarball URL: `https://github.com/techstertech/typeferry/releases/download/v0.25.0/typeferry-0.25.0.tgz`
- Size: `461,006` bytes
- SHA-256: `b2aa32d807ce2db1bd67a8baf7eb2a8f6fa6c926d1d4cbbbd6c2eb6574991a60`
- Provenance bundle URL: `https://github.com/techstertech/typeferry/releases/download/v0.25.0/typeferry-0.25.0.tgz.intoto.jsonl`
- SBOM URL: `https://github.com/techstertech/typeferry/releases/download/v0.25.0/typeferry-0.25.0.tgz.spdx.json`
- Attestations: `gh attestation verify` passed for both `https://slsa.dev/provenance/v1` (online and offline `--bundle`) and `https://spdx.dev/Document`.

### `v0.24.0` GitHub Release

`v0.24.0` adds TypeFerry-managed Git hooks (`typeferry hooks`, `typeferry pre-commit`, and declarative `hooks` configuration in `typeferry.config.ts` with zero external dependencies), replaces AGPL-3.0 `ua-parser-js` with a zero-dependency user-agent parser in `device-info.ts`, adds `.github/CODEOWNERS`, synchronizes default Prettier ignores with `ios/**/output`, and guards CLI info-only flags alongside signed SLSA build provenance and SPDX SBOM attestations via [GitHub Release `v0.24.0`](https://github.com/techstertech/typeferry/releases/tag/v0.24.0) on tag commit `fa75282` (workflow run `47959881229`).

- Tarball URL: `https://github.com/techstertech/typeferry/releases/download/v0.24.0/typeferry-0.24.0.tgz`
- Size: `457,253` bytes
- SHA-256: `b47a89ddc70fbd9415e4e5133774398d6c879793072a3b3fead96fbee96b5106`
- Provenance bundle URL: `https://github.com/techstertech/typeferry/releases/download/v0.24.0/typeferry-0.24.0.tgz.intoto.jsonl`
- SBOM URL: `https://github.com/techstertech/typeferry/releases/download/v0.24.0/typeferry-0.24.0.tgz.spdx.json`
- Attestations: `gh attestation verify` passed for both `https://slsa.dev/provenance/v1` (online and offline `--bundle`) and `https://spdx.dev/Document`.

### `v0.23.0` GitHub Release

`v0.23.0` adds TypeFerry-managed ESLint 10 (`@eslint-react/eslint-plugin`) and Prettier (`prettier-plugin-tailwindcss`) CLI commands (`typeferry lint`, `typeferry format`) and preset exports (`typeferry/eslint`, `typeferry/prettier`) alongside signed SLSA build provenance and SPDX SBOM attestations via [GitHub Release `v0.23.0`](https://github.com/techstertech/typeferry/releases/tag/v0.23.0) on tag commit `c46fd1a` (workflow run `47727703982`).

- Tarball URL: `https://github.com/techstertech/typeferry/releases/download/v0.23.0/typeferry-0.23.0.tgz`
- Size: `441,135` bytes
- SHA-256: `c511ee2fdd8581dca90787eaa868bc4251fc97038e815b0c08685a9075e08b57`
- Provenance bundle URL: `https://github.com/techstertech/typeferry/releases/download/v0.23.0/typeferry-0.23.0.tgz.intoto.jsonl`
- SBOM URL: `https://github.com/techstertech/typeferry/releases/download/v0.23.0/typeferry-0.23.0.tgz.spdx.json`
- Attestations: `gh attestation verify` passed for both `https://slsa.dev/provenance/v1` (online and offline `--bundle`) and `https://spdx.dev/Document`.

### `v0.22.0` GitHub Release

`v0.22.0` adds safe default HTTP security response headers (`X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy`, and `X-Powered-By` removal in all environments; `Strict-Transport-Security: max-age=31536000` and a configurable SPA `Content-Security-Policy` in production) across `NodeHonoTransport` / `ServerOptions.securityHeaders` (with matching baseline/API parity across `typeferry-py` and `typeferry-go`) alongside signed SLSA build provenance and SPDX SBOM attestations via [GitHub Release `v0.22.0`](https://github.com/techstertech/typeferry/releases/tag/v0.22.0) on tag commit `9803edf` (workflow run `47722844177`).

- Tarball URL: `https://github.com/techstertech/typeferry/releases/download/v0.22.0/typeferry-0.22.0.tgz`
- Size: `427,470` bytes
- SHA-256: `9bfc5e9e696c2e5344e5d677093c4cc4a2c3992468404fba11bab61e19689465`
- Provenance bundle URL: `https://github.com/techstertech/typeferry/releases/download/v0.22.0/typeferry-0.22.0.tgz.intoto.jsonl`
- SBOM URL: `https://github.com/techstertech/typeferry/releases/download/v0.22.0/typeferry-0.22.0.tgz.spdx.json`
- Attestations: `gh attestation verify` passed for both `https://slsa.dev/provenance/v1` (online and offline `--bundle`) and `https://spdx.dev/Document`.

### `v0.21.0` GitHub Release

`v0.21.0` adds WorkOS local principal resolution (`resolveLocalUser`, `localUserId`, immutable `workosUser` / `workosUserId`, and `workosUserId` node eviction), native iOS/Capacitor PKCE and single-use WebSocket handshake tickets (`/native/login`, `/native/exchange`, `/ws-ticket`, `resolveHandshakeQuery`, `<WorkOSProvider>` `native` / `basePrefix` support), built-in Redis revocation/ticket stores (`RedisWorkOSRevocationStore`, `RedisWorkOSWebSocketTicketStore`) and HMAC-signed `clusterRevocation` pub/sub fan-out, and public HTTP session helpers (`resolveRequestSession`, `isSessionRevoked`) alongside signed SLSA build provenance and SPDX SBOM attestations via [GitHub Release `v0.21.0`](https://github.com/techstertech/typeferry/releases/tag/v0.21.0) on tag commit `03dea45` (workflow run `47553462981`).

- Tarball URL: `https://github.com/techstertech/typeferry/releases/download/v0.21.0/typeferry-0.21.0.tgz`
- Size: `416,637` bytes
- SHA-256: `38e57082f47f53b6d503a41a354e49a3d0fd1f16feadb81cbc656a2137fbdb02`
- Provenance bundle URL: `https://github.com/techstertech/typeferry/releases/download/v0.21.0/typeferry-0.21.0.tgz.intoto.jsonl`
- SBOM URL: `https://github.com/techstertech/typeferry/releases/download/v0.21.0/typeferry-0.21.0.tgz.spdx.json`
- Attestations: `gh attestation verify` passed for both `https://slsa.dev/provenance/v1` (online and offline `--bundle`) and `https://spdx.dev/Document`.

### `v0.20.0` GitHub Release

`v0.20.0` adds Valkey (`valkey://`, `valkeys://`) URL normalization across Redis pub/sub transports (`PROTOCOL.md` §2.3), zero-config browser `window.location.origin` defaults in `Client`, `ClientOptions.backend` string shorthand, and `/typeferry-ws` WebSocket upgrade proxying in `typeferry develop` alongside signed SLSA build provenance and SPDX SBOM attestations via [GitHub Release `v0.20.0`](https://github.com/techstertech/typeferry/releases/tag/v0.20.0) on tag commit `a05861e` (workflow run `47449539217`).

- Tarball URL: `https://github.com/techstertech/typeferry/releases/download/v0.20.0/typeferry-0.20.0.tgz`
- Size: `398,833` bytes
- SHA-256: `d51ad917f12b278f1c015c699c1e0d666569c0eb20903a6ebcf52b4774ffe088`
- Provenance bundle URL: `https://github.com/techstertech/typeferry/releases/download/v0.20.0/typeferry-0.20.0.tgz.intoto.jsonl`
- SBOM URL: `https://github.com/techstertech/typeferry/releases/download/v0.20.0/typeferry-0.20.0.tgz.spdx.json`
- Attestations: `gh attestation verify` passed for both `https://slsa.dev/provenance/v1` (online and offline `--bundle`) and `https://spdx.dev/Document`.

### `v0.19.0` GitHub Release

`v0.19.0` adds the optional SQLite live-queries plugin (`typeferry/sqlite`, `typeferry/sqlite/server`, `typeferry/sqlite/react`) built on Node.js `node:sqlite` (`DatabaseSync`) alongside signed SLSA build provenance and SPDX SBOM attestations via [GitHub Release `v0.19.0`](https://github.com/techstertech/typeferry/releases/tag/v0.19.0) on tag commit `b9a4a7c` (workflow run `47383798887`).

- Tarball URL: `https://github.com/techstertech/typeferry/releases/download/v0.19.0/typeferry-0.19.0.tgz`
- Size: `394,731` bytes
- SHA-256: `4fea5497f41e89e60fa8741130951a3a43eeabfa9fefe03544ca8b1e6bd7d83a`
- Provenance bundle URL: `https://github.com/techstertech/typeferry/releases/download/v0.19.0/typeferry-0.19.0.tgz.intoto.jsonl`
- SBOM URL: `https://github.com/techstertech/typeferry/releases/download/v0.19.0/typeferry-0.19.0.tgz.spdx.json`
- Attestations: `gh attestation verify` passed for both `https://slsa.dev/provenance/v1` (online and offline `--bundle`) and `https://spdx.dev/Document`.

### `v0.18.2` GitHub Release

`v0.18.2` refreshes TypeScript runtime and development dependencies (`@hono/node-server` `2.1.11`, `@vitejs/plugin-react` `6.3.0`, `esbuild` `0.28.2`, `jiti` `2.7.0`, `playwright` `1.65.1`, `@babel/core` `7.29.13`, `mongodb` `7.9.1`, React `19.3.1`, Capacitor `8.6.3`) alongside signed SLSA build provenance and SPDX SBOM attestations via [GitHub Release `v0.18.2`](https://github.com/techstertech/typeferry/releases/tag/v0.18.2) on tag commit `6c724e1` (workflow run `47198156801`).

- Tarball URL: `https://github.com/techstertech/typeferry/releases/download/v0.18.2/typeferry-0.18.2.tgz`
- Size: `369,540` bytes
- SHA-256: `7bb77699605d9af789dc88829f6422a4d393491099c63d2b6c18d1fe7026cc99`
- Provenance bundle URL: `https://github.com/techstertech/typeferry/releases/download/v0.18.2/typeferry-0.18.2.tgz.intoto.jsonl`
- SBOM URL: `https://github.com/techstertech/typeferry/releases/download/v0.18.2/typeferry-0.18.2.tgz.spdx.json`
- Attestations: `gh attestation verify` passed for both `https://slsa.dev/provenance/v1` (online and offline `--bundle`) and `https://spdx.dev/Document`.

### `v0.18.1` GitHub Release

`v0.18.1` enforces strict WebSocket `t: "rpc"` and `t: "rpc:void"` envelope validation (`PROTOCOL.md` §5.1) alongside schema-validated `TFTest IR v1` cross-language conformance and signed SLSA build provenance plus SPDX SBOM attestations via [GitHub Release `v0.18.1`](https://github.com/techstertech/typeferry/releases/tag/v0.18.1) on tag commit `7198408` (workflow run `47011294818`).

- Tarball URL: `https://github.com/techstertech/typeferry/releases/download/v0.18.1/typeferry-0.18.1.tgz`
- Size: `369,533` bytes
- SHA-256: `d1bdafc878cf83889eb08476d6600174850e37438126609d5d296c43f3c7a90d`
- Provenance bundle URL: `https://github.com/techstertech/typeferry/releases/download/v0.18.1/typeferry-0.18.1.tgz.intoto.jsonl`
- SBOM URL: `https://github.com/techstertech/typeferry/releases/download/v0.18.1/typeferry-0.18.1.tgz.spdx.json`
- Attestations: `gh attestation verify` passed for both `https://slsa.dev/provenance/v1` (online and offline `--bundle`) and `https://spdx.dev/Document`.

### `v0.18.0` GitHub Release

`v0.18.0` ships the WorkOS AuthKit BFF server plugin, RBAC, webhook revocation, React WorkOS provider, deterministic `createFakeWorkOS` testing subpath, the `EventEmitter2` prototype-dispatch security fix, and signed SLSA build provenance plus SPDX SBOM attestations via [GitHub Release `v0.18.0`](https://github.com/techstertech/typeferry/releases/tag/v0.18.0) on tag commit `d378811` (workflow run `46999694507`).

- Tarball URL: `https://github.com/techstertech/typeferry/releases/download/v0.18.0/typeferry-0.18.0.tgz`
- Size: `369,198` bytes
- SHA-256: `11bfe7ebd880f2e1acbaf4a2d4485431b5a1b25b646704b52447f0e16fc819c8`
- Provenance bundle URL: `https://github.com/techstertech/typeferry/releases/download/v0.18.0/typeferry-0.18.0.tgz.intoto.jsonl`
- SBOM URL: `https://github.com/techstertech/typeferry/releases/download/v0.18.0/typeferry-0.18.0.tgz.spdx.json`
- Attestations: `gh attestation verify` passed for both `https://slsa.dev/provenance/v1` (online and offline `--bundle`) and `https://spdx.dev/Document`.

### `v0.17.0` GitHub Release

`v0.17.0` retires public npm publication and distributes the verified `typeferry-0.17.0.tgz` tarball via [GitHub Release `v0.17.0`](https://github.com/techstertech/typeferry/releases/tag/v0.17.0) on tag commit `ba1a420` (workflow run `45919420376`).

- Tarball URL: `https://github.com/techstertech/typeferry/releases/download/v0.17.0/typeferry-0.17.0.tgz`
- Size: `319,932` bytes
- SHA-256: `f3a1435847efbbb2e0e673dec0b25b4dfaecdda503d47e536b7e3c719777dedc`

### Historical npm releases (`0.13.0` – `0.16.0`)

Releases `0.13.0` through `0.16.0` were published to `registry.npmjs.org` prior to adopting GitHub Release tarball distribution under [the GitHub Release tarball decision](decisions/2026-11-26-github-release-tarball-distribution.md). Those historical records are preserved below for auditability.

<a id="0160-candidate"></a>

### 0.16.0 release

The candidate combines protocol-boundary corrections, cryptographic session
credentials, connection-peer rate limiting, and the TypeScript dependency
reduction. The minor version reflects the new public `allowOriginless` and
`ws.allowOriginless` options added since the published `0.15.3` release.

Configured origin allowlists reject missing origins by default. Applications
can explicitly allow missing origins separately for HTTP and WebSocket.
Peer-based quotas can group clients behind a proxy. See the
[protocol compatibility decision](decisions/2026-11-04-protocol-boundary-and-ejson-compatibility.md),
[security remediation](specs/2026-11-05-security-review-remediation.md), and
[dependency reduction](specs/2026-11-05-typescript-dependency-reduction.md).

The package manifest and lockfile select `0.16.0`; dependency versions remain
unchanged by this version bump. Verification on `978923f` passed the complete
`just verify-npm-release` gate: 1,824 unit tests, 99 integration tests, and 25
Chromium tests, with no skips and Ruby interoperability enabled. Lint, typecheck,
build, packed-consumer checks, and 580-file package inspection passed.
`npm audit --audit-level=low` reported zero vulnerabilities.

`npm publish --dry-run --json --access public --registry=https://registry.npmjs.org/`
passed. Its package report matches the retained `npm pack` archive, including
version, file list, size, SHA-1, and npm integrity. The 308,130-byte archive
`typeferry-0.16.0.tgz` has SHA-256
`a9150542bfa6ffd753b2dd275b63f206a61466381f9e1d547038112acf4cc07c`.

Public npm verification on 2026-11-07 confirms `typeferry@0.16.0` is published
and is `latest`. Registry `gitHead` matches signed handoff commit
`db2e3a7c423da360201f98f1006748ffa329ec8a`. Its package source matches the
tested commit `978923f`.

The downloaded registry archive is byte-identical to the verified candidate.
Its SHA-1, SHA-256, SHA-512 integrity, 308,130-byte size, and all 580 files match.
There are no missing, extra, or changed files. Published dependency, export,
engine, license, and binary metadata also match the archive manifest.
The previous test evidence applies to this exact artifact; no package code was
executed during the integrity check.

The consumer check retains its `node-domexception` deprecation and pending
`esbuild` install-script notice. Hosted CI and npm signing-key provenance were
not separately audited. Publication occurred outside this verification; the
agent did not publish, push, or tag the release.

### Browser sleep authentication patch

`typeferry@0.15.3` preserves the original age of cross-tab token updates and
rejects stale, duplicate, and post-logout updates. Browser refresh requests use
one origin-scoped lock across each HTTP response. Lock acquisition and HTTP
share the existing 20-second request budget. Exact expiry matches server JWT
validation, and scheduler cleanup prevents later retry dispatch.

Public function signatures, declared dependency ranges, the server protocol,
cookie policy, and persisted context shape remain unchanged. Browsers without
Web Locks retain the existing per-client fallback. Lost refresh responses remain
a protocol limitation; server refresh-token replay protection stays effective.

The operator published `typeferry@0.15.3` on 2026-10-28. Independent public npm
checks confirm version and `latest` are `0.15.3`. Registry `gitHead` is signed
release handoff commit `89a11ffd85058d31273ed3aecbd82a1e9d2a95b4`, which includes
signed implementation commit `51140ee`. The downloaded 303,825-byte registry
archive matches the verified candidate's SHA-1, SHA-256, and npm integrity.

See the [contract and verification record](specs/2026-10-28-sleep-session-recovery.md).
The complete release gate passed 1,747 unit, 92 integration, and 24 Chromium
tests, plus the generic packed consumer and 574-file archive validation.
Three opt-in Ruby cases were skipped.
Audit reported zero vulnerabilities. The contract records warnings, limitations,
and archive checksums. Consumers can now adopt the public registry release and
run their own compatibility checks. The agent verified publication; it did not
publish, push, or tag the release.

### Authenticated cache security release

The operator published `typeferry@0.15.2` on 2026-10-24. Authenticated
method calls bypass result caching in TypeScript, Python, Rust, Ruby, and Go.
Anonymous cache behavior remains unchanged. The TypeScript candidate also
raises the Zod minimum to patched `4.6.7` and locks development Undici to `7.30.1`.

See the [contract and verification record](specs/2026-10-24-authenticated-method-cache-bypass.md)
and the [cache policy decision](decisions/2026-10-24-anonymous-only-method-result-caching.md).
Publication, tags, pushes, and downstream upgrades remain operator-owned.
Other language registry publication stays disabled.

The complete release gate passed 1,734 unit, 95 integration, and 10 browser
tests, including explicitly enabled Ruby interoperability. Audit reports zero
vulnerabilities. Python, Rust, Ruby, and Go package checks also passed. The
verified archive contains 574 allowed files. See the specification for checksums
and the preparation environment workaround. The temporary Go module cache was
removed after publication verification; the archive and verification records remain.
Publication verification confirmed `latest` was `0.15.2` and `gitHead` was
implementation commit `5c9bbc5e12779ce54da12f7d423d4d2e9b7ed665`. The downloaded
registry tarball is byte-identical to the verified candidate. The agent verified publication but
did not publish, push, or tag the release.

TypeFerry is published publicly on npm at `0.13.0` (verified against the
registry on 2026-10-02). This release adds exact hostname allowlists for development proxies and
route-specific HTTP body ceilings selected before chunked request buffering.
These are additive TypeScript application/transport APIs; the wire protocol and
other language implementations are unchanged. See the
[implementation specification](specs/2026-10-02-host-aware-proxy-and-http-body-ceilings.md).

Published npm release: `typeferry@0.13.0`.

The `0.13.0` release passed `just verify-npm-release`: immutable install,
lint/typecheck, 1,660 unit cases, 77 integration cases, 10 browser cases, build,
packed consumer smoke and archive validation (565 allowed files). Three explicit
opt-in Ruby interoperability cases were skipped. Separate audit reported zero
vulnerabilities. Final focused transport/proxy regressions passed after cleanup.
No dependency or cross-language protocol behavior changed.

The public registry records `gitHead`
`62cb276e038daf750501a1738fbcd9064ab5f94a`. All 565 downloaded registry tarball
files match the locally packed verified source build byte for byte, including
both new declaration APIs. Publication was performed by the operator. A
subsequent guarded publish attempt refused the already-published immutable
version; no duplicate upload or version change was attempted.

The repository template consumes the public release through `^0.8.0`; its
lockfile resolves the package tarball from the npm registry.

## TypeScript patch release

`typeferry@0.13.1` is published (registry verified on 2026-10-09). It corrects browser
wake recovery without changing public APIs, wire envelopes, dependencies or
server authentication policy. Healthy sockets survive timer gaps when existing
server traffic arrives during a bounded grace; overlapping wake events share
one recovery through initialization. Changed tokens still require a matching
handshake, and close cancels pending recovery work.

See [the implementation and acceptance evidence](specs/2026-10-02-browser-wake-recovery.md).
The complete `just verify-npm-release` gate passed: immutable install,
lint/typecheck, 1,687 unit cases, 77 integration cases, 10 browser cases, build,
packed consumer smoke and archive validation (565 allowed files). Three explicit
opt-in Ruby interoperability cases were skipped. Audit reported zero
vulnerabilities; the specification records existing non-blocking install warnings
and local verification limits. The registry confirms this patch release is published.

## TypeScript streaming release

`typeferry@0.14.0` adds explicit `RequestBodySizeLimit.bodyMode: "streaming"`.
Default/buffered routes preserve their rejection behavior. Streaming routes can
reject unauthorized unfinished uploads, consume byte-limited chunks with
backpressure and cancel native input. Request observers survive disconnects
before authentication starts reading. No wire protocol or declared dependency
range changes. The lock updates the existing source-map-js resolution to patched
`1.2.2`; audit reports zero vulnerabilities.

See the [approved contract and acceptance evidence](specs/2026-10-09-opt-in-streaming-http-bodies.md).
The producer release gate passes 1,703 unit, 77 integration and 10 browser checks,
with three explicit opt-in Ruby cases skipped, plus lint/types/build, a generic
packed consumer and archive validation. The package contains 568 allowed files.
No consumer tests or paths are included in producer release tooling.

The user owns manual publication due to registry authentication. The agent must
not publish this candidate. After the clean signed implementation is prepared,
the operator runs the existing `just publish-npm` command from the repository
root; its authentication, immutable-version and full verification guards remain.
The user published `0.14.0` manually. Registry `gitHead` matches signed producer
commit `8bbb7ca`, and both package checksums match the tested candidate. The
downstream consumer adopted the registry release in its manifest/lock and passed
its own focused upload checks, strict/full types, lint and build. Producer tooling
continues to verify only its generic packed consumer.

## TypeScript request admission release

The operator published `typeferry@0.15.1` on 2026-10-23. Independent public npm
metadata checks confirm `latest` is 0.15.1, registry `gitHead` matches signed
producer commit `bd8fec6`, and integrity/SHA-1 exactly match the verified candidate.
This release adds opt-in RPC admission, bounded cancellation, credential-change
rechecks, and protection against stale token-refresh publication. Admitted native
HTTP also supports older WebViews without newer AbortSignal convenience methods.

Verification passed 1,727 unit, 88 integration and 10 browser tests, lint,
typecheck, immutable installation, build, package validation of 574 allowed files,
and audit with zero vulnerabilities. Three optional Ruby cases were skipped.
The [request admission contract](specs/2026-10-22-client-request-admission.md)
records implementation commits, limitations, exact checksums, and registry
verification. The agent did not publish, push, or tag the release. Consumers can
now install the public artifact and run their own compatibility checks.

## TypeScript delivery authorization release

`typeferry@0.15.0` was published by the operator and verified against the public
registry. Its `gitHead` is signed release-handoff commit `5eaf430`, containing
implementation commit `7568ae6`. It adds opt-in `EventOptions.revalidateOnDelivery`, rechecking
live authentication, channel authorization and subscription permissions on each
receiving instance, including Redis delivery. Denial removes only the affected
event/channel membership. Existing defaults and wire envelopes stay unchanged.

The candidate also patches the Vitest family to `4.1.12` and refreshes existing
Hono/Vite resolutions to safe compatible releases. Audit reports zero
vulnerabilities. The complete release gate passed 1,709 unit, 88 integration and
10 browser checks, plus lint/types/build, the generic packed application
consumer, and validation of 568 package files. Three existing opt-in Ruby cases
were skipped. See the [contract, limitations and candidate checksums](specs/2026-10-21-event-delivery-authorization.md).

On the current development machine, inherited Mise Go configuration can mix an
old `GOROOT` with a newer child executable. Use the verified command-scoped
override for the existing guarded publication recipe:

```sh
MISE_GO_SET_GOROOT=false just publish-npm
```

Node/npm remain pinned by the recipe. No global toolchain configuration or
publication guard changed. The agent did not publish or push the release.
Registry checksums match the verified candidate exactly; the specification
records its full identity. Downstream registry adoption is now unblocked.

## Release Verification Gate

Run from the repository root with Mise and just installed:

```sh
just verify-release
```

The recipe automatically installs and selects the exact Node.js `24.19.0` and npm `11.17.0` toolchain pinned in [`.mise.toml`](.mise.toml). It then installs the locked graph, lints, typechecks, runs all split test suites, builds the package, verifies the packed application consumer, executes `npm pack --dry-run --json`, and validates every manifest field and tarball path with `scripts/verify-release-package.mjs`. The artifact may contain only `README.md`, `package.json`, compiled JavaScript, declarations, and source maps beneath `dist/`, plus the allowlisted documentation assets (`dist/AGENTS.md`, `dist/minimongo/README.md`, `dist/minimongo/NOTICE.md`) and TypeScript presets (`dist/tsconfig/base.json`, `dist/tsconfig/config.json`). Every explicit export target must exist; `private: true` must be set, `publishConfig` must be absent, and tests, source, configuration, credentials, and retired Lit output are rejected.

The integration suite requires Redis and MongoDB. The release recipe uses `REDIS_URL` and `TYPEFERRY_MONGODB_TEST_URI` unchanged when set. Otherwise, it starts temporary Docker containers on dynamically assigned loopback ports, waits for readiness, and removes them after the tests. Keep Docker running for the automatic fallback, or provide reachable external services.

CI (`.github/workflows/ci.yml`) runs the same package-artifact validator after its complete TypeScript gate.

## Publish a GitHub Release

TypeScript releases are published automatically by [`.github/workflows/release.yml`](.github/workflows/release.yml) when an annotated `v<version>` tag is pushed to `origin` (`techstertech/typeferry`):

1. Update `version` in [`typeferry-ts/package.json`](typeferry-ts/package.json) and [`typeferry-ts/package-lock.json`](typeferry-ts/package-lock.json).
2. Run `just verify-release` locally and commit the release preparation on `main`.
3. Push `main` and push the matching annotated tag:

```sh
git push origin main
git tag -a v<version> -m "Release v<version>"
git push origin v<version>
```

The release workflow verifies that the tag matches `typeferry-ts/package.json`, runs `step-security/harden-runner` in audit mode, executes the complete TypeScript verification gate (install-script allowlist, `npm audit`, `npm audit signatures`, lint, typecheck, unit, Docker-backed MongoDB/Redis integration, Playwright browser tests, build, `verify:consumer`, and `verify-release-package.mjs`), packs `typeferry-<version>.tgz`, `typeferry-<version>.tgz.sha256`, and `typeferry-<version>.tgz.spdx.json`, signs SLSA build provenance and SPDX SBOM attestations via `actions/attest-build-provenance` and `actions/attest-sbom`, attaches the signed SLSA Sigstore bundle as `typeferry-<version>.tgz.intoto.jsonl`, and creates an immutable GitHub Release. GitHub Immutable Releases is enabled on `techstertech/typeferry` so published tags and release assets cannot be modified or deleted. It does not touch npm or store registry credentials.

Consumers can verify any downloaded release tarball with the GitHub CLI:

```sh
gh attestation verify typeferry-<version>.tgz --repo techstertech/typeferry
gh attestation verify typeferry-<version>.tgz \
  --bundle typeferry-<version>.tgz.intoto.jsonl \
  --repo techstertech/typeferry
gh attestation verify typeferry-<version>.tgz \
  --repo techstertech/typeferry \
  --predicate-type https://spdx.dev/Document
```

## Other Implementations

- `typeferry-py/pyproject.toml` retains a temporary distribution identity and has no publication workflow.
- `typeferry-go/` has an approved public API. It passed local and remote parity
  checks and has no release tag.
- No GitHub workflow publishes packages to npm or contains npm registry credentials.

Enabling PyPI publication or Go release tags requires a separate identity, authentication, dependency-order, migration, and rollout decision.
