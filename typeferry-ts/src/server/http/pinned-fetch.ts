import type { LookupAddress } from 'node:dns'
import { lookup } from 'node:dns/promises'
import http, { type IncomingMessage } from 'node:http'
import https from 'node:https'
import { isIP, type LookupFunction } from 'node:net'
import type { Readable } from 'node:stream'
import {
  type BrotliDecompress,
  createBrotliDecompress,
  createGunzip,
  createInflate,
  type Gunzip,
  type Inflate,
} from 'node:zlib'

import { isPublicNetworkAddress } from './ssrf-address'

const DEFAULT_MAX_REDIRECTS = 4
const DEFAULT_TIMEOUT_MS = 5_000
const MAX_HEADER_SIZE_BYTES = 65_536
const ALLOWED_PROTOCOLS = new Set(['http:', 'https:'])
const DEFAULT_USER_AGENT = 'TypeFerry-Fetch/1.0'
const DEFAULT_ACCEPT_HEADER =
  'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.1'

/** Result returned by {@link fetchPinnedResource}. */
export interface PinnedRemoteResource {
  readonly body: Buffer
  readonly contentType: string
  readonly contentDisposition?: string
  readonly etag?: string
  readonly lastModified?: string
  readonly url: string
  readonly aborted: boolean
}

/** Options controlling SSRF validation, redirects, timeouts, and body caps. */
export interface FetchPinnedResourceOptions {
  readonly maxBytes: number
  readonly timeoutMs?: number | undefined
  readonly maxRedirects?: number | undefined
  readonly userAgent?: string | undefined
  readonly accept?: string | undefined
  readonly truncateOnLimit?: boolean | undefined
  readonly signal?: AbortSignal | undefined
  readonly shouldAbortBody?:
    | ((info: {
        readonly contentType: string
        readonly contentDisposition?: string
        readonly url: string
      }) => boolean)
    | undefined
  /** Restricted to local HTTP tests binding to loopback addresses. */
  readonly allowPrivateAddressesForTest?: boolean | undefined
}

type DecompressorStream = Gunzip | Inflate | BrotliDecompress

type StepOutcome =
  | { readonly kind: 'redirect'; readonly nextUrl: string }
  | { readonly kind: 'resource'; readonly resource: PinnedRemoteResource }

const ignoreStreamError = (): undefined => undefined

function headerValue(
  headers: IncomingMessage['headers'],
  name: string,
): string | undefined {
  const value = headers[name]
  return Array.isArray(value) ? value[0] : value
}

function unbracketHostname(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']')
    ? hostname.slice(1, -1)
    : hostname
}

async function resolvePublicAddresses(
  hostname: string,
  allowPrivateForTest: boolean,
): Promise<readonly LookupAddress[]> {
  const addresses = await lookup(unbracketHostname(hostname), {
    all: true,
    verbatim: true,
  })
  if (addresses.length === 0) throw new Error('address-not-found')

  if (
    !allowPrivateForTest &&
    addresses.some(({ address }) => !isPublicNetworkAddress(address))
  ) {
    throw new Error('non-public-address')
  }

  return addresses
}

/**
 * Pins socket DNS lookups to pre-validated addresses. Defers callbacks with
 * `queueMicrotask` so Node HTTP clients can attach error listeners first.
 */
export function createPinnedLookup(
  addresses: readonly LookupAddress[],
): LookupFunction {
  return (_hostname, options, callback) => {
    queueMicrotask(() => {
      const selected = addresses[0]
      if (!selected) {
        callback(new Error('address-not-found'), [])
        return
      }

      if (options.all) {
        callback(null, [...addresses])
        return
      }

      callback(null, selected.address, selected.family)
    })
  }
}

function createDecompressor(
  encodingHeader: string | undefined,
): DecompressorStream | null {
  const encoding = encodingHeader?.split(',')[0]?.trim().toLowerCase() ?? ''
  if (encoding === 'gzip' || encoding === 'x-gzip') return createGunzip()
  if (encoding === 'deflate') return createInflate()
  if (encoding === 'br') return createBrotliDecompress()
  return null
}

function attachNoopErrorHandler(stream: unknown): void {
  if (
    stream &&
    typeof stream === 'object' &&
    'on' in stream &&
    typeof (stream as { on?: unknown }).on === 'function'
  ) {
    ;(stream as { on: (event: string, listener: () => void) => void }).on(
      'error',
      ignoreStreamError,
    )
  }
}

function destroyStream(stream: unknown): void {
  attachNoopErrorHandler(stream)

  if (
    stream &&
    typeof stream === 'object' &&
    'destroy' in stream &&
    typeof (stream as { destroy?: unknown }).destroy === 'function'
  ) {
    ;(stream as { destroy: () => void }).destroy()
  }
}

