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
})
