# typeferry

> **Reference application & AI agent guide:** Start from the official application template at [`template/` (`v0.35.0`)](https://github.com/techstertech/typeferry/tree/v0.35.0/template) when creating or modifying a consumer app. After installing, read the bundled offline guide at `node_modules/typeferry/dist/AGENTS.md` or run `npx typeferry --help`.

The TypeScript implementation of TypeFerry provides the reference Node.js server, browser/Node client, React hooks, authentication helpers, EJSON, and an optional MongoDB extension.

Install the verified TypeScript release tarball from GitHub Releases with `npm install https://github.com/techstertech/typeferry/releases/download/v0.35.0/typeferry-0.35.0.tgz`. Repository contributors can use the local [`template/`](../template/) workflow described in the [quickstart](../docs/getting-started.md).

AI coding agents building consumer applications should begin with the
[agent application guide](https://github.com/techstertech/typeferry/blob/main/docs/agents/application-development.md).
It defines the supported project structure, public imports, package-owned
commands, optional configuration, safety boundaries, and completion checks.

## Runtime requirements

- Node.js `24.19.0`
- npm `11.17.0`
- Node.js for the server runtime
- A browser or WebSocket-capable JavaScript runtime for clients

## Public entry points

| Import | Purpose |
|---|---|
| `typeferry/server` | Server, methods, events, channels, and runtime types |
| `typeferry/server/decorators` | Namespace and method decorators |
| `typeferry/server/transports` | Node HTTP, WebSocket, and Redis transports |
| `typeferry/client` | Core client and connection APIs |
| `typeferry/react` | React provider and hooks |
| `typeferry/auth` | Shared auth, token, session, and cookie helpers |
| `typeferry/auth/client` | Browser/native session admission, coalesced recovery, and token refresh helpers |
| `typeferry/auth/server` | Server WebSocket authenticator, native PKCE & AASA routes, JWT, session, and cookie helpers |
| `typeferry/auth/server/webauthn` | Server WebAuthn RP config, credential schemas, and store-injected ceremony handlers |
| `typeferry/auth/server/oauth` | Server OAuth providers |
| `typeferry/auth/client/oauth` | Client OAuth helpers |
| `typeferry/native` | Lazy iOS Capacitor bridge, platform helpers, and unified Web + iOS passkey API |
| `typeferry/ejson` | Extended JSON namespace |
| `typeferry/minimongo` | Immutable, event-driven local document collections |
| `typeferry/mongodb` | Native-driver MongoDB extension |
| `typeferry/mongodb/decorators` | MongoDB collection decorators |
| `typeferry/sqlite` | Browser-safe SQLite live publication descriptors and client view |
| `typeferry/sqlite/server` | `node:sqlite` runtime, transactions, and live SQL publications |
| `typeferry/sqlite/react` | React `useSqliteLivePublication` hook |
| `typeferry/config` | Optional typed application configuration |
| `typeferry/eslint` | Default ESLint flat config and `defineEslintConfig` helper |
| `typeferry/prettier` | Default Prettier config and `definePrettierConfig` helper |
| `typeferry/test` | Unstable mirror of the installed Vitest API plus browser test helpers |
| `typeferry/test/browser` | Browser-safe iframe coordinate and animation-frame input helpers |
| `typeferry/test/server` | Server method callers, HTTP RPC helpers, and MongoDB integration harness |
| `typeferry/application/audit` | Programmatic Node.js runtime and `npm audit` security checks |
| `typeferry/application/package-runtime` | Standalone runtime dependency closure extractor |

Applications should import these compiled package exports. Do not alias or import TypeFerry source files from application code.

## Application commands

Applications using the conventional root-level `client/`, `common/`,
`server/`, and `test/` directories need no TypeFerry configuration:

```json
{
  "scripts": {
    "prepare": "typeferry hooks install",
    "develop": "typeferry develop",
    "build": "typeferry build",
    "lint": "typeferry lint",
    "format": "typeferry format",
    "format:check": "typeferry format --check",
    "test": "typeferry test",
    "audit": "typeferry audit",
    "smoke:client-bundle": "typeferry smoke client"
  }
}
```

`typeferry lint` and `typeferry format` run zero-config by default and defer to
local `eslint.config.*` / Prettier config files when present (extendable via
`typeferry/eslint` and `typeferry/prettier`). `typeferry hooks install` and
`typeferry pre-commit` manage Git hooks (`pre-commit`, `post-commit`, `pre-push`)
declaratively through `typeferry.config.ts`. `typeferry package-runtime` copies
configured runtime server dependencies into an isolated directory for container
builds.

`typeferry test unit`, `typeferry test integration`, and
`typeferry test browser` select one project. Add `--watch` for watch mode.
Tests can import Vitest through `typeferry/test`:

```ts
import { describe, expect, it } from 'typeferry/test'
```

That entry point mirrors TypeFerry's installed Vitest release. Individual
mirrored exports follow Vitest and do not carry independent TypeFerry
compatibility guarantees.

Add `typeferry.config.ts` only when overriding supported high-level defaults:

```ts
import { defineConfig } from 'typeferry/config'

export default defineConfig({
  development: {
    clientPort: 8000,
    serverPort: 8002,
  },
  build: {
    server: {
      external: ['sharp'],
    },
  },
})
```

Server dependencies are bundled by default. Configured externals must be direct
application `dependencies`, and the application must ship them in its
production runtime installation.

See the full
[application framework guide](https://github.com/techstertech/typeferry/blob/main/docs/typescript/application-framework.md)
for command behavior, test discovery, every configuration field, migration,
ownership boundaries, upgrades, and troubleshooting.

## Define and serve a typed method

```ts
import { Server } from 'typeferry/server'
import type { ClientNode } from 'typeferry/server'
import {
  type InferNamespace,
  Method,
  Namespace,
  registerNamespace,
  Schema,
} from 'typeferry/server/decorators'
import { z } from 'zod'

const greetingSchema = z.object({
  name: z.string().trim().min(1),
})

type GreetingInput = z.infer<typeof greetingSchema>

@Namespace('greeting')
export class GreetingMethods {
  @Method()
  @Schema(greetingSchema)
  async hello(
    _client: ClientNode,
    input: GreetingInput,
  ): Promise<string> {
    return `Hello, ${input.name}!`
  }
}

export type GreetingApi = InferNamespace<GreetingMethods, 'greeting'>

const server = new Server({ host: '127.0.0.1', port: 8002 })
registerNamespace(GreetingMethods)
await server.isReady()
```

Clients can call the method as `client.rpc.greeting.hello({ name: 'Ada' })` or `client.call('greeting.hello', { name: 'Ada' })` when parameterized with `GreetingApi` (`client.m` remains as a deprecated alias). The decorators turn the class method into an HTTP and WebSocket RPC endpoint, while `@Schema()` validates network input at runtime. The `Server` constructor installs both transports; call `server.close()` during graceful shutdown.

### Origin admission

Omitting `origins` permits any origin. A configured list admits exact matches;
an empty list admits no named origins. Missing or mismatching origins receive
HTTP 403 before RPC decoding, authentication, or rate consumption. WebSocket
upgrades use the same policy.

Trusted non-browser integrations can explicitly admit missing headers for each
transport independently:

```ts
const server = new Server({
  origins: ['https://app.example'],
  allowOriginless: true, // HTTP RPC only
  ws: { allowOriginless: true }, // WebSocket only
})
```

Both options default to false. Neither option admits a mismatching named origin.
Application health and static routes retain their own admission policies.
When HTTP rate limiting is enabled, RPC responses include `RateLimit-Limit`,
`RateLimit-Remaining`, and rounded-up relative `RateLimit-Reset` seconds.

### Authentication identities

Return `false` to reject an identity. Successful context objects may omit
`user._id`. Only contexts with a user ID enter the user delivery index.
Changing or clearing an identity retires its previous index membership,
including deauthentication and `rpc:logout`.

`InMemorySessionManager` generates session IDs, token-family IDs, and refresh
tokens with Node's cryptographic UUID generator. UUID shape and session APIs
remain unchanged. When upgrading an application that used the earlier generator,
restart its application instances with the fixed build to discard their in-memory
refresh sessions. Require users to sign in again. Access-token expiry alone does
not invalidate an existing refresh token.

HTTP quotas, request tracking, and device IPs use the connection peer. The Node
adapter does not promote `X-Forwarded-For` to an authenticated client address.
Clients behind one proxy share its peer quota. Configure client-specific limits
at the trusted proxy when that deployment needs them.

## Development

Run commands from `typeferry-ts/`:

The package and all of its tests share the strict compiler contract in
`tsconfig.json`; `tsconfig.build.json` only selects production inputs and emit
settings.

```sh
npm ci
npm run lint
npm run typecheck
npm test
npm run build
npm pack --dry-run
```

## Guides

Start at the [documentation home](../docs/README.md) or jump to the [application framework](../docs/typescript/application-framework.md), [server and RPC](../docs/typescript/server-rpc.md), [client](../docs/typescript/client.md), [React](../docs/typescript/react.md), [authentication](../docs/typescript/authentication.md), [events and channels](../docs/typescript/events-and-channels.md), [MongoDB](../docs/typescript/mongodb.md), [EJSON](../docs/typescript/ejson.md), or [deployment](../docs/typescript/deployment.md).
