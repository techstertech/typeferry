# TypeFerry Declarative Conformance (`TFTest IR v1`)

This directory is the single normative conformance contract shared across all
TypeFerry implementations:

- `typeferry-ts/` (TypeScript, reference client and server)
- `typeferry-py/` (Python server)
- `typeferry-go/` (Go server)

[PROTOCOL.md](../../PROTOCOL.md) is the wire authority. [Specs](specs/) are
schema-validated executable examples of that contract. If a spec and the
protocol disagree, stop and reconcile the discrepancy before changing an
implementation. Never special-case a spec `id` or filename.

## Read one example

Open the [HTTP addition scenario](specs/protocol/http/010-happy-path.ir.json).
The `setup` block registers an `add` method. The first step sends 2 and 3 to
`POST /__h`. Compare `expectDecoded` with the [HTTP response envelope](../../PROTOCOL.md#212-success-response-envelope).
The result is 5 and the response carries the same request ID, `call-1`.

## Layout

```text
docs/conformance/
├── README.md                          — this file
├── schema/
│   └── tftest-ir-v1.schema.json       — generated from Zod; drift-checked in CI
└── specs/
    ├── unit/                          — Tier 1 cross-language unit tables (TS, Py, Go)
    │   ├── ejson/*.ir.json
    │   ├── redis-codec/*.ir.json
    │   ├── room-name/*.ir.json
    │   └── auth-primitives/*.ir.json
    ├── unit-ts/                       — Tier 2 TypeScript pure logic tables
    │   ├── minimongo/*.ir.json
    │   ├── mongodb-live/*.ir.json
    │   └── client-state/*.ir.json
    └── protocol/                      — Tier 1 real-wire scenarios (shared TS wire driver)
        ├── http/*.ir.json
        ├── ws/*.ir.json
        ├── redis/*.ir.json
        └── security/*.ir.json
```

## Two execution layers

1. **`unit-table` (`docs/conformance/specs/unit/**/*.ir.json`)**
   - Executed in-process by thin native runners in TypeScript
     (`typeferry-ts/src/test/conformance/ir-unit-tables.unit.spec.ts`), Python
     (`typeferry-py/tests/conformance/test_ir_unit_tables.py`), and Go
     (`typeferry-go/{ejson,redistransport,runtime,auth}/ir_unit_tables_test.go`).
   - Covers pure, deterministic contracts: EJSON round-trip and canonical key
     ordering, Redis / Valkey URL normalization and envelope encoding/parsing/HMAC
     signing, length-prefixed UTF-8 room names, refresh-token cookies, and
     User-Agent device parsing.
   - TypeScript-only tables in [unit-ts/](specs/unit-ts/) run through
     `typeferry-ts/src/test/conformance/ir-tier2-tables.unit.spec.ts`.

2. **`protocol-scenario` (`docs/conformance/specs/protocol/**/*.ir.json`)**
   - Executed over real loopback HTTP and WebSocket sockets by one shared
     TypeScript wire driver (`typeferry-ts/src/test/conformance/wire-driver.ts`,
     run via `ir-protocol.integration.spec.ts`).
   - Selects target backends explicitly via `TYPEFERRY_CONFORMANCE_TARGET`
     (`ts`, `py`, `go`, or `all`). Missing requested toolchains fail closed.
   - Reuses one running loopback server per backend per suite and calls
     `POST /__test/configure` before each scenario for atomic state isolation.

## Schema and authoring rules

- Source of truth: `typeferry-ts/src/test/conformance/ir-schema.ts` (Zod
  `z.strictObject` enforcing `additionalProperties: false`).
- Checked-in JSON Schema: `docs/conformance/schema/tftest-ir-v1.schema.json`
  (verified byte-for-byte in `ir-schema.unit.spec.ts`; regenerate with
  `just generate-ir-schema` after updating `ir-schema.ts`).
- Every `.ir.json` file MUST declare `schemaVersion: 1`, `kind`, globally
  unique dotted `id`, `title`, non-empty `protocolRefs`, and explicit
  `requires` capability tags.
- Bounded procedural helpers (`$repeat` up to `2,097,152` repetitions and `$sequence`
  up to `2,048` items) keep specs compact without introducing loops or
  arbitrary control flow.
- Expectation matchers support `$eq`, `$ne`, `$regex`, `$exists`, `$contains`,
  `$length`, and `$ejson`.

## Test-only control plane (`/__test/*`)

Conformance server entrypoints bind exclusively to `127.0.0.1:0`, print
`TYPEFERRY_PORT=<port>` to `stderr`, and expose four JSON endpoints:

- `GET /__test/capabilities` — target identity, schema version, and declared
  capabilities.
- `POST /__test/configure` — atomically closes prior clients and swaps in a
  fresh configured server instance for the next scenario.
- `POST /__test/emit` — triggers normal server-side event emission.
- `POST /__test/inspect` — returns read-only `roomSize`, `clientCount`, or
  `clientAuthenticated` snapshots.

Control-plane entrypoints live strictly outside shipped runtime packages
(`typeferry-ts/src/test/conformance/ts-conformance-server.ts`,
`typeferry-py/scripts/conformance_server.py`, and
`typeferry-go/cmd/typeferry-conformance-server/main.go`).

## Running conformance checks

For a fast schema and unit-table check, run from `typeferry-ts/`:

```sh
npm run test:unit -- src/test/conformance/ir-schema.unit.spec.ts src/test/conformance/ir-unit-tables.unit.spec.ts src/test/conformance/ir-tier2-tables.unit.spec.ts
```

For all three implementations, including wire scenarios, run from the repository root:

```sh
just verify-shared-fixtures
```

To run protocol scenarios against one specific backend from `typeferry-ts/`:

```sh
TYPEFERRY_CONFORMANCE_TARGET=go npm run test:integration -- src/test/conformance/ir-protocol.integration.spec.ts
```

## Versioning

Specs are revisioned alongside `PROTOCOL.md`. A breaking wire change requires a
new `PROTOCOL.md` revision and coordinated updates across all implementations.
