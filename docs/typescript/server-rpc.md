# TypeScript Server and RPC

TypeFerry's TypeScript server runs on Node.js and exposes the same registered methods over HTTP and WebSocket. Import only from the package's public server entry points.

## Define a public method

Install Zod as a direct application dependency. Define the input once and use
the schema for both network validation and TypeScript inference.

```ts
// server/methods/greeting.ts
import type { ClientNode } from 'typeferry/server'
import {
  type InferNamespace,
  Method,
  Namespace,
  Schema,
  registerNamespace,
} from 'typeferry/server/decorators'
import { z } from 'zod'

const greetingInput = z.object({ name: z.string().trim().min(1).max(80) })

@Namespace('greeting')
class GreetingMethods {
  @Method()
  @Schema(greetingInput)
  async hello(_client: ClientNode, input: z.infer<typeof greetingInput>): Promise<string> {
    return `Hello, ${input.name}`
  }
}

export type GreetingApi = InferNamespace<GreetingMethods, 'greeting'>

export function registerGreetingMethods(): void {
  registerNamespace(GreetingMethods)
}
```

`InferNamespace` includes methods that take a `ClientNode` first and return
a promise. Keep the type prefix identical to the namespace. Import only the
type in the [client](client.md#call-a-method) or [React component](react.md#fetch-method-state).

## Start the server

Construct the server before registering methods. Use `listen: false` to finish
registration and any asynchronous setup before accepting requests.

```ts
// server/index.ts
import { Server } from 'typeferry/server'
import { registerGreetingMethods } from './methods/greeting'

const server = new Server({
  host: '127.0.0.1',
  port: 8002,
  listen: false,
  healthPath: '/api/health',
  slowMethodThresholdMs: 1000,
})

async function start(): Promise<void> {
  registerGreetingMethods()
  await server.start()
  server.installSignalHandlers({ timeoutMs: 30_000 })
}

void start().catch(async (error: unknown) => {
  console.error(error)
  process.exitCode = 1
  await server.close()
})
```

The server owns its Hono application and Node HTTP listener. With automatic
listening enabled, wait for `server.isReady()`. Register resource cleanup with
`server.registerShutdownHook('database', disconnectDatabase)` if the application
owns a database. For manual shutdown, await `server.shutdown()` or `server.close()`.

## Middleware and access control

Mount Hono authentication/context middleware and error mapping via typed helpers:

- `server.httpMiddleware.auth` / `server.httpMiddleware.context` (or `createServerHttpMiddleware(() => server)`)
- `createErrorHandler({ mapError, onError })`

The client calls this method as `greeting.hello`. Decorators also support middleware, schemas, caching, and `@Sensitive()` telemetry redaction (hiding parameters, results, and errors on `METHOD_EXECUTION` and `METHOD_ERROR` events).

Execute registered methods in-process (for example in server tools or tests) via `await server.invoke(method, params, { context, authenticated, serialize })`, customize rate-limit bypasses with `rateLimit.shouldBypass`, and close targeted sockets via `server.disconnectClients(predicate, code, reason)`.

`@Protected()` requires configured authentication; it is not a substitute for authorization inside a method. Validate that the authenticated principal may access the requested resource.

## Errors, validation, and caching

- Throw only intentionally public errors when details may cross the wire; log internal failures on the server.
- Attach a schema when runtime input validation is required. TypeScript types alone do not validate network input.
- Cache only reads whose key captures every identity and input dimension that affects the result.
- Use HTTP for isolated calls and WebSocket for connection-aware behavior. The method contract remains the same.

The runnable implementation is in [`template/server`](../../template/server/). See [authentication](authentication.md), [events and channels](events-and-channels.md), and the normative [protocol](../../PROTOCOL.md).
