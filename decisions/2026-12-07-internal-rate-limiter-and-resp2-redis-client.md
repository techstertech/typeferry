---
status: accepted
project: typeferry
project-root: /Users/leonardo/Repositories/typeferry
created: 2026-12-07
updated: 2026-12-07
supersedes:
superseded-by:
related-specs:
  - specs/2026-12-07-runtime-dependency-replacement.md
implementation:
  commits: [06dcda0, 403fe56, dbd9f59]
  pull-request:
---

# Internal rate limiter and RESP2 Redis client

## Context

Under [specs/2026-12-07-runtime-dependency-replacement.md](../specs/2026-12-07-runtime-dependency-replacement.md), TypeFerry replaces `limiter` and `redis` with internal implementations to reduce runtime dependencies and server bundle footprint:

1. `ClientNode.limiter` exposed `RateLimiter` from `limiter`, even though `typeferry-ts` only calls `tryRemoveTokens(1)` during WebSocket RPC dispatch (`src/server/transports/ws-shared.ts`).
2. `RedisTransportOptions` extended `RedisClientOptions` from `redis` and `RedisTransport.pub` / `RedisTransport.sub` exposed `ReturnType<typeof createClient>`, pulling 10 packages (including six unused Redis module packages) and 283.7 KB minified (67.7 KB gzipped) of client machinery for seven core RESP2 commands (`PUBLISH`, `PSUBSCRIBE`, `DEL`, `SREM`, `SMEMBERS`, `SCARD`, `QUIT`).

## Decision

1. Replace `limiter` (`RateLimiter`) with a TypeFerry-owned `TokenBucketRateLimiter` class (`typeferry-ts/src/server/token-bucket.ts`) preserving `{ tokensPerInterval, interval }` construction and `tryRemoveTokens(count: number): boolean`, and update `ClientNode.limiter` (`typeferry-ts/src/server/client-node.ts`) to type `TokenBucketRateLimiter | null | undefined`.
2. Replace `redis` (`RedisClientOptions` / `createClient`) with a TypeFerry-owned RESP2 client over `node:net` and `node:tls` (`typeferry-ts/src/server/transports/resp2-client.ts`), and update `RedisTransportOptions` and `RedisTransport.pub` / `RedisTransport.sub` (`typeferry-ts/src/server/transports/redis-transport.ts`) to expose `Resp2ClientOptions` and `Resp2RedisClient`.
3. Keep `src/workos/server/redis-stores.ts` untouched as a structural consumer-client interface (`WorkOSRedisLike`), while preserving `normalizeRedisUrl` for `redis://`, `rediss://`, `valkey://`, and `valkeys://`.

## Rejected alternatives

- **Retaining `limiter` on `ClientNode.limiter`**: Keeps two unnecessary runtime packages (`limiter`, `just-performance`) and locks the public type to an external package for a single synchronous token-bucket check.
- **Swapping `redis` to `@redis/client` only**: Drops the six unused Redis module packages (71.8 KB min), but leaves four runtime packages and ~212 KB min of unused command/parser code in server bundles.

## Rationale

Owning both contracts directly eliminates 12 runtime packages (2 from `limiter`, 10 from `redis`) and ~287 KB minified of server code while keeping TypeFerry's rate-limit, Valkey URL, HMAC envelope, and cluster pub/sub behavior identical across unit, integration, and cross-language conformance suites.

## Consequences

- `ClientNode.limiter` no longer carries `limiter`-specific members beyond `tryRemoveTokens(count: number): boolean` (and configuration/state properties on `TokenBucketRateLimiter`).
- Consumers accessing `node-redis`-specific client options or commands on `Server` `redis` options or `server.redisTransport.pub` / `sub` must migrate to `Resp2ClientOptions` / `Resp2RedisClient` (`url`, `username`, `password`, `database`, `socket`, `publish`, `pSubscribe`, `del`, `sRem`, `sMembers`, `sCard`, `keys`, `get`, `set`, `getDel`, `eval`, `quit`), and release notes for the target minor release must document this type change.
