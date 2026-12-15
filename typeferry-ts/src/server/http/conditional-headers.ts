/** Incoming conditional entity-tag header values. */
export interface ConditionalHeaderValues {
  readonly ifMatch?: string | undefined
  readonly ifNoneMatch?: string | undefined
}

/** Options controlling conditional header evaluation limits. */
export interface ConditionalHeaderOptions {
  /** Maximum accepted conditional header byte length (default `2048`). */
  readonly maxHeaderBytes?: number | undefined
  /** HTTP request method used to distinguish `304` vs `412` on `If-None-Match`. */
  readonly method?: string | undefined
}

const DEFAULT_MAX_CONDITION_HEADER_BYTES = 2048

function stripWeakPrefix(etag: string): string {
  return etag.startsWith('W/') ? etag.slice(2).trimStart() : etag
}

function matchesEntityTag(
  header: string,
  etag: string,
  weak: boolean,
  maxHeaderBytes: number,
): boolean {
  if (header.length > maxHeaderBytes) return false
  if (!weak && etag.startsWith('W/')) return false

  const comparableEtag = weak ? stripWeakPrefix(etag) : etag

  return header.split(',').some(value => {
    const token = value.trim()
    if (!token) return false
    if (token === '*') return true
    if (!weak && token.startsWith('W/')) return false
    const comparableToken = weak ? stripWeakPrefix(token) : token
    return comparableToken === comparableEtag
  })
}

/**
 * Evaluates HTTP `If-Match` (strong comparison) and `If-None-Match` (weak
 * comparison) against an authoritative entity tag per RFC 9110.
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
    const method = options.method?.toUpperCase()
    if (!method || method === 'GET' || method === 'HEAD') {
      return 304
    }
    return 412
  }

  return null
}
