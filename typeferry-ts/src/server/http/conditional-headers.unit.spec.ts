import { describe, expect, it } from 'vitest'

import { evaluateConditionalHeaders } from './conditional-headers'

describe('evaluateConditionalHeaders', () => {
  const etag = '"sha256-abc123"'

  it('returns null when conditional headers are absent or satisfied', () => {
    expect(evaluateConditionalHeaders({}, etag)).toBeNull()
    expect(evaluateConditionalHeaders({ ifMatch: etag }, etag)).toBeNull()
    expect(evaluateConditionalHeaders({ ifMatch: '*' }, etag)).toBeNull()
    expect(
      evaluateConditionalHeaders({ ifNoneMatch: '"sha256-other"' }, etag),
    ).toBeNull()
  })

  it('returns 412 when If-Match mismatches or exceeds maxHeaderBytes', () => {
    expect(
      evaluateConditionalHeaders({ ifMatch: '"sha256-other"' }, etag),
    ).toBe(412)
    expect(evaluateConditionalHeaders({ ifMatch: `W/${etag}` }, etag)).toBe(412)
    expect(
      evaluateConditionalHeaders(
        { ifMatch: `"${'a'.repeat(64)}"` },
        etag,
        { maxHeaderBytes: 16 },
      ),
    ).toBe(412)
  })

  it('returns 304 on weak If-None-Match match and ignores oversized If-None-Match', () => {
    expect(evaluateConditionalHeaders({ ifNoneMatch: etag }, etag)).toBe(304)
    expect(evaluateConditionalHeaders({ ifNoneMatch: `W/${etag}` }, etag)).toBe(
      304,
    )
    expect(
      evaluateConditionalHeaders(
        { ifNoneMatch: `"other", W/${etag}` },
        etag,
      ),
    ).toBe(304)
    expect(evaluateConditionalHeaders({ ifNoneMatch: '*' }, etag)).toBe(304)
    expect(
      evaluateConditionalHeaders({ ifNoneMatch: etag }, etag, {
        maxHeaderBytes: 4,
      }),
    ).toBeNull()
  })

  it('enforces RFC 9110 strong/weak comparisons and returns 412 for non-safe If-None-Match', () => {
    const weakEtag = `W/${etag}`
    // Strong comparison rejects weak entity tags on either side.
    expect(evaluateConditionalHeaders({ ifMatch: etag }, weakEtag)).toBe(412)
    expect(evaluateConditionalHeaders({ ifMatch: weakEtag }, weakEtag)).toBe(412)
    // Weak comparison strips W/ from both stored ETag and client token.
    expect(evaluateConditionalHeaders({ ifNoneMatch: etag }, weakEtag)).toBe(304)
    expect(
      evaluateConditionalHeaders({ ifNoneMatch: weakEtag }, weakEtag),
    ).toBe(304)
    // Non-GET/HEAD If-None-Match match yields 412 instead of 304.
    expect(
      evaluateConditionalHeaders({ ifNoneMatch: etag }, etag, {
        method: 'POST',
      }),
    ).toBe(412)
    expect(
      evaluateConditionalHeaders({ ifNoneMatch: etag }, etag, {
        method: 'HEAD',
      }),
    ).toBe(304)
  })
})
