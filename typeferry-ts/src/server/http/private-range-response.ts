import type { HttpByteRange } from './byte-range'
import { parseHttpByteRange } from './byte-range'
import { evaluateConditionalHeaders } from './conditional-headers'
import { buildContentDisposition } from './content-disposition'

const DEFAULT_PRIVATE_CACHE_CONTROL = 'private, no-store, no-transform'

/** Inputs used to plan a private byte-range or conditional HTTP response. */
export interface ResolvePrivateRangeHeadersOptions {
  readonly method: string
  readonly sizeBytes: number
  readonly contentType: string
  readonly rangeHeader?: string | undefined
  readonly ifRangeHeader?: string | undefined
  readonly ifMatchHeader?: string | undefined
  readonly ifNoneMatchHeader?: string | undefined
  readonly etag?: string | undefined
  readonly filename?: string | undefined
  readonly disposition?: 'attachment' | 'inline' | undefined
  readonly vary?: string | undefined
  readonly cacheControl?: string | undefined
  readonly extraHeaders?: Readonly<Record<string, string>> | undefined
}

/** Planned HTTP status, headers, and resolved byte slice for a range response. */
export type PrivateRangePlan =
  | {
      readonly kind: 'immediate'
      readonly status: 200 | 304 | 412 | 416
      readonly headers: Headers
    }
  | {
      readonly kind: 'content'
      readonly status: 200 | 206
      readonly headers: Headers
      readonly range: HttpByteRange | null
      readonly storageRange?: string
      readonly byteLength: number
    }

function createBaseHeaders(
  options: ResolvePrivateRangeHeadersOptions,
): Headers {
  const headers = new Headers({
    'Accept-Ranges': 'bytes',
    'Cache-Control': options.cacheControl ?? DEFAULT_PRIVATE_CACHE_CONTROL,
    'Content-Type': options.contentType,
    'X-Content-Type-Options': 'nosniff',
  })

  if (options.etag) {
    headers.set('ETag', options.etag)
  }
  if (options.filename) {
    headers.set(
      'Content-Disposition',
      buildContentDisposition(
        options.filename,
        options.disposition ?? 'attachment',
      ),
    )
  }
  if (options.vary) {
    headers.set('Vary', options.vary)
  }
  if (options.extraHeaders) {
    for (const [name, value] of Object.entries(options.extraHeaders)) {
      headers.set(name, value)
    }
  }

  return headers
}

/**
 * Plans status codes and response headers for private byte-range, conditional
 * (`If-Match`, `If-None-Match`, `If-Range`), and `HEAD` requests without
 * opening storage streams on early exits.
 */
export function resolvePrivateRangeHeaders(
  options: ResolvePrivateRangeHeadersOptions,
): PrivateRangePlan {
  const headers = createBaseHeaders(options)

  if (options.etag) {
    const conditionalStatus = evaluateConditionalHeaders(
      {
        ifMatch: options.ifMatchHeader,
        ifNoneMatch: options.ifNoneMatchHeader,
      },
      options.etag,
      { method: options.method },
    )
    if (conditionalStatus !== null) {
      return { kind: 'immediate', status: conditionalStatus, headers }
    }
  }

  const method = options.method.toUpperCase()
  const trimmedIfRange = options.ifRangeHeader?.trim()
  const ifRangeSatisfied =
    !trimmedIfRange ||
    (Boolean(options.etag) &&
      !options.etag!.startsWith('W/') &&
      !trimmedIfRange.startsWith('W/') &&
      trimmedIfRange === options.etag)
  const rangeAllowed =
    method === 'GET' &&
    Boolean(options.rangeHeader) &&
    ifRangeSatisfied

  const parsedRange = rangeAllowed
    ? parseHttpByteRange(options.rangeHeader, options.sizeBytes)
    : ({ kind: 'full' } as const)

  if (parsedRange.kind === 'unsatisfiable') {
    headers.set('Content-Range', `bytes */${options.sizeBytes}`)
    return { kind: 'immediate', status: 416, headers }
  }

  const byteLength =
    parsedRange.kind === 'partial'
      ? parsedRange.range.end - parsedRange.range.start + 1
      : options.sizeBytes
  headers.set('Content-Length', String(byteLength))

  if (parsedRange.kind === 'partial') {
    const { start, end } = parsedRange.range
    headers.set('Content-Range', `bytes ${start}-${end}/${options.sizeBytes}`)

    return {
      kind: 'content',
      status: 206,
      headers,
      range: parsedRange.range,
      storageRange: `bytes=${start}-${end}`,
      byteLength,
    }
  }

  if (method === 'HEAD') {
    return { kind: 'immediate', status: 200, headers }
  }

  return {
    kind: 'content',
    status: 200,
    headers,
    range: null,
    byteLength,
  }
}

/**
 * Materializes a Web `Response` from a {@link PrivateRangePlan}. Immediate
 * plans (`304`, `412`, `416`, `HEAD`) ignore any body argument.
 */
export function createPrivateRangeResponse(
  plan: PrivateRangePlan,
  body?: BodyInit | null,
): Response {
  if (plan.kind === 'immediate') {
    return new Response(null, { status: plan.status, headers: plan.headers })
  }

  return new Response(body ?? null, {
    status: plan.status,
    headers: plan.headers,
  })
}
