/** A validated single byte range with inclusive zero-based offsets. */
export interface HttpByteRange {
  readonly start: number
  readonly end: number
}

/** Result of parsing an HTTP `Range` header against a known byte length. */
export type HttpByteRangeResult =
  | { readonly kind: 'full' }
  | { readonly kind: 'partial'; readonly range: HttpByteRange }
  | { readonly kind: 'unsatisfiable' }

/** Options controlling `Range` header parsing limits. */
export interface ParseHttpByteRangeOptions {
  /** Maximum accepted `Range` header byte length (default `256`). */
  readonly maxHeaderBytes?: number | undefined
}

const DEFAULT_MAX_RANGE_HEADER_BYTES = 256
const RANGE_PREFIX = 'bytes='

function parseSuffixRange(rawEnd: string, size: number): HttpByteRangeResult {
  const suffixLength = Number(rawEnd)
  if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
    return { kind: 'unsatisfiable' }
  }

  return {
    kind: 'partial',
    range: {
      start: Math.max(0, size - suffixLength),
      end: size - 1,
    },
  }
}

function parseExplicitRange(
  rawStart: string,
  rawEnd: string,
  size: number,
): HttpByteRangeResult {
  const start = Number(rawStart)
  const requestedEnd = rawEnd ? Number(rawEnd) : size - 1
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(requestedEnd) ||
    start < 0 ||
    start >= size ||
    requestedEnd < start
  ) {
    return { kind: 'unsatisfiable' }
  }

  return {
    kind: 'partial',
    range: {
      start,
      end: Math.min(size - 1, requestedEnd),
    },
  }
}

/**
 * Parses an RFC-compatible closed, open-ended, or suffix single byte range.
 * Rejects multi-range comma lists, oversized headers, and invalid bounds.
 */
export function parseHttpByteRange(
  header: string | undefined,
  size: number,
  options: ParseHttpByteRangeOptions = {},
): HttpByteRangeResult {
  if (!header) return { kind: 'full' }

  const maxHeaderBytes =
    options.maxHeaderBytes ?? DEFAULT_MAX_RANGE_HEADER_BYTES
  if (
    header.length > maxHeaderBytes ||
    !Number.isSafeInteger(size) ||
    size <= 0
  ) {
    return { kind: 'unsatisfiable' }
  }

  if (!header.startsWith(RANGE_PREFIX) || header.includes(',')) {
    return { kind: 'unsatisfiable' }
  }

  const value = header.slice(RANGE_PREFIX.length).trim()
  const match = /^(\d*)-(\d*)$/.exec(value)
  if (!match) return { kind: 'unsatisfiable' }

  const [, rawStart = '', rawEnd = ''] = match
  if (!rawStart && !rawEnd) return { kind: 'unsatisfiable' }

  if (!rawStart) return parseSuffixRange(rawEnd, size)
  return parseExplicitRange(rawStart, rawEnd, size)
}
