<p align="center">
  <img
    src="docs/assets/typeferry-banner.webp"
    alt="TypeFerry carries typed real-time data from a server across a bridge to web, component, and mobile clients"
  >
</p>

# TypeFerry

[![Release](https://img.shields.io/github/v/release/techstertech/typeferry)](https://github.com/techstertech/typeferry/releases)
[![CI](https://github.com/techstertech/typeferry/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/techstertech/typeferry/actions/workflows/ci.yml)
[![Security](https://github.com/techstertech/typeferry/actions/workflows/security.yml/badge.svg?branch=main)](https://github.com/techstertech/typeferry/actions/workflows/security.yml)
[![CodeQL](https://github.com/techstertech/typeferry/actions/workflows/codeql.yml/badge.svg?branch=main)](https://github.com/techstertech/typeferry/actions/workflows/codeql.yml)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/techstertech/typeferry/badge)](https://scorecard.dev/viewer/?uri=github.com/techstertech/typeferry)
[![BOMShield](https://bomshield.org/api/badge/gh/techstertech/typeferry.svg)](https://bomshield.org/gh/techstertech/typeferry)
[![License](https://img.shields.io/github/license/techstertech/typeferry)](LICENSE)

**One server contract for typed RPC, real-time events, live data, and full-stack TypeScript delivery — with zero codegen.**

Define a method on the server, validate its network input with Zod, and call it from the browser, React, Node.js, or Capacitor iOS with its path, arguments, and return type inferred directly by TypeScript. Rich values (`Date`, `Uint8Array`, `RegExp`, `ObjectId`, custom codecs) cross HTTP and WebSocket intact via EJSON, while private channels and authorized MongoDB live publications push updates over the same authenticated connection.

TypeFerry also owns the application toolchain around that contract. One CLI (`typeferry develop`, `typeferry test`, `typeferry build`, `typeferry native`) runs the Vite client and watched Node.js server, configures their RPC and WebSocket proxy, runs unit, database-integration, and Playwright browser tests, and bundles both sides for production — with no generated client artifacts and no Vite or Vitest config files to maintain.

```sh
npm install https://github.com/techstertech/typeferry/releases/download/v0.21.0/typeferry-0.21.0.tgz
```

> **AI coding agents:** Start at [`llms.txt`](llms.txt) or the [AI agent application guide](docs/agents/application-development.md) for consumer apps, and [`docs/agents/README.md`](docs/agents/README.md) when working on TypeFerry itself.

---

## Architecture at a glance

```text
  SERVER (Node.js — or polyglot Go / Python wire-compatible servers)
  +-------------------------------------------------------------------------+
  | @Namespace / @Method / @Schema(zod) / @Protected / @Cached / @Use       |
  | WorkOS AuthKit BFF + RBAC  |  MongoDB change streams  |  Redis HMAC bus |
  +------------------------------------+------------------------------------+
                                       |
                     Normative Wire Protocol (PROTOCOL.md)
               HTTP RPC (/__h)  +  WebSocket (/typeferry-ws)  +  EJSON
                                       |
                                       v
  CLIENT & UI (TypeScript — zero codegen, inferred from server types)
  +-------------------------------------------------------------------------+
  | Client<Api> (HTTP + WS, retries, admission, Web Locks token refresh)    |
  |   +-- client.rpc.<namespace>.<method>(...)  typed RPC calls              |
  |   +-- client.call('<ns>.<method>', ...)     typed dot-path calls         |
  |   +-- Minimongo & MongoLiveView             in-memory + live delta state |
  |   +-- typeferry/react hooks                 useRpc, useMethod,           |
  |                                             useRemoteEvent,              |
  |                                             useMongoLivePublication      |
  +-----------------+------------------+-------------------+----------------+
                    |                  |                   |
                    v                  v                   v
               Web Browser       Node.js / CLI       Capacitor iOS
```

---

## Progressive code walkthrough

### Step 1: Minimal typed RPC in 15 lines (example)

Export the inferred namespace type from the server and pass it to `Client<Api>`. There is no schema compiler or build step between them — rename a method or change a field and `tsc` reports every affected caller immediately:

```ts
// server/greeting.ts
import { Server, type ClientNode } from 'typeferry/server'
import {
  type InferNamespace,
  Method,
  Namespace,
  registerNamespace,
  Schema,
} from 'typeferry/server/decorators'
import { z } from 'zod'

const greetingSchema = z.object({ name: z.string().trim().min(1) })

@Namespace('greeting')
export class GreetingMethods {
  @Method()
  @Schema(greetingSchema)
  async hello(
    _client: ClientNode,
    input: z.infer<typeof greetingSchema>,
  ): Promise<string> {
    return `Hello, ${input.name}!`
  }
}

export type GreetingApi = InferNamespace<GreetingMethods, 'greeting'>

const server = new Server({ host: '127.0.0.1', port: 8002 })
registerNamespace(GreetingMethods)
await server.isReady()
```

```ts
// client/greeting.ts
import { Client } from 'typeferry/client'
import type { GreetingApi } from '../server/greeting'

const client = new Client<GreetingApi>({ host: '127.0.0.1', port: 8002 })

const message = await client.rpc.greeting.hello({ name: 'Ada' })
//    ^? string

// Or use typed dot-path calls when passing options or dynamic names:
const messageViaCall = await client.call('greeting.hello', { name: 'Ada' })
//    ^? string
```

### Step 2: Authenticated real-time slice with EJSON and React (example)

Real features rarely stop at request/response. Because RPC, authentication, events, and EJSON share one connection and context:

1. A `@Protected()` method writes to the database using the authenticated `client.userId`.
2. After the write succeeds, the server emits an invalidation on that user's private channel.
3. Native `Date` values travel across the wire intact via EJSON (no manual ISO string parsing).
4. React's `useMethod` fetches the initial state and automatically refetches when the channel event arrives.

```ts
// common/messages.ts
export const MESSAGES_CHANGED = 'messages:changed'

export interface Message {
  id: string
  text: string
  createdAt: Date // preserved as a real Date across HTTP and WebSocket via EJSON
}
```

```ts
// server/methods/messages.ts
import type { ClientNode } from 'typeferry/server'
import {
  type InferNamespace,
  Method,
  Namespace,
  Protected,
  registerNamespace,
  Schema,
} from 'typeferry/server/decorators'
import { z } from 'zod'
import { MESSAGES_CHANGED, type Message } from '@/common/messages'
import { messagesCollection } from '@/server/db'

const createSchema = z.object({ text: z.string().trim().min(1).max(280) })

@Namespace('messages')
@Protected()
export class MessagesMethods {
  @Method()
  async list(client: ClientNode): Promise<readonly Message[]> {
    return messagesCollection.findByOwner(String(client.userId))
  }

  @Method()
  @Schema(createSchema)
  async create(
    client: ClientNode,
    input: z.infer<typeof createSchema>,
  ): Promise<Message> {
    const ownerId = String(client.userId)
    const message = await messagesCollection.insert(ownerId, input.text)

    // Emit only after the write resolves so subscribers read committed state.
    client.server.channel(ownerId).emit(MESSAGES_CHANGED, { id: message.id })
    return message
  }
}

export type MessageApi = InferNamespace<MessagesMethods, 'messages'>
registerNamespace(MessagesMethods)
```

```tsx
// client/messages-panel.tsx
import { useAuth, useMethod, useRpc } from 'typeferry/react'
import { MESSAGES_CHANGED, type Message } from '@/common/messages'
import type { MessageApi } from '@/server/methods/messages'

export function MessagesPanel({ ownerId }: { ownerId: string }) {
  const rpc = useRpc<MessageApi>()
  const { authenticated } = useAuth()

  const messages = useMethod<MessageApi, 'messages.list'>({
    method: 'messages.list',
    event: MESSAGES_CHANGED,
    channel: ownerId,
    authenticated,
    defaultValue: [],
  })

  async function send(text: string): Promise<void> {
    if (!rpc) return
    await rpc.messages.create({ text })
  }

  if (messages.loading) return <p>Loading…</p>

  return (
    <ul>
      {messages.result.map(m => (
        <li key={m.id}>
          {m.text} ({m.createdAt.toLocaleTimeString()})
        </li>
      ))}
    </ul>
  )
}
```

When a screen needs incremental deltas instead of full query refetch, `useMongoLivePublication` streams an initial snapshot followed by `added`, `changed`, and `removed` operations over the same WebSocket — including bounded sorted windows and automatic resynchronization.

---

## What ships in the box

### RPC, validation, and transport (`typeferry/server`, `typeferry/ejson`)

- **Namespaced RPC & decorators**: `@Namespace`, `@Method`, `@Schema` (Zod), `@Use` middleware, `@Protected` / `@Public`, and `@Cached` / `@NoCache`.
- **Safe caching & admission**: Method result caching is restricted to anonymous calls so authenticated responses never cross principals; per-peer rate limiting groups connections behind proxies; route-specific HTTP body ceilings and opt-in `bodyMode: 'streaming'` reject oversized or unauthorized uploads before buffering.
- **Dual transport on one server**: Hono-backed HTTP RPC (`/__h`) for isolated calls and persistent WebSockets (`/typeferry-ws`) for stateful sessions and subscriptions, with strict origin allowlists.
- **Canonical EJSON**: Lossless wire encoding for `Date`, `Uint8Array` binary payloads, `RegExp`, `NaN` / `±Infinity`, MongoDB `ObjectId`, and custom application codecs.

### Real-time events, Minimongo, and live MongoDB (`typeferry/mongodb`, `typeferry/minimongo`)

- **Scoped pub/sub**: Private channels, rooms, origin exclusion, and opt-in **delivery-time authorization** (`revalidateOnDelivery: true`) that rechecks live permissions before each frame leaves a server instance.
- **Authenticated cluster fan-out**: Optional Redis pub/sub and presence adapter with canonical length-prefixed UTF-8 **HMAC-SHA256 envelope signing**.
- **Native-driver MongoDB extension**: Typed collections, index registration, Zod-to-BSON schema generation, automatic timestamps, and replica-set change-stream observers without hiding the official `mongodb` driver behind an ORM.
- **Live publications & Minimongo**: Authorized live queries (`useMongoLivePublication`) with initial snapshots, ordered window maintenance, and resync, backed on the client by immutable, event-driven in-memory Mongo-style collections (`typeferry/minimongo`).

### Authentication, WorkOS AuthKit BFF, and session resilience (`typeferry/auth`, `typeferry/workos/*`)

- **Core auth building blocks**: JWT verification, session cookies, device User-Agent metadata, and Google OAuth helpers (`typeferry/auth/server/oauth`, `typeferry/auth/client/oauth`).
- **Sleep/wake & multi-tab resilience**: Browser token refresh coordinates across tabs with a single origin-scoped Web Lock, rejects stale or post-logout updates, and recovers healthy WebSockets across laptop sleep or mobile backgrounding without false logouts.
- **Enterprise WorkOS BFF (`typeferry/workos/*`)**:
  - `typeferry/workos/server`: Sealed `HttpOnly` cookie sessions (`wos-session`) — **no JWT ever enters browser JavaScript, `localStorage`, or WebSocket query strings** — plus 3-layer authorization (`@RequireOrg`, `@RequirePermission`, and custom `@Use` resource guards), organization channel isolation, and signature-verified webhook revocation that evicts live sockets immediately.
  - `typeferry/workos/react`: `<WorkOSProvider>`, `useWorkOSSession()`, and `useWorkOSPermissions()`.
  - `typeferry/workos/testing`: `createFakeWorkOS()` deterministic in-process test double with zero `@workos-inc/node` runtime dependency.

### Zero-config toolchain and native iOS (`typeferry`, `typeferry/config`, `typeferry/native`)

```sh
typeferry develop          # Vite client + watched Node server + RPC/WS/OAuth proxy
typeferry test             # unit + integration + real Playwright Chromium browser suites
typeferry build            # production client assets + bundled Node server
typeferry native run ios   # optional Capacitor iOS bridge, doctor, simulator, and logs
```

- **No config sprawl**: Conventional `client/`, `common/`, `server/`, and `test/` directories work out of the box with `@/` root imports and Tailwind CSS v4. Add a typed `typeferry.config.ts` (`defineConfig`) only when overriding ports, proxy routes, build targets, or test timeouts.
- **Optional Capacitor iOS target**: Bundle the same React client for iOS (`typeferry build --target ios`, `typeferry native add|doctor|run ios`) with native session handoff helpers, while ordinary web apps never load Capacitor.

---

## Built for humans and AI coding agents

Most full-stack stacks force humans and AI agents to coordinate four moving parts per feature: route handlers, OpenAPI/GraphQL codegen, client fetchers/WebSocket glue, and bundler/test configs. TypeFerry collapses that surface into one compiler-checked loop:

```text
  common/ schema & types  --->  server/ @Method  --->  client/ & React hooks
            ^                                                    |
            +---- tsc + split unit / integration / browser ------+
                  (no codegen step, no Vite/Vitest config drift)
```

- **Zero codegen drift**: Server TypeScript types flow directly into `Client<Api>`. Agents cannot forget to regenerate a client or hallucinate an endpoint path without failing `tsc --noEmit`.
- **Strict public import map**: Every capability lives at a stable, documented subpath; internal `dist/` paths are unexported.
- **Real-environment split testing**: `*.unit.spec.ts(x)` runs fast pure checks, `*.integration.spec.ts(x)` exercises real MongoDB replica sets and Redis, and `*.browser.spec.tsx` runs in real Chromium via Playwright rather than fragile DOM shims.
- **Dedicated agent documentation**:
  - Building an application with TypeFerry: [`llms.txt`](llms.txt) and [`docs/agents/application-development.md`](docs/agents/application-development.md).
  - Modifying TypeFerry itself: [`docs/agents/README.md`](docs/agents/README.md) and scoped `AGENTS.md` files.

| Subpath | Purpose |
|---|---|
| `typeferry/client` | Framework-independent browser and Node.js RPC/event client |
| `typeferry/server` | Node.js HTTP and WebSocket server runtime |
| `typeferry/server/decorators` | `@Namespace`, `@Method`, `@Schema`, `@Protected`, `@Cached`, `@Use`, `InferNamespace` |
| `typeferry/server/transports` | Node Hono HTTP, WebSocket, and signed Redis cluster transports |
| `typeferry/react` | `ClientProvider`, `useMethod`, `useRemoteEvent`, `useSubscribe`, `useMongoLivePublication`, `useConnectionState` |
| `typeferry/auth` | JWT, session, cookie, and OAuth (`typeferry/auth/server/oauth`, `typeferry/auth/client/oauth`) helpers |
| `typeferry/workos/server` | WorkOS AuthKit sealed-cookie BFF, `@RequireOrg`, `@RequirePermission`, webhook revocation |
| `typeferry/workos/react` | `WorkOSProvider`, `useWorkOSSession`, `useWorkOSPermissions` |
| `typeferry/workos/testing` | Deterministic `createFakeWorkOS` test double |
| `typeferry/mongodb` | Native-driver typed collections, schemas, change streams, and live publications (`typeferry/mongodb/decorators`) |
| `typeferry/minimongo` | Immutable, reactive in-memory Mongo-style document collections |
| `typeferry/ejson` | Extended JSON serialization (`Date`, `Uint8Array`, `RegExp`, non-finite numbers, custom types) |
| `typeferry/native` | Capacitor iOS runtime and native session helpers |
| `typeferry/config` | Typed `defineConfig` for optional `typeferry.config.ts` overrides |
| `typeferry/test` | Vitest-compatible test primitives for `unit`, `integration`, and `browser` suites |

---

## Run the reference application

The [`template/`](template/) directory is a complete standalone, database-agnostic React and Node.js application demonstrating `@Protected()` methods, Zod validation, a replaceable `MessageStore` persistence seam, owner-scoped real-time invalidation, and split unit/integration/browser tests.

Prerequisites: Git and [Mise](https://mise.jdx.dev/). Run from a local clone:

```sh
git clone https://github.com/techstertech/typeferry.git
cd typeferry/template
mise install
mise exec -- npm ci
cp .env.server.example .env.server
mise exec -- npm run develop
```

Follow the [quickstart](docs/getting-started.md) to trace a call end to end and run the template's verification suite.

---

## Built with TypeFerry

- **[BOMShield](https://bomshield.org)** — real-time supply-chain verification built with TypeFerry `v0.21.0`, SQLite WAL live queries, and WorkOS AuthKit BFF ([live TypeFerry report](https://bomshield.org/gh/techstertech/typeferry)).

---

## One wire protocol, polyglot servers, and declarative conformance

When a backend service outgrows Node.js or integrates with existing Go or Python systems, TypeFerry's wire boundary is governed by a language-neutral specification ([`PROTOCOL.md`](PROTOCOL.md)) and verified by [`TFTest IR v1`](docs/conformance/README.md) — a schema-validated suite of declarative JSON unit tables and real-socket loopback HTTP, WebSocket, and Redis protocol scenarios executed identically against every server implementation.

| Implementation | Server | Client | UI adapter | Status |
|---|---|---|---|---|
| [TypeScript (`typeferry-ts/`)](typeferry-ts/README.md) | Node.js | Browser & Node.js | React (+ Capacitor iOS) | Published via [GitHub Releases](https://github.com/techstertech/typeferry/releases) (`v0.21.0`) |
| [Go (`typeferry-go/`)](typeferry-go/README.md) | `net/http` | — | — | Approved public API; local & CI parity + TS-client interop passed; [no release tag](RELEASING.md#go-candidate-review) |
| [Python (`typeferry-py/`)](typeferry-py/README.md) | ASGI / HTTP / WS | — | — | Server parity & conformance passed; publication disabled |

---

## Supply-chain integrity and release verification

TypeFerry distributes versioned TypeScript packages exclusively as immutable GitHub Release tarballs (`typeferry-<version>.tgz`) rather than public npm uploads. Every release run executes StepSecurity Harden-Runner, install-script allowlisting, `npm audit`, full unit/integration/browser and consumer-tarball gates, and signs both **SLSA v1 build provenance** (including an offline `.intoto.jsonl` Sigstore bundle) and an **SPDX SBOM** attestation.

Verify any downloaded release archive with the GitHub CLI:

```sh
gh attestation verify typeferry-0.21.0.tgz --repo techstertech/typeferry
gh attestation verify typeferry-0.21.0.tgz \
  --repo techstertech/typeferry \
  --predicate-type https://spdx.dev/Document
```

Live dependency, advisory, and SLSA provenance status is tracked on [BOMShield](https://bomshield.org/gh/techstertech/typeferry) ([Markdown brief for AI agents](https://bomshield.org/api/agent/gh/techstertech/typeferry.md)).

See [`RELEASING.md`](RELEASING.md) for checksums, offline bundle verification, and release history.

---

## Documentation

- **Getting started & workflow**: [Quickstart](docs/getting-started.md) · [Application framework](docs/typescript/application-framework.md) · [Deployment](docs/typescript/deployment.md) · [Documentation home](docs/README.md)
- **Core runtime & UI**: [Server and RPC](docs/typescript/server-rpc.md) · [Client](docs/typescript/client.md) · [React integration](docs/typescript/react.md) · [Events and channels](docs/typescript/events-and-channels.md) · [EJSON](docs/typescript/ejson.md)
- **Auth & data**: [Authentication](docs/typescript/authentication.md) · [WorkOS AuthKit & RBAC](docs/typescript/workos.md) · [MongoDB extension](docs/typescript/mongodb.md) · [SQLite live queries](docs/typescript/sqlite.md) · [Local document collections (Minimongo)](docs/typescript/minimongo.md)
- **Mobile**: [iOS applications](docs/typescript/ios-applications.md) · [Native authentication](docs/typescript/native-authentication.md)
- **Protocol & polyglot servers**: [Wire protocol (`PROTOCOL.md`)](PROTOCOL.md) · [Declarative conformance (`TFTest IR v1`)](docs/conformance/README.md) · [Go server](typeferry-go/README.md) · [Python server](typeferry-py/README.md)
- **Security**: [Security policy](SECURITY.md) · [Threat model](docs/security/threat-model.md) · [Security assurance matrix](docs/security/assurance-matrix.md) · [Audit readiness](docs/security/audit-readiness.md) · [DAST harness runbook](docs/runbooks/security-dast-harness.md)
- **AI agents**: [Consumer application guide](docs/agents/application-development.md) · [`llms.txt`](llms.txt) · [Maintainer router](docs/agents/README.md)

## Repository layout

```text
typeferry-ts/      TypeScript application framework, client, React, WorkOS, MongoDB, and Node.js server
typeferry-go/      Go server implementation (EJSON, runtime, net/http, WebSocket, Redis, auth)
typeferry-py/      Python server implementation
template/          Standalone React, Node.js, and MongoDB reference application
docs/              Guides, architecture maps, operational runbooks, and TFTest IR v1 conformance specs
PROTOCOL.md        Normative cross-language wire protocol
RELEASING.md       Release history, SHA-256 digests, and SLSA/SBOM verification instructions
```

## Contributing and license

Start with the [maintainer and agent task router](docs/agents/README.md), then read the nearest `AGENTS.md` in the directory you are modifying. Wire-visible changes must update [`PROTOCOL.md`](PROTOCOL.md), affected language implementations, and shared [`docs/conformance/`](docs/conformance/README.md) fixtures together.

TypeFerry is licensed under the [MIT License](LICENSE).
