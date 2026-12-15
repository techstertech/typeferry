import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import http, {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http'
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { createPinnedLookup, fetchPinnedResource } from './pinned-fetch'

const servers: Array<ReturnType<typeof createServer>> = []

async function startTestServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  host = '127.0.0.1',
): Promise<string> {
  const server = createServer(handler)
  servers.push(server)
  server.listen(0, host)
  await once(server, 'listening')

  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('Expected TCP listener address')
  }

  const formattedHost = host.includes(':') ? `[${host}]` : host
  return `http://${formattedHost}:${address.port}`
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      server =>
        new Promise<void>((resolve, reject) => {
          server.close(error => (error ? reject(error) : resolve()))
        }),
    ),
  )
})

describe('createPinnedLookup', () => {
  it('defers callbacks and supports single and all-address modes', async () => {
    const addresses = [
      { address: '2001:4860:4860::8888', family: 6 },
      { address: '93.184.216.34', family: 4 },
    ]
    const lookup = createPinnedLookup(addresses)

    const single = vi.fn()
    lookup('example.com', { all: false }, single)
    expect(single).not.toHaveBeenCalled()
    await new Promise<void>(resolve => queueMicrotask(resolve))
    expect(single).toHaveBeenCalledWith(null, '2001:4860:4860::8888', 6)

    const all = vi.fn()
    lookup('example.com', { all: true }, all)
    await new Promise<void>(resolve => queueMicrotask(resolve))
    expect(all).toHaveBeenCalledWith(null, addresses)
  })

  it('falls back to IPv4 when the first pinned IPv6 endpoint refuses connection', async () => {
    const baseUrl = await startTestServer((_req, res) => res.end('ok'))
    const { port } = new URL(baseUrl)
    const agent = new http.Agent({
      keepAlive: false,
      autoSelectFamily: true,
      lookup: createPinnedLookup([
        { address: '::1', family: 6 },
        { address: '127.0.0.1', family: 4 },
      ]),
    })

    try {
      const body = await new Promise<string>((resolve, reject) => {
        const req = http.request(
          `http://pinned.test:${port}`,
          { agent },
          res => {
            const chunks: Buffer[] = []
            res.on('data', (chunk: Buffer) => chunks.push(chunk))
            res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
            res.on('error', reject)
          },
        )
        req.on('error', reject)
        req.end()
      })

      expect(body).toBe('ok')
    } finally {
      agent.destroy()
    }
  })
})