function accumulateDecompressedStream(
  rawBody: Readable,
  decompressor: DecompressorStream,
  maxBytes: number,
  truncateOnLimit: boolean,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    const maxCompressedBytes = Math.max(maxBytes * 2, maxBytes + 65_536)
    let size = 0
    let compressedBytes = 0
    let settled = false

    const cleanup = (): void => {
      rawBody.off('data', onRawData)
      rawBody.off('aborted', onRawAborted)
      rawBody.off('close', onRawClose)
    }

    const finishSuccess = (): void => {
      if (settled) return
      settled = true
      cleanup()
      destroyStream(rawBody)
      destroyStream(decompressor)
      resolve(Buffer.concat(chunks))
    }

    const finishError = (error: unknown): void => {
      if (settled) return
      settled = true
      cleanup()
      destroyStream(rawBody)
      destroyStream(decompressor)
      reject(error instanceof Error ? error : new Error(String(error)))
    }

    const onRawData = (chunk: Buffer): void => {
      if (settled) return
      compressedBytes += chunk.byteLength
      if (compressedBytes > maxCompressedBytes) {
        finishError(new Error('response-too-large'))
      }
    }

    const onRawAborted = (): void => {
      finishError(new Error('response-aborted'))
    }

    const onRawClose = (): void => {
      if (!rawBody.readableEnded) {
        finishError(new Error('response-closed'))
      }
    }

    decompressor.on('data', (chunk: Buffer) => {
      if (settled) return

      const nextSize = size + chunk.byteLength
      if (nextSize > maxBytes) {
        if (truncateOnLimit) {
          const remaining = maxBytes - size
          if (remaining > 0) chunks.push(chunk.subarray(0, remaining))
          finishSuccess()
          return
        }

        finishError(new Error('response-too-large'))
        return
      }

      size = nextSize
      chunks.push(chunk)
    })

    decompressor.once('end', finishSuccess)
    decompressor.once('error', finishError)
    rawBody.on('data', onRawData)
    rawBody.once('aborted', onRawAborted)
    rawBody.once('close', onRawClose)
    rawBody.once('error', finishError)

    rawBody.pipe(decompressor)
  })
}

async function readBoundedBody(
  body: IncomingMessage,
  maxBytes: number,
  truncateOnLimit: boolean,
): Promise<Buffer> {
  const decompressor = createDecompressor(
    headerValue(body.headers, 'content-encoding'),
  )
  if (decompressor) {
    return accumulateDecompressedStream(
      body,
      decompressor,
      maxBytes,
      truncateOnLimit,
    )
  }

  const chunks: Buffer[] = []
  let size = 0

  try {
    for await (const rawChunk of body) {
      const chunk = Buffer.from(rawChunk as Uint8Array)
      const nextSize = size + chunk.byteLength

      if (nextSize > maxBytes) {
        if (truncateOnLimit) {
          const remaining = maxBytes - size
          if (remaining > 0) chunks.push(chunk.subarray(0, remaining))
          destroyStream(body)
          return Buffer.concat(chunks)
        }

        destroyStream(body)
        throw new Error('response-too-large')
      }

      size = nextSize
      chunks.push(chunk)
    }

    return Buffer.concat(chunks)
  } catch (error) {
    destroyStream(body)
    throw error
  }
}

function parseHttpUrl(rawUrl: string): URL {
  const parsedUrl = new URL(rawUrl)
  if (!ALLOWED_PROTOCOLS.has(parsedUrl.protocol)) {
    throw new Error('unsupported-protocol')
  }
  if (parsedUrl.username !== '' || parsedUrl.password !== '') {
    throw new Error('userinfo-not-allowed')
  }
  return parsedUrl
}

