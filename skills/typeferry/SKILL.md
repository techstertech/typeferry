---
name: typeferry
description: Build, debug or test applications using TypeFerry public APIs. Use for consumer code, not maintenance of the TypeFerry repository.
---

# TypeFerry applications

Identify the affected package, installed version, imports and nearest tests.
Use the application's existing scripts and conventions. Check installed
exports and declarations before using a feature. Keep server runtime code
out of browser bundles.

Open only the reference for the requested change. Add another only when the
change crosses that boundary. An installed dependency alone is insufficient.
For example, a React loading indicator needs only the React reference.

- [Project setup, CLI or builds](references/app.md)
- [TypeScript server methods](references/rpc.md)
- [Core client calls](references/client.md)
- [React components and hooks](references/react.md)
- [Events and channels](references/events.md)
- [Sessions and authentication](references/auth.md)
- [WorkOS organization access](references/workos.md)
- [MongoDB collections](references/mongodb.md)
- [SQLite publications](references/sqlite.md)
- [Local in-memory collections](references/minimongo.md)
- [Extended JSON values](references/ejson.md)
- [Capacitor iOS](references/ios.md)
- [Offline access](references/offline.md)
- [Service workers](references/pwa.md)
- [TypeScript test projects](references/tests.md)
- [Python server](references/python.md)
- [Go server](references/go.md)

Start with a focused check. Run affected tests and type checks. Report
skipped checks. For unresolved version-specific questions, consult only the
relevant section of the installed guide or the matching release documentation.
