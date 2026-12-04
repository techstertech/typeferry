---
status: implemented
project: typeferry
project-root: /Users/leonardo/Repositories/typeferry
created: 2026-12-04
updated: 2026-12-04
owner: protocol and multi-instance transports
---

# Valkey URL Compatibility Across Redis Transports

Enable `valkey://` and `valkeys://` connection URLs across TypeFerry's
TypeScript, Python, and Go Redis pub/sub transports while documenting Valkey
wire equivalence in `PROTOCOL.md` §2.3 and proving parity with a shared
`TFTest IR v1` unit table.

## Scope and boundaries

```text
  valkey://[userinfo@]host[:port][/db][?query][#fragment]  ──►  redis://...
  valkeys://[userinfo@]host[:port][/db][?query][#fragment] ──►  rediss://...
  redis://... | rediss://... | unix://... | <other>        ──►  unchanged
```

- Wire envelopes (`events` pub/sub channel, EJSON payload shape, length-prefixed
  UTF-8 `HMAC-SHA256` signing input, and `typeferry:{servers,clients,users}` key
  layout) do not change because Valkey implements the identical RESP command set
  (`PING`, `PUBLISH`, `SUBSCRIBE`/`PSUBSCRIBE`, `SADD`, `SREM`, `SMEMBERS`,
  `SCARD`, `DEL`, `MULTI`/`EXEC`, `QUIT`).
- No new runtime or development dependencies are added to `typeferry-ts`,
  `template`, `typeferry-py`, or `typeferry-go`.
- CI workflows and `scripts/run-with-redis.sh` remain pinned to
  `redis:7-alpine`; local release/smoke verification additionally exercises a
  disposable `valkey/valkey:8-alpine` container over `valkey://`.

## Contract

1. **Normalization rule (`PROTOCOL.md` §2.3):**
   - Match only an ASCII case-insensitive scheme prefix at index `0`:
     - `valkeys://` (10 ASCII bytes) rewrites to `rediss://` plus the exact
       remaining substring (`raw[10:]`).
     - `valkey://` (9 ASCII bytes) rewrites to `redis://` plus the exact
       remaining substring (`raw[9:]`).
   - Do not reparse, percent-decode, trim whitespace, fold non-ASCII characters
     (such as Unicode Kelvin sign `U+212A`), or alter credentials, IPv6 host
     literals, ports, database path segments, query parameters, or fragments.
   - Leave `redis://`, `rediss://`, `unix://`, relative strings, leading
     whitespace, and unknown schemes (`http://`, `valkey-unix://`, empty
     strings) unchanged so underlying client libraries (`node-redis`,
     `redis-py`, `go-redis/v9`) fail closed with their standard invalid-URL
     errors.
2. **Public APIs:**
   - **TypeScript (`typeferry/server`):**
     - `normalizeRedisUrl(url: string): string` exported from
       `src/server/transports/redis-transport.ts` (and re-exported from
       `typeferry/server`).
     - `RedisTransport` normalizes `opts.url`, `RedisTransport.defaultRedisOpts.url`,
       and fallback `process.env.REDIS_URL` before calling `createClient`.
   - **Python (`typeferry.server.transports.redis`):**
     - `normalize_redis_url(url: str) -> str` exported from
       `typeferry.server.transports.redis`.
     - `RedisTransport` normalizes `self.url` during initialization and before
       calling `redis.asyncio.from_url` in `connect()`.
   - **Go (`github.com/leonardoventurini/typeferry/typeferry-go/redistransport`):**
     - `NormalizeURL(rawURL string) string`
     - `ParseURL(rawURL string) (*redis.Options, error)`
     - `ConnectURL(ctx context.Context, server *runtime.Server, rawURL string) (*Client, error)`
     - `ConnectURLWithOptions(ctx context.Context, server *runtime.Server, rawURL string, transportOptions Options) (*Client, error)`
3. **Declarative conformance (`TFTest IR v1`):**
   - Extend `UnitTableDocumentSchema` in
     `typeferry-ts/src/test/conformance/ir-schema.ts` with operation
     `redis.normalize_url` (`{ name, input, expected }`) and regenerate
     `docs/conformance/schema/tftest-ir-v1.schema.json`.
   - Add `docs/conformance/specs/unit/redis-codec/040-url-normalization.ir.json`
     and execute it in TypeScript, Python, and Go unit-table runners.

