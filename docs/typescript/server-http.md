# Server HTTP utilities (`typeferry/server/http`)

`typeferry/server/http` provides TypeScript-only Node.js HTTP utilities for
private byte-range streaming, RFC 5987 download headers, conditional entity-tag
evaluation, and SSRF-safe DNS-pinned outbound fetching. These helpers sit above
TypeFerry's RPC wire protocol and are scoped exclusively to `typeferry-ts`
(`Node.js >= 24.19.0`).

> Do not import `typeferry/server/http` in browser, React, PWA, or offline
> modules.

## Private byte-range responses

Use `parseHttpByteRange`, `buildContentDisposition`, `evaluateConditionalHeaders`,
`resolvePrivateRangeHeaders`, and `createPrivateRangeResponse` to serve private
media or downloads consistently:

```ts
import {
  createPrivateRangeResponse,
  resolvePrivateRangeHeaders,
} from 'typeferry/server/http'

const plan = resolvePrivateRangeHeaders({
  method: request.method,
  sizeBytes: metadata.size,
  contentType: 'audio/mp4',
  rangeHeader: request.headers.get('range') ?? undefined,
  ifRangeHeader: request.headers.get('if-range') ?? undefined,
  ifMatchHeader: request.headers.get('if-match') ?? undefined,
  ifNoneMatchHeader: request.headers.get('if-none-match') ?? undefined,
  etag: metadata.etag,
  filename: 'lesson.m4b',
  disposition: 'inline',
})

if (plan.kind === 'immediate') {
  return createPrivateRangeResponse(plan)
}

const body = await openReadableSlice(plan.storageRange)
return createPrivateRangeResponse(plan, body)
```

`resolvePrivateRangeHeaders` sets `Accept-Ranges: bytes`,
`Cache-Control: private, no-store, no-transform`, and
`X-Content-Type-Options: nosniff` by default, returns immediate `304`/`412`/`416`
or `HEAD` `200` plans without opening storage streams, and falls back to `200`
when `If-Range` does not match `etag`.

## SSRF-safe pinned outbound fetch

Use `fetchPinnedResource`, `isPublicNetworkAddress`, and `createPinnedLookup`
when fetching user-supplied HTTP/HTTPS URLs:

```ts
import { fetchPinnedResource } from 'typeferry/server/http'

const resource = await fetchPinnedResource(targetUrl, {
  maxBytes: 256 * 1024,
  timeoutMs: 5_000,
  truncateOnLimit: true,
  shouldAbortBody: ({ contentType }) =>
    Boolean(contentType) && !contentType.startsWith('text/html'),
})
```

`fetchPinnedResource`:

- Validates `http:` / `https:` URLs and resolves DNS with `{ all: true, verbatim: true }`.
- Rejects non-public IPv4 ranges and non-public IPv6 ranges (including loopback,
  ULA, link-local, documentation, NAT64, Teredo, 6to4, and dotted or
  hex-canonicalized IPv4-mapped IPv6 addresses) on the initial request and every
  `3xx` redirect hop before connecting.
- Pins socket lookups to the validated addresses with `autoSelectFamily: true`
  and preserves TLS SNI for HTTPS domain hosts.
- Decompresses `gzip`, `deflate`, and `br` responses while enforcing `maxBytes`
  on decompressed bytes.
