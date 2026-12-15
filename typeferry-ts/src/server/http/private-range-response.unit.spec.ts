import { describe, expect, it } from 'vitest'

import {
  createPrivateRangeResponse,
  resolvePrivateRangeHeaders,
} from './private-range-response'

describe('resolvePrivateRangeHeaders', () => {
  it('plans full GET responses with private security headers and disposition', () => {
    const plan = resolvePrivateRangeHeaders({
      method: 'GET',
      sizeBytes: 100,
      contentType: 'audio/mp4',
      etag: '"v1"',
      filename: 'lesson.m4b',
      disposition: 'inline',
      vary: 'Cookie, x-api-key',
    })

    expect(plan.kind).toBe('content')
    expect(plan.status).toBe(200)
    expect(plan.headers.get('cache-control')).toBe(
      'private, no-store, no-transform',
    )
    expect(plan.headers.get('x-content-type-options')).toBe('nosniff')
    expect(plan.headers.get('accept-ranges')).toBe('bytes')
    expect(plan.headers.get('content-length')).toBe('100')
    expect(plan.headers.get('content-disposition')).toBe(
      `inline; filename="lesson.m4b"; filename*=UTF-8''lesson.m4b`,
    )
    expect(plan.headers.get('vary')).toBe('Cookie, x-api-key')
  })

  it('plans 206 partial GET, 416 unsatisfiable, If-Range fallback, and immediate HEAD/304/412', () => {
    const partial = resolvePrivateRangeHeaders({
      method: 'GET',
      sizeBytes: 100,
      contentType: 'video/mp4',
      rangeHeader: 'bytes=10-19',
      ifRangeHeader: '"v1"',
      etag: '"v1"',
    })
    expect(partial).toMatchObject({
      kind: 'content',
      status: 206,
      range: { start: 10, end: 19 },
      storageRange: 'bytes=10-19',
      byteLength: 10,
    })
    expect(partial.headers.get('content-range')).toBe('bytes 10-19/100')

    const staleIfRange = resolvePrivateRangeHeaders({
      method: 'GET',
      sizeBytes: 100,
      contentType: 'video/mp4',
      rangeHeader: 'bytes=10-19',
      ifRangeHeader: '"stale"',
      etag: '"v1"',
    })
    expect(staleIfRange).toMatchObject({
      kind: 'content',
      status: 200,
      range: null,
      byteLength: 100,
    })

    const unsatisfiable = resolvePrivateRangeHeaders({
      method: 'GET',
      sizeBytes: 100,
      contentType: 'video/mp4',
      rangeHeader: 'bytes=500-600',
    })
    expect(unsatisfiable).toMatchObject({ kind: 'immediate', status: 416 })
    expect(unsatisfiable.headers.get('content-range')).toBe('bytes */100')

    const head = resolvePrivateRangeHeaders({
      method: 'HEAD',
      sizeBytes: 100,
      contentType: 'video/mp4',
      rangeHeader: 'bytes=10-19',
    })
    expect(head).toMatchObject({ kind: 'immediate', status: 200 })
    expect(head.headers.get('content-length')).toBe('100')

    const notModified = resolvePrivateRangeHeaders({
      method: 'GET',
      sizeBytes: 100,
      contentType: 'video/mp4',
      etag: '"v1"',
      ifNoneMatchHeader: '"v1"',
    })
    expect(notModified).toMatchObject({ kind: 'immediate', status: 304 })

    const response = createPrivateRangeResponse(notModified, 'ignored')
    expect(response.status).toBe(304)
    expect(response.body).toBeNull()

    // Weak ETag in If-Range must fall back to a full 200 response per RFC 9110.
    const weakIfRange = resolvePrivateRangeHeaders({
      method: 'GET',
      sizeBytes: 100,
      contentType: 'video/mp4',
      rangeHeader: 'bytes=10-19',
      ifRangeHeader: 'W/"v1"',
      etag: 'W/"v1"',
    })
    expect(weakIfRange).toMatchObject({
      kind: 'content',
      status: 200,
      range: null,
      byteLength: 100,
    })
  })
})
