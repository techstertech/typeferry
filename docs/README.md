# TypeFerry Documentation

New to TypeFerry? [Run the message app](getting-started.md), then follow a message
from the [React component](../template/client/app.tsx) to the [server method](../template/server/methods/messages.ts).

Already have an app? [Install the TypeScript package](../typeferry-ts/README.md)
from [GitHub Releases](https://github.com/techstertech/typeferry/releases).
Check [release status and verification](../RELEASING.md) before upgrading.

## Choose a starting point

- [Explore the example project](../template/README.md)
- [Install the TypeFerry skill](agents/application-development.md#install-the-optional-skill) or [read the application guide](agents/application-development.md)
- [Read the wire protocol specification](../PROTOCOL.md)
- [Compare implementation architecture](architecture/overview.md)

## TypeScript

| Goal | Guide |
|---|---|
| Understand the package and local setup | [`typeferry-ts/README.md`](../typeferry-ts/README.md) |
| Develop, build, test, configure, or migrate an application | [Application framework](typescript/application-framework.md) |
| Create a server and RPC methods | [Server and RPC](typescript/server-rpc.md) |
| Serve private byte ranges and SSRF-safe HTTP fetches | [Server HTTP utilities](typescript/server-http.md) |
| Use the browser or Node client | [Client](typescript/client.md) |
| Cache reads offline and apply optimistic mutations | [Client local-first sync](typescript/client.md#local-first-sync-and-optimistic-mutations) |
| Bind TypeFerry to React | [React](typescript/react.md) |
| Add authentication and sessions | [Authentication](typescript/authentication.md) |
| Integrate WorkOS AuthKit, RBAC, and webhook revocation | [WorkOS](typescript/workos.md) |
| Publish and consume events | [Events and channels](typescript/events-and-channels.md) |
| Use typed MongoDB collections and live invalidation | [MongoDB](typescript/mongodb.md) |
| Build persistent real-time local apps with `node:sqlite` | [SQLite](typescript/sqlite.md) |
| Serialize extended values | [EJSON](typescript/ejson.md) |
| Query and observe in-memory application data | [Local document collections](typescript/minimongo.md) |
| Package and run an existing React client on iOS | [iOS applications](typescript/ios-applications.md) |
| Authenticate native iOS sessions safely | [Native authentication](typescript/native-authentication.md) |
| Build and deploy a Node.js application | [Deployment](typescript/deployment.md) |

## Python

The Python implementation is a server library with EJSON, protocol messages, methods, decorators, HTTP/WebSocket/Redis transports, auth, and conformance support. It does not provide a browser client.

- [Python server development](../typeferry-py/README.md)
- [Python runtime architecture](architecture/python-runtime.md)

## Go

The Go implementation provides typed methods and events, HTTP and WebSocket
transports, and optional Redis and authentication adapters. Its public API is
approved and its parity checks passed. It has no release tag.

- [Go server development](../typeferry-go/README.md)

## Protocol and conformance

- [Wire protocol](../PROTOCOL.md)
- [Shared conformance fixtures](conformance/README.md)
- [Protocol change runbook](runbooks/protocol-changes.md)
- [Conformance failure diagnosis](runbooks/diagnose-conformance-failure.md)

## Contributor and maintainer documentation

- [Security reporting](../SECURITY.md) and [audit scope](security/audit-readiness.md)
- [Agent/contributor task router](agents/README.md)
- [Architecture overview](architecture/overview.md)
- [Release verification](runbooks/release-verification.md)
- [Dependency updates](runbooks/update-dependency.md)
- [Current release status](../RELEASING.md)
- [TypeScript method call benchmarks & CPU profiling](benchmarks/README.md)

Documents under `plans/` are historical and non-normative. Accepted decisions live under [`decisions/`](../decisions/), and task specifications live under [`specs/`](../specs/).

AI tools may use the repository-root [`llms.txt`](../llms.txt) as a compact
navigation index. It does not replace the linked documentation or define
crawler access policy.
