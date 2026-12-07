import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { Presentation } from '../../utils'
import { Server, type ServerOptions } from '../server'
import {
  DEFAULT_HSTS_MAX_AGE_SECONDS,
  DEFAULT_PERMISSIONS_POLICY,
  DEFAULT_REFERRER_POLICY,
  DEFAULT_SPA_CSP_DIRECTIVES,
  DEFAULT_STRICT_TRANSPORT_SECURITY,
  DEFAULT_X_CONTENT_TYPE_OPTIONS,
  DEFAULT_X_FRAME_OPTIONS,
  resolveSecurityHeaders,
  type SecurityHeadersOptions,
} from './security-headers'

const HOST = '127.0.0.1'

const servers: Server[] = []

async function startServer(options: ServerOptions = {}): Promise<Server> {
  const server = new Server({
    ...options,
    globalInstance: false,
    host: HOST,
    port: 0,
  })

  servers.push(server)
  await server.isReady()

  return server
}

afterEach(async () => {
  vi.unstubAllEnvs()

  for (const server of servers.splice(0)) {
    await server.close()
  }
})

function expectBaselineHeaders(headers: Headers): void {
  expect(headers.get('x-content-type-options')).toBe(
    DEFAULT_X_CONTENT_TYPE_OPTIONS,
  )
  expect(headers.get('x-frame-options')).toBe(DEFAULT_X_FRAME_OPTIONS)
  expect(headers.get('referrer-policy')).toBe(DEFAULT_REFERRER_POLICY)
  expect(headers.get('permissions-policy')).toBe(DEFAULT_PERMISSIONS_POLICY)
  expect(headers.get('cross-origin-resource-policy')).toBeNull()
  expect(headers.get('cross-origin-embedder-policy')).toBeNull()
}