## Acceptance criteria

1. `PROTOCOL.md` §2.3 normatively specifies Valkey RESP compatibility and
   `valkey://` / `valkeys://` URL normalization.
2. `docs/conformance/specs/unit/redis-codec/040-url-normalization.ir.json`
   validates against `docs/conformance/schema/tftest-ir-v1.schema.json` (zero
   schema drift) and passes across TypeScript, Python, and Go.
3. TypeScript, Python, and Go Redis transports accept `valkey://` and
   `valkeys://` URLs and still reject invalid schemes cleanly.
4. `just verify-shared-fixtures` passes with both `redis://` and `valkey://`
   `REDIS_URL` values, including a live smoke run against a disposable
   `valkey/valkey:8-alpine` container.
5. Consumer documentation (`docs/typescript/events-and-channels.md`,
   `docs/typescript/deployment.md`, `typeferry-py/README.md`,
   `typeferry-go/README.md`, and `CHANGELOG.md`) reflects Valkey support.

## Planned verification

- `just generate-ir-schema` and `ir-schema.unit.spec.ts` byte-for-byte drift check.
- Focused unit tests in `typeferry-ts`, `typeferry-py`, and `typeferry-go`.
- `MISE_GO_SET_GOROOT=false just verify-shared-fixtures`.
- Disposable `valkey/valkey:8-alpine` container run with
  `REDIS_URL=valkey://127.0.0.1:<port>` across TS, Python, and Go conformance
  scenarios, followed by container removal.
- Package build and tarball check (`npm run lint`, `npm run typecheck`,
  `npm run build`, `node ../scripts/verify-release-package.mjs`).

## Executed verification

- **IR schema generation and drift guard:** `just generate-ir-schema` and
  `src/test/conformance/ir-schema.unit.spec.ts` (5/5 passed, byte-for-byte JSON
  Schema match and full `.ir.json` validation).
- **Shared unit tables (`040-url-normalization.ir.json`, 14 cases):**
  - TypeScript: `src/test/conformance/ir-unit-tables.unit.spec.ts` (69/69 passed)
    and `src/server/transports/redis-transport.unit.spec.ts` (3/3 passed), plus
    `npm run lint` and `npm run typecheck`.
  - Python: `.venv/bin/python -m ruff check .`, `.venv/bin/python -m mypy`
    (53 source files, 0 issues), and `.venv/bin/python -m pytest` (353/353
    passed, including 69 conformance unit cases and
    `test_connect_normalizes_valkey_urls_and_rejects_invalid_schemes`).
  - Go: `go vet ./...` and `go test -race -count=1 ./...` (all packages passed,
    including `TestIRUnitTablesRedisCodec`,
    `TestParseURLSupportsValkeyAndTLSAndFailsClosedOnInvalidSchemes`, and
    `TestConnectURLRejectsNilServerAndInvalidURLBeforeDial`).
- **Cross-language protocol conformance (`just verify-shared-fixtures`):**
  - Against `redis:7-alpine`: 108/108 protocol scenarios passed across `ts` (36),
    `py` (36), and `go` (36), plus `src/test/node/redis.integration.spec.ts`
    (4/4 passed with mixed `redis://` and `valkey://` server instances).
  - Live Valkey smoke test against disposable `valkey/valkey:8-alpine`
    (`Valkey server v=8.1.12`) over `REDIS_URL=valkey://127.0.0.1:<port>`: Go
    `TestRedisCrossInstanceDelivery` (`-race`), TypeScript
    `src/test/node/redis.integration.spec.ts` (4/4), and cross-language
    `ir-protocol.integration.spec.ts` (`TYPEFERRY_CONFORMANCE_TARGET=all`,
    108/108) all passed; disposable container and image cleaned up afterward.
- **Package build and tarball gate:** `npm run build` and
  `node ../scripts/verify-release-package.mjs` passed (`667` allowed package
  files, `395,642` bytes packed).