describe('fetchPinnedResource', () => {
  it('throws unsupported-protocol and non-public-address before connecting', async () => {
    await expect(
      fetchPinnedResource('file:///etc/passwd', { maxBytes: 1024 }),
    ).rejects.toThrow('unsupported-protocol')

    let connected = false
    const baseUrl = await startTestServer((_req, res) => {
      connected = true
      res.end('nope')
    })

    await expect(
      fetchPinnedResource(baseUrl, { maxBytes: 1024 }),
    ).rejects.toThrow('non-public-address')
    expect(connected).toBe(false)
  })

  it('validates IPv6 loopback literals as non-public addresses', async () => {
    const ipv6Url = await startTestServer((_req, res) => res.end('nope'), '::1')
    await expect(
      fetchPinnedResource(ipv6Url, { maxBytes: 1024 }),
    ).rejects.toThrow('non-public-address')
  })

  it('reads uncompressed responses with configured headers and metadata', async () => {
    let seenHeaders: IncomingMessage['headers'] = {}
    const baseUrl = await startTestServer((req, res) => {
      seenHeaders = req.headers
      res.setHeader('content-type', 'text/html; charset=utf-8')
      res.setHeader('etag', '"tag-1"')
      res.setHeader('last-modified', 'Mon, 15 Dec 2026 00:00:00 GMT')
      res.end('<title>Pinned</title>')
    })

    const result = await fetchPinnedResource(baseUrl, {
      maxBytes: 1024,
      userAgent: 'TestAgent/1.0',
      accept: 'text/html',
      allowPrivateAddressesForTest: true,
    })

    expect(seenHeaders['user-agent']).toBe('TestAgent/1.0')
    expect(seenHeaders.accept).toBe('text/html')
    expect(result.aborted).toBe(false)
    expect(result.etag).toBe('"tag-1"')
    expect(result.lastModified).toBe('Mon, 15 Dec 2026 00:00:00 GMT')
    expect(result.body.toString('utf8')).toBe('<title>Pinned</title>')
  })

  it.each([
    { encoding: 'gzip', compress: gzipSync },
    { encoding: 'deflate', compress: deflateSync },
    { encoding: 'br', compress: brotliCompressSync },
  ])(
    'decompresses $encoding bodies and enforces decompressed maxBytes',
    async ({ encoding, compress }) => {
      const html = '<title>Compressed</title>'
      const baseUrl = await startTestServer((_req, res) => {
        res.setHeader('content-encoding', encoding)
        res.setHeader('content-type', 'text/html')
        res.end(compress(Buffer.from(html, 'utf8')))
      })

      const ok = await fetchPinnedResource(baseUrl, {
        maxBytes: 256,
        allowPrivateAddressesForTest: true,
      })
      expect(ok.body.toString('utf8')).toBe(html)

      const bomb = compress(Buffer.alloc(32 * 1024, 0x41))
      const bombUrl = await startTestServer((_req, res) => {
        res.setHeader('content-encoding', encoding)
        res.setHeader('content-type', 'text/html')
        res.end(bomb)
      })

      await expect(
        fetchPinnedResource(bombUrl, {
          maxBytes: 512,
          allowPrivateAddressesForTest: true,
        }),
      ).rejects.toThrow('response-too-large')
    },
  )

  it('truncates cleanly on limit for compressed and chunked responses', async () => {
    const payload = `<head><title>Prefix</title></head><body>${'x'.repeat(20_000)}</body>`
    const gzippedUrl = await startTestServer((_req, res) => {
      res.setHeader('content-encoding', 'gzip')
      res.setHeader('content-type', 'text/html')
      res.end(gzipSync(Buffer.from(payload, 'utf8')))
    })

    const compressedResult = await fetchPinnedResource(gzippedUrl, {
      maxBytes: 64,
      truncateOnLimit: true,
      allowPrivateAddressesForTest: true,
    })
    expect(compressedResult.body.byteLength).toBe(64)
    expect(compressedResult.body.toString('utf8')).toContain(
      '<title>Prefix</title>',
    )

    const chunkedUrl = await startTestServer((_req, res) => {
      res.setHeader('content-type', 'text/html')
      res.write('<head><title>Chunk')
      setTimeout(() => {
        res.end(`</title></head><body>${'y'.repeat(10_000)}</body>`)
      }, 10)
    })

    const chunkedResult = await fetchPinnedResource(chunkedUrl, {
      maxBytes: 48,
      truncateOnLimit: true,
      allowPrivateAddressesForTest: true,
    })
    expect(chunkedResult.body.byteLength).toBe(48)
    expect(chunkedResult.body.toString('utf8')).toContain('<title>Chunk</title>')
  })

  it('aborts early when shouldAbortBody returns true and handles redirects and errors', async () => {
    const finalUrl = await startTestServer((_req, res) => {
      res.setHeader('content-type', 'application/pdf')
      res.setHeader('content-disposition', 'attachment; filename="a.pdf"')
      res.end(Buffer.alloc(8192, 0x25))
    })
    const redirectUrl = await startTestServer((_req, res) => {
      res.statusCode = 302
      res.setHeader('location', `${finalUrl}/a.pdf`)
      res.end()
    })

    const aborted = await fetchPinnedResource(redirectUrl, {
      maxBytes: 4096,
      allowPrivateAddressesForTest: true,
      shouldAbortBody: ({ contentType }) => contentType === 'application/pdf',
    })
    expect(aborted.aborted).toBe(true)
    expect(aborted.body.byteLength).toBe(0)
    expect(aborted.url).toBe(`${finalUrl}/a.pdf`)
    expect(aborted.contentDisposition).toContain('attachment')

    const loopUrl = await startTestServer((req, res) => {
      res.statusCode = 302
      res.setHeader('location', req.url ?? '/')
      res.end()
    })
    await expect(
      fetchPinnedResource(loopUrl, {
        maxBytes: 1024,
        maxRedirects: 2,
        allowPrivateAddressesForTest: true,
      }),
    ).rejects.toThrow('too-many-redirects')

    const notFoundUrl = await startTestServer((_req, res) => {
      res.statusCode = 404
      res.end('missing')
    })
    await expect(
      fetchPinnedResource(notFoundUrl, {
        maxBytes: 1024,
        allowPrivateAddressesForTest: true,
      }),
    ).rejects.toThrow('remote-status-404')
  })

  it('enforces timeoutMs even when response headers arrive before the body stalls', async () => {
    const sockets = new Set<import('node:net').Socket>()
    const stalledUrl = await startTestServer((req, res) => {
      if (req.socket) sockets.add(req.socket)
      res.setHeader('content-type', 'text/plain')
      res.flushHeaders()
      res.write('partial-')
    })

    try {
      await expect(
        fetchPinnedResource(stalledUrl, {
          maxBytes: 1024,
          timeoutMs: 80,
          allowPrivateAddressesForTest: true,
        }),
      ).rejects.toThrow()
    } finally {
      for (const socket of sockets) socket.destroy()
    }
  })

  it('rejects embedded userinfo, non-finite maxBytes, compressed wire bombs, and slow redirect chains', async () => {
    const okUrl = await startTestServer((_req, res) => res.end('ok'))
    const withCreds = new URL(okUrl)
    withCreds.username = 'user'
    withCreds.password = 'pass'

    await expect(
      fetchPinnedResource(withCreds.href, {
        maxBytes: 1024,
        allowPrivateAddressesForTest: true,
      }),
    ).rejects.toThrow('userinfo-not-allowed')

    await expect(
      fetchPinnedResource(okUrl, {
        maxBytes: Number.NaN,
        allowPrivateAddressesForTest: true,
      }),
    ).rejects.toThrow('maxBytes must be a positive finite number')

    // Compressed payload with > maxCompressedBytes raw wire size triggers response-too-large
    // before feeding unbounded compressed input into the decompressor.
    const wireBomb = gzipSync(randomBytes(80 * 1024))
    expect(wireBomb.byteLength).toBeGreaterThan(70_000)

    const bombUrl = await startTestServer((_req, res) => {
      res.setHeader('content-encoding', 'gzip')
      res.end(wireBomb)
    })
    await expect(
      fetchPinnedResource(bombUrl, {
        maxBytes: 128,
        allowPrivateAddressesForTest: true,
      }),
    ).rejects.toThrow('response-too-large')

    let slowRedirectUrl = ''
    slowRedirectUrl = await startTestServer(async (req, res) => {
      await new Promise(resolve => setTimeout(resolve, 60))
      if (req.url === '/hop1') {
        res.statusCode = 302
        res.setHeader('location', '/hop2')
        res.end()
        return
      }
      res.end('done')
    })
    await expect(
      fetchPinnedResource(`${slowRedirectUrl}/hop1`, {
        maxBytes: 1024,
        timeoutMs: 90,
        allowPrivateAddressesForTest: true,
      }),
    ).rejects.toThrow()
  })
})
