/** Incoming conditional entity-tag header values. */
export interface ConditionalHeaderValues {
  readonly ifMatch?: string | undefined
  readonly ifNoneMatch?: string | undefined
}

/** Options controlling conditional header evaluation limits. */
export interface ConditionalHeaderOptions {
  /** Maximum accepted conditional header byte length (default `2048`). */
  readonly maxHeaderBytes?: number | undefined
}

const DEFAULT_MAX_CONDITION_HEADER_BYTES = 2048

function matchesEntityTag(
  header: string,
  etag: string,
  weak: boolean,
  maxHeaderBytes: number,
): boolean {
  if (header.length > maxHeaderBytes) return false

  return header.split(',').some(value => {
    const token = value.trim()
    if (!token) return false
    return (
      token === '*' || (weak ? token.replace(/^W\//, '') : token) === etag
    )
  })
}

/**
 * Evaluates HTTP `If-Match` (strong comparison) and `If-None-Match` (weak
 * comparison) against an authoritative entity tag.
 */
export function evaluateConditionalHeaders(
  headers: ConditionalHeaderValues,
  etag: string,
  options: ConditionalHeaderOptions = {},
): 304 | 412 | null {
  const maxHeaderBytes =
    options.maxHeaderBytes ?? DEFAULT_MAX_CONDITION_HEADER_BYTES

  if (
    headers.ifMatch &&
    !matchesEntityTag(headers.ifMatch, etag, false, maxHeaderBytes)
  ) {
    return 412
  }

  if (
    headers.ifNoneMatch &&
    matchesEntityTag(headers.ifNoneMatch, etag, true, maxHeaderBytes)
  ) {
    return 304
  }

  return null
}
