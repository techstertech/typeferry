import { describe, expect, it } from 'vitest'

import { parseHttpByteRange } from './byte-range'

describe('parseHttpByteRange', () => {
  it('returns full when header is absent or empty', () => {
    expect(parseHttpByteRange(undefined, 100)).toEqual({ kind: 'full' })
    expect(parseHttpByteRange('', 100)).toEqual({ kind: 'full' })
  })

  it('parses closed, open-ended, and suffix byte ranges', () => {
    expect(parseHttpByteRange('bytes=0-9', 100)).toEqual({
      kind: 'partial',
      range: { start: 0, end: 9 },
    })
    expect(parseHttpByteRange('bytes=50-', 100)).toEqual({
      kind: 'partial',
      range: { start: 50, end: 99 },
    })
    expect(parseHttpByteRange('bytes=80-999', 100)).toEqual({
      kind: 'partial',
      range: { start: 80, end: 99 },
    })
    expect(parseHttpByteRange('bytes=-25', 100)).toEqual({
      kind: 'partial',
      range: { start: 75, end: 99 },
    })
    expect(parseHttpByteRange('bytes=-500', 100)).toEqual({
      kind: 'partial',
      range: { start: 0, end: 99 },
    })
  })

  it('rejects multi-range, malformed, oversized, and out-of-bounds headers', () => {
    expect(parseHttpByteRange('bytes=0-1,2-3', 100)).toEqual({
      kind: 'unsatisfiable',
    })
    expect(parseHttpByteRange('items=0-5', 100)).toEqual({
      kind: 'unsatisfiable',
    })
    expect(parseHttpByteRange('bytes=-', 100)).toEqual({
      kind: 'unsatisfiable',
    })
    expect(parseHttpByteRange('bytes=-0', 100)).toEqual({
      kind: 'unsatisfiable',
    })
    expect(parseHttpByteRange('bytes=100-101', 100)).toEqual({
      kind: 'unsatisfiable',
    })
    expect(parseHttpByteRange('bytes=20-10', 100)).toEqual({
      kind: 'unsatisfiable',
    })
    expect(parseHttpByteRange('bytes=0-1', 0)).toEqual({
      kind: 'unsatisfiable',
    })
    expect(
      parseHttpByteRange('bytes=0-1', 100, { maxHeaderBytes: 8 }),
    ).toEqual({ kind: 'unsatisfiable' })
  })
})
