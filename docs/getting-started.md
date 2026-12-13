# Getting Started

Run the React and Node.js [template](../template/README.md) and send a message
between two tabs. The server stores messages in memory. You do not need a
database or a Docker container.

## Prerequisites

- Git
- [Mise](https://mise.jdx.dev/)

The template pins its runtime in `template/.mise.toml` and uses its own npm project. Run all commands in this guide from `template/` unless stated otherwise.

## 1. Clone and install

```sh
git clone https://github.com/techstertech/typeferry.git
cd typeferry/template
mise install
mise exec -- npm ci
```

The [template lockfile](../template/package-lock.json) pins the TypeFerry
`v0.28.0` archive and its integrity digest. Keep this version for the walkthrough.
For newer features, check the [TypeScript release](../RELEASING.md).

## 2. Configure development values

```sh
cp .env.server.example .env.server
```

All tabs use the same sample identity. Restarting the server clears all messages.
Replace the sample token and in-memory store before deployment.

## 3. Run the application

```sh
mise exec -- npm run develop
```

Open <http://localhost:8000> in two tabs. Wait for **Connected** in each tab.
Enter a message in the first tab and select **Send**. Look for the message
in the second tab without reloading.

The Node.js server listens on port 8002 by default. It exposes

- TypeFerry HTTP RPC at `/__h`.
- TypeFerry WebSocket transport at `/typeferry-ws`.
- Health status at `/healthz`.

Use the ports printed by the development process. The zero-config defaults are
owned by the installed TypeFerry package.
See the [application framework guide](typescript/application-framework.md) for
the complete command contract and optional configuration.

## 4. Trace a remote procedure call (RPC)

1. After authentication, [the React client](../template/client/app.tsx) calls `client.m.messages.list()` and subscribes to `messages:changed` with `useRemoteEvent`.
2. [The server](../template/server/methods/messages.ts) registers `MessagesMethods` under the `messages` namespace.
3. TypeFerry dispatches `messages.list` with an authenticated `ClientNode`.
4. The method returns EJSON-compatible data to the component.
5. Mutations emit `messages:changed` on the owner's channel; `useRemoteEvent` refetches authoritative state.

The pinned template uses `client.m`. Use `client.rpc` in new code targeting
TypeFerry 0.38.0.

Read [server and RPC](typescript/server-rpc.md) and [React integration](typescript/react.md) to build the same flow in your application.

## 5. Verify the template

Stop the development process with Ctrl+C. Install Chromium for the browser tests.

```sh
mise exec -- npm run format:check
mise exec -- npm run lint
mise exec -- npm run typecheck
mise exec -- npx playwright install chromium
mise exec -- npm test
mise exec -- npm run build
```

On Linux, Playwright may also require system libraries for Chromium.

## Next steps

- [Understand the application framework](typescript/application-framework.md)
- [Configure the TypeScript client](typescript/client.md)
- [Define RPC methods](typescript/server-rpc.md)
- [Replace sample authentication](typescript/authentication.md)
- [Understand event invalidation](typescript/events-and-channels.md)
- [Prepare deployment](typescript/deployment.md)

For Python or Go servers, continue with the [Python guide](../typeferry-py/README.md) or [Go guide](../typeferry-go/README.md).