describe('HTTP security headers middleware and resolution', () => {
  it('emits baseline headers and omits HSTS and CSP outside production', async () => {
    vi.stubEnv('NODE_ENV', 'test')
    const server = await startServer({ allowOriginless: true })

    server.app.get('/health', (c) => {
      c.header('X-Powered-By', 'Hono')
      return c.json({ ok: true })
    })

    const healthResponse = await fetch(`http://${HOST}:${server.port}/health`)

    expect(healthResponse.status).toBe(200)
    expectBaselineHeaders(healthResponse.headers)
    expect(healthResponse.headers.get('x-powered-by')).toBeNull()
    expect(healthResponse.headers.get('strict-transport-security')).toBeNull()
    expect(healthResponse.headers.get('content-security-policy')).toBeNull()

    const rpcResponse = await fetch(`http://${HOST}:${server.port}/__h`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: Presentation.encode({
        context: {},
        payload: { method: 'missing', params: null },
      }),
    })

    expect(rpcResponse.status).toBe(200)
    expectBaselineHeaders(rpcResponse.headers)
    expect(rpcResponse.headers.get('strict-transport-security')).toBeNull()
    expect(rpcResponse.headers.get('content-security-policy')).toBeNull()
  })

  it('enables HSTS and SPA-ready CSP automatically when NODE_ENV is production', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    const server = await startServer({
      origins: [`http://${HOST}`],
      allowOriginless: true,
    })

    server.app.get('/page', (c) => c.html('<!doctype html><html></html>'))

    const pageResponse = await fetch(`http://${HOST}:${server.port}/page`)

    expect(pageResponse.status).toBe(200)
    expectBaselineHeaders(pageResponse.headers)
    expect(pageResponse.headers.get('strict-transport-security')).toBe(
      DEFAULT_STRICT_TRANSPORT_SECURITY,
    )
    expect(pageResponse.headers.get('strict-transport-security')).not.toContain(
      'includeSubDomains',
    )
    expect(pageResponse.headers.get('strict-transport-security')).not.toContain(
      'preload',
    )

    const csp = pageResponse.headers.get('content-security-policy') ?? ''

    expect(csp).toContain("default-src 'self'")
    expect(csp).toContain("script-src 'self'")
    expect(csp).toContain("style-src 'self' 'unsafe-inline'")
    expect(csp).toContain("img-src 'self' data:")
    expect(csp).toContain("font-src 'self'")
    expect(csp).toContain("connect-src 'self'")
    expect(csp).toContain("object-src 'none'")
    expect(csp).toContain("base-uri 'self'")
    expect(csp).toContain("frame-ancestors 'none'")
    expect(csp).toContain("form-action 'self'")

    const notFoundResponse = await fetch(
      `http://${HOST}:${server.port}/missing-route`,
    )

    expect(notFoundResponse.status).toBe(404)
    expectBaselineHeaders(notFoundResponse.headers)
    expect(notFoundResponse.headers.get('strict-transport-security')).toBe(
      DEFAULT_STRICT_TRANSPORT_SECURITY,
    )
    expect(notFoundResponse.headers.get('content-security-policy')).toBe(csp)
  })

  it('keeps CSP disabled outside production with extend unless enabled or production, and deduplicates extended sources', async () => {
    vi.stubEnv('NODE_ENV', 'development')
    const devServer = await startServer({
      securityHeaders: {
        contentSecurityPolicy: {
          extend: {
            styleSrc: ['https://fonts.googleapis.com'],
            fontSrc: ['https://fonts.gstatic.com'],
          },
        },
      },
    })

    devServer.app.get('/ping', (c) => c.text('pong'))

    const devResponse = await fetch(`http://${HOST}:${devServer.port}/ping`)

    expectBaselineHeaders(devResponse.headers)
    expect(devResponse.headers.get('content-security-policy')).toBeNull()

    const forcedServer = await startServer({
      securityHeaders: {
        strictTransportSecurity: {
          enabled: true,
          maxAge: DEFAULT_HSTS_MAX_AGE_SECONDS,
          includeSubDomains: true,
          preload: true,
        },
        contentSecurityPolicy: {
          enabled: true,
          extend: {
            styleSrc: [
              'https://fonts.googleapis.com',
              "'self'",
              'https://fonts.googleapis.com',
            ],
            fontSrc: ['https://fonts.gstatic.com'],
            frameAncestors: false,
          },
        },
      },
    })

    forcedServer.app.get('/ping', (c) => c.text('pong'))

    const forcedResponse = await fetch(
      `http://${HOST}:${forcedServer.port}/ping`,
    )

    expect(forcedResponse.headers.get('strict-transport-security')).toBe(
      'max-age=31536000; includeSubDomains; preload',
    )

    const csp = forcedResponse.headers.get('content-security-policy') ?? ''

    expect(csp).toContain(
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    )
    expect(csp).toContain("font-src 'self' https://fonts.gstatic.com")
    expect(csp).not.toContain('frame-ancestors')
    expect(csp).toContain("script-src 'self'")
  })

  it('supports directive replacement, report-only mode, per-route overrides, and immutable redirects', async () => {
    const server = await startServer({
      securityHeaders: {
        contentSecurityPolicy: {
          enabled: true,
          reportOnly: true,
          directives: {
            imgSrc: ["'self'", 'https://cdn.example.com'],
            formAction: false,
          },
        },
        permissionsPolicy: {
          camera: [],
          geolocation: ['self'],
        },
      },
    })

    server.app.get('/embeddable', (c) => {
      c.header('X-Frame-Options', 'SAMEORIGIN')
      return c.text('ok')
    })
    server.app.get('/redirect', () =>
      Response.redirect('https://example.com/', 302),
    )

    const embedResponse = await fetch(
      `http://${HOST}:${server.port}/embeddable`,
    )

    expect(embedResponse.status).toBe(200)
    expect(embedResponse.headers.get('x-frame-options')).toBe('SAMEORIGIN')
    expect(embedResponse.headers.get('x-content-type-options')).toBe('nosniff')
    expect(embedResponse.headers.get('permissions-policy')).toBe(
      'camera=(), geolocation=(self)',
    )
    expect(embedResponse.headers.get('content-security-policy')).toBeNull()

    const reportOnly =
      embedResponse.headers.get('content-security-policy-report-only') ?? ''

    expect(reportOnly).toContain("img-src 'self' https://cdn.example.com")
    expect(reportOnly).not.toContain('form-action')
    expect(reportOnly).toContain(
      `script-src ${DEFAULT_SPA_CSP_DIRECTIVES.scriptSrc.join(' ')}`,
    )

    const redirectResponse = await fetch(
      `http://${HOST}:${server.port}/redirect`,
      { redirect: 'manual' },
    )

    expect(redirectResponse.status).toBe(302)
    expect(redirectResponse.headers.get('location')).toBe(
      'https://example.com/',
    )
    expect(redirectResponse.headers.get('x-content-type-options')).toBe(
      'nosniff',
    )
    expect(redirectResponse.headers.get('x-frame-options')).toBe('DENY')
  })

  it('disables all headers when securityHeaders is false and applies headers to early 403 and 503 responses', async () => {
    const disabledServer = await startServer({
      securityHeaders: false,
    })

    disabledServer.app.get('/raw', (c) => {
      c.header('X-Powered-By', 'KeepMe')
      return c.text('ok')
    })

    const disabledResponse = await fetch(
      `http://${HOST}:${disabledServer.port}/raw`,
    )

    expect(disabledResponse.headers.get('x-content-type-options')).toBeNull()
    expect(disabledResponse.headers.get('x-frame-options')).toBeNull()
    expect(disabledResponse.headers.get('referrer-policy')).toBeNull()
    expect(disabledResponse.headers.get('permissions-policy')).toBeNull()
    expect(disabledResponse.headers.get('x-powered-by')).toBe('KeepMe')

    const guardedServer = await startServer({
      origins: ['https://app.example.com'],
    })

    guardedServer.acceptConnections = false
    const unavailableResponse = await fetch(
      `http://${HOST}:${guardedServer.port}/health`,
    )

    expect(unavailableResponse.status).toBe(503)
    expectBaselineHeaders(unavailableResponse.headers)

    guardedServer.acceptConnections = true

    const rawResponse = await new Promise<string>((resolve, reject) => {
      let data = ''
      const socket = createConnection({ host: HOST, port: guardedServer.port })

      socket.setEncoding('utf8')
      socket.once('connect', () => {
        socket.write(
          `POST /__h HTTP/1.1\r\nHost: ${HOST}:${guardedServer.port}\r\nOrigin: https://app.example.com\r\nOrigin: https://evil.example.com\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`,
        )
      })
      socket.on('data', (chunk: string) => {
        data += chunk
      })
      socket.once('end', () => resolve(data))
      socket.once('error', reject)
    })

    expect(rawResponse).toContain('403 Forbidden')
    expect(rawResponse).toContain('X-Content-Type-Options: nosniff')
    expect(rawResponse).toContain('X-Frame-Options: DENY')
  })

  it('fails closed on CR/LF/control chars, CSP semicolons, invalid HSTS preload, and invalid Permissions-Policy', () => {
    const maliciousInputs = [
      'nosniff\r\nX-Injected: bad',
      'deny\nX-Injected: short',
      'valid\u0000null',
      'nosniff\u2014bad',
    ]

    for (const bad of maliciousInputs) {
      expect(() =>
        resolveSecurityHeaders({ xContentTypeOptions: bad }, false),
      ).toThrow(/printable ASCII/i)
    }

    expect(() =>
      resolveSecurityHeaders(
        {
          permissionsPolicy: {
            camera: ['https://example.com', '*'],
          },
        },
        false,
      ),
    ).toThrow(/cannot be combined/i)

    expect(() =>
      resolveSecurityHeaders(
        {
          permissionsPolicy: {
            camera: ['https://example.com evil'],
          },
        },
        false,
      ),
    ).toThrow(/whitespace/i)

    expect(() =>
      resolveSecurityHeaders(
        {
          contentSecurityPolicy: {
            enabled: true,
            extend: {
              scriptSrc: ["'self'; evil"],
            },
          },
        },
        true,
      ),
    ).toThrow(/semicolon/i)

    expect(() =>
      resolveSecurityHeaders(
        {
          contentSecurityPolicy: {
            enabled: true,
            directives: {
              scriptSrc: [],
            },
          },
        },
        true,
      ),
    ).toThrow(/non-empty/i)

    expect(() =>
      resolveSecurityHeaders(
        {
          strictTransportSecurity: {
            enabled: true,
            maxAge: -1,
          },
        },
        true,
      ),
    ).toThrow(/maxAge/i)

    expect(() =>
      resolveSecurityHeaders(
        {
          strictTransportSecurity: {
            enabled: true,
            maxAge: DEFAULT_HSTS_MAX_AGE_SECONDS,
            includeSubDomains: false,
            preload: true,
          },
        },
        true,
      ),
    ).toThrow(/preload/i)

    expect(() =>
      resolveSecurityHeaders(
        {
          strictTransportSecurity: {
            enabled: true,
            maxAge: 3600,
            includeSubDomains: true,
            preload: true,
          },
        },
        true,
      ),
    ).toThrow(/preload/i)

    expect(() =>
      resolveSecurityHeaders(
        {
          permissionsPolicy: {
            InvalidFeature: [],
          },
        },
        false,
      ),
    ).toThrow(/Permissions-Policy/i)

    const validOptions: SecurityHeadersOptions = {
      crossOriginOpenerPolicy: true,
      crossOriginResourcePolicy: 'cross-origin',
    }
    const resolved = resolveSecurityHeaders(validOptions, false)

    expect(resolved.headers).toContainEqual([
      'Cross-Origin-Opener-Policy',
      'same-origin',
    ])
    expect(resolved.headers).toContainEqual([
      'Cross-Origin-Resource-Policy',
      'cross-origin',
    ])
  })

  it('supports valueless CSP directives, reportTo, directives+extend precedence, and static SPA serving', async () => {
    const resolved = resolveSecurityHeaders(
      {
        contentSecurityPolicy: {
          enabled: true,
          directives: {
            upgradeInsecureRequests: true,
            sandbox: true,
            reportTo: 'csp-endpoint',
            fontSrc: ["'self'"],
          },
          extend: {
            fontSrc: ['https://fonts.gstatic.com'],
          },
        },
      },
      false,
    )
    const cspEntry = resolved.headers.find(
      ([name]) => name === 'Content-Security-Policy',
    )

    expect(cspEntry).toBeDefined()
    const cspDirectives = (cspEntry?.[1] ?? '').split('; ')

    expect(cspDirectives).toContain('upgrade-insecure-requests')
    expect(cspDirectives).toContain('sandbox')
    expect(cspDirectives).toContain('report-to csp-endpoint')
    expect(cspDirectives).toContain(
      "font-src 'self' https://fonts.gstatic.com",
    )

    const sandboxTokens = resolveSecurityHeaders(
      {
        contentSecurityPolicy: {
          enabled: true,
          directives: {
            sandbox: ['allow-scripts', 'allow-same-origin'],
          },
        },
      },
      false,
    ).headers.find(([name]) => name === 'Content-Security-Policy')?.[1]

    expect(sandboxTokens).toContain('sandbox allow-scripts allow-same-origin')

    const tempDir = mkdtempSync(join(tmpdir(), 'tf-sec-static-'))

    try {
      writeFileSync(
        join(tempDir, 'index.html'),
        '<!doctype html><html><body>SPA</body></html>',
      )
      writeFileSync(join(tempDir, 'app.js'), 'console.log("ok")\n')

      vi.stubEnv('NODE_ENV', 'production')
      const staticServer = await startServer({
        origins: [`http://${HOST}`],
        securityHeaders: {
          contentSecurityPolicy: {
            extend: {
              fontSrc: ['https://fonts.gstatic.com'],
            },
          },
        },
      })

      staticServer.static(tempDir, true)

      const assetResponse = await fetch(
        `http://${HOST}:${staticServer.port}/app.js`,
      )

      expect(assetResponse.status).toBe(200)
      expectBaselineHeaders(assetResponse.headers)
      expect(assetResponse.headers.get('strict-transport-security')).toBe(
        DEFAULT_STRICT_TRANSPORT_SECURITY,
      )
      expect(assetResponse.headers.get('content-security-policy')).toContain(
        "font-src 'self' https://fonts.gstatic.com",
      )

      const fallbackResponse = await fetch(
        `http://${HOST}:${staticServer.port}/gh/techstertech/typeferry`,
      )

      expect(fallbackResponse.status).toBe(200)
      expect(await fallbackResponse.text()).toContain('SPA')
      expectBaselineHeaders(fallbackResponse.headers)
      expect(fallbackResponse.headers.get('strict-transport-security')).toBe(
        DEFAULT_STRICT_TRANSPORT_SECURITY,
      )
      expect(fallbackResponse.headers.get('content-security-policy')).toContain(
        "script-src 'self'",
      )
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })
})