function openPinnedResponse(
  parsedUrl: URL,
  addresses: readonly LookupAddress[],
  options: FetchPinnedResourceOptions,
  timeoutMs: number,
): Promise<{ readonly response: IncomingMessage; readonly cleanup: () => void }> {
  const isHttps = parsedUrl.protocol === 'https:'
  const host = unbracketHostname(parsedUrl.hostname)
  const pinnedLookup = createPinnedLookup(addresses)

  const agent = isHttps
    ? new https.Agent({
        keepAlive: false,
        lookup: pinnedLookup,
        autoSelectFamily: true,
        timeout: timeoutMs,
      })
    : new http.Agent({
        keepAlive: false,
        lookup: pinnedLookup,
        autoSelectFamily: true,
        timeout: timeoutMs,
      })

  const controller = new AbortController()
  const timeoutHandle = setTimeout(() => {
    controller.abort(new Error('request-timeout'))
  }, timeoutMs)

  const callerSignal = options.signal
  const onCallerAbort = (): void => {
    controller.abort(callerSignal?.reason)
  }
  if (callerSignal) {
    if (callerSignal.aborted) {
      onCallerAbort()
    } else {
      callerSignal.addEventListener('abort', onCallerAbort, { once: true })
    }
  }

  let cleaned = false
  const cleanup = (): void => {
    if (cleaned) return
    cleaned = true
    clearTimeout(timeoutHandle)
    if (callerSignal) {
      callerSignal.removeEventListener('abort', onCallerAbort)
    }
    agent.destroy()
  }

  return new Promise((resolve, reject) => {
    const requestFn = isHttps ? https.request : http.request
    const requestOptions: https.RequestOptions = {
      agent,
      method: 'GET',
      signal: controller.signal,
      maxHeaderSize: MAX_HEADER_SIZE_BYTES,
      headers: {
        accept: options.accept ?? DEFAULT_ACCEPT_HEADER,
        'accept-encoding': 'gzip, deflate, br',
        'user-agent': options.userAgent ?? DEFAULT_USER_AGENT,
      },
      ...(isHttps && isIP(host) === 0 ? { servername: host } : {}),
    }

    const req = requestFn(parsedUrl, requestOptions, response => {
      resolve({ response, cleanup })
    })

    req.once('error', error => {
      cleanup()
      reject(error)
    })

    req.end()
  })
}

async function readResourceResponse(
  response: IncomingMessage,
  currentUrl: string,
  options: FetchPinnedResourceOptions,
): Promise<PinnedRemoteResource> {
  const contentType = headerValue(response.headers, 'content-type') ?? ''
  const contentDisposition = headerValue(
    response.headers,
    'content-disposition',
  )
  const etag = headerValue(response.headers, 'etag')
  const lastModified = headerValue(response.headers, 'last-modified')

  if (
    options.shouldAbortBody?.({
      contentType,
      ...(contentDisposition !== undefined ? { contentDisposition } : {}),
      url: currentUrl,
    })
  ) {
    destroyStream(response)
    return {
      body: Buffer.alloc(0),
      contentType,
      ...(contentDisposition !== undefined ? { contentDisposition } : {}),
      ...(etag !== undefined ? { etag } : {}),
      ...(lastModified !== undefined ? { lastModified } : {}),
      url: currentUrl,
      aborted: true,
    }
  }

  const body = await readBoundedBody(
    response,
    options.maxBytes,
    Boolean(options.truncateOnLimit),
  )

  return {
    body,
    contentType,
    ...(contentDisposition !== undefined ? { contentDisposition } : {}),
    ...(etag !== undefined ? { etag } : {}),
    ...(lastModified !== undefined ? { lastModified } : {}),
    url: currentUrl,
    aborted: false,
  }
}

async function executePinnedStep(
  currentUrl: string,
  options: FetchPinnedResourceOptions,
  timeoutMs: number,
): Promise<StepOutcome> {
  const parsedUrl = parseHttpUrl(currentUrl)
  const addresses = await resolvePublicAddresses(
    parsedUrl.hostname,
    Boolean(options.allowPrivateAddressesForTest),
  )

  const { response, cleanup } = await openPinnedResponse(
    parsedUrl,
    addresses,
    options,
    timeoutMs,
  )

  try {
    const statusCode = response.statusCode ?? 0
    const location = headerValue(response.headers, 'location')

    if (statusCode >= 300 && statusCode < 400 && location) {
      destroyStream(response)
      return { kind: 'redirect', nextUrl: new URL(location, currentUrl).href }
    }

    if (statusCode < 200 || statusCode >= 300) {
      destroyStream(response)
      throw new Error(`remote-status-${statusCode}`)
    }

    const resource = await readResourceResponse(response, currentUrl, options)
    return { kind: 'resource', resource }
  } finally {
    destroyStream(response)
    cleanup()
  }
}

/**
 * Fetches an HTTP/HTTPS resource while pinning sockets to SSRF-validated DNS
 * addresses and bounding response bytes (including after decompression).
 */
export async function fetchPinnedResource(
  initialUrl: string,
  options: FetchPinnedResourceOptions,
): Promise<PinnedRemoteResource> {
  if (!Number.isFinite(options.maxBytes) || options.maxBytes <= 0) {
    throw new RangeError('maxBytes must be a positive finite number')
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError('timeoutMs must be a positive finite number')
  }
  const deadlineAt = Date.now() + timeoutMs
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS
  let currentUrl = initialUrl

  for (let redirects = 0; redirects <= maxRedirects; redirects += 1) {
    const remainingMs = deadlineAt - Date.now()
    if (remainingMs <= 0) {
      throw new Error('request-timeout')
    }
    const outcome = await executePinnedStep(currentUrl, options, remainingMs)
    if (outcome.kind === 'resource') return outcome.resource
    currentUrl = outcome.nextUrl
  }

  throw new Error('too-many-redirects')
}
