<p align="center">
  <img
    src="docs/assets/typeferry-banner.webp"
    alt="TypeFerry carries typed real-time data from a server across a bridge to web, component, and mobile clients"
  >
</p>

# TypeFerry

[![Release](https://img.shields.io/github/v/release/techstertech/typeferry)](https://github.com/techstertech/typeferry/releases)

**Call server methods from TypeScript and get live updates when data changes.**

TypeFerry connects a browser or Node.js client to a server. With a TypeScript
server, your editor knows each method's arguments and return type. You can
change a method and check its callers without generating client code.

[Try the example](#try-the-example) · [Browse the guides](docs/README.md) · [Install the agent skill](docs/agents/application-development.md#install-the-optional-skill)

## Try the example

The example is a React message list with a Node.js server. You need Git and
[mise](https://mise.jdx.dev/). The server stores messages in memory, so you
can try it without setting up a database.

```sh
git clone https://github.com/techstertech/typeferry.git
cd typeferry/template
mise install
export PATH="$(dirname "$(mise which node)"):$PATH"
npm ci
cp .env.server.example .env.server
npm run develop
```

Open the client URL in two tabs. Wait for **Connected**. Enter a message in
the first tab and select **Send**. The message should appear in both tabs
without a page reload.

Both tabs use the same development account. Restarting the server clears
the messages. Replace the sample credentials and storage before deployment.

See [Getting started](docs/getting-started.md) for setup and verification.
For an existing project, follow the [package installation guide](typeferry-ts/README.md).
The template lockfile records the exact release and integrity digest.

## How a message reaches both tabs

The [React component](template/client/app.tsx) calls a server method when
you submit the form. This is a remote procedure call (RPC).

```ts
await client.rpc.messages.create({ text: nextText })
```

The [server](template/server/methods/messages.ts) defines the method and
exports its TypeScript contract. The client imports only the type.

```ts
export type MessageApi = InferNamespace<MessagesMethods, 'messages'>
```

TypeScript checks the call while you write it. On the server, Zod checks
the incoming text at runtime. The server gets the owner from the signed-in
session and saves the message before notifying that owner's tabs.

```text
First tab  -->  messages.create  -->  save message
                                           |
                                    messages:changed
                                           |
Both tabs  <--  messages.list    <--  refresh the list
```

The event tells each tab when to refresh. The server still decides which
messages each user can read.

## Build your own application

| I want to… | Start here |
| --- | --- |
| Add a typed method | [Server methods](docs/typescript/server-rpc.md) |
| Call a method from my app | [Core client](docs/typescript/client.md) or [React](docs/typescript/react.md) |
| Send live updates | [Events and channels](docs/typescript/events-and-channels.md) |
| Sign users in | [Authentication](docs/typescript/authentication.md) |
| Run tests or build the app | [Application commands](docs/typescript/application-framework.md) |

The [documentation index](docs/README.md) covers storage, iOS, deployment
and other optional features. Choose the guides that match your application.

## Other server languages

The [Python](typeferry-py/README.md) and [Go](typeferry-go/README.md) servers
implement the same [wire protocol](PROTOCOL.md). Both are available from
source. TypeScript is the only implementation with published releases.

## Project information

- [Releases and package verification](RELEASING.md)
- [Report a security issue privately](SECURITY.md)
- [Contribute to TypeFerry](docs/agents/README.md)
- [MIT license](LICENSE)
