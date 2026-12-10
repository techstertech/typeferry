import { readFile, stat } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import type { Browser } from 'playwright'

import type { ResolvedApplicationConfig } from './config'

const LISTEN_HOST = '127.0.0.1'
const DEFAULT_SMOKE_SETTLE_MS = 2_000
const DEFAULT_FATAL_HEADING = 'Something went wrong'

const CONTENT_TYPES = new Map([
  ['.css', 'text/css; charset=utf-8'],
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.png', 'image/png'],
  ['.svg', 'image/svg+xml'],
  ['.wasm', 'application/wasm'],
  ['.webmanifest', 'application/manifest+json'],
  ['.woff2', 'font/woff2'],
])

/** Options accepted by {@link runClientSmoke}. */
export interface RunClientSmokeOptions {
  readonly dir?: string
  readonly settleMs?: number
  readonly fatalHeading?: string
}

interface PlaywrightModuleLike {
  readonly chromium?: {
    launch(): Promise<Browser>
  }
  readonly default?: {
    readonly chromium?: {
      launch(): Promise<Browser>
    }
  }
}

async function loadPlaywright(applicationRoot: string) {
  let imported: PlaywrightModuleLike
  try {
    const applicationRequire = createRequire(
      path.join(applicationRoot, 'package.json'),
    )
    const resolvedPath = applicationRequire.resolve('playwright')
    imported = (await import(
      pathToFileURL(resolvedPath).href
    )) as PlaywrightModuleLike
  } catch {
    imported = (await import('playwright')) as unknown as PlaywrightModuleLike
  }

  const chromium = imported.chromium ?? imported.default?.chromium
  if (!chromium) {
    throw new Error('Playwright chromium launcher is unavailable.')
  }
  return chromium
}

function resolveAssetPath(buildRoot: string, requestUrl: string): string | null {
  const pathname = new URL(requestUrl, 'http://localhost').pathname
  const candidate = path.resolve(buildRoot, `.${pathname}`)
  if (
    candidate !== buildRoot &&
    !candidate.startsWith(`${buildRoot}${path.sep}`)
  ) {
    return null
  }
  return candidate
}

async function serveBuild(
  buildRoot: string,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const assetPath = resolveAssetPath(buildRoot, request.url ?? '/')
  if (!assetPath || request.url?.startsWith('/__h')) {
    response.writeHead(404).end()
    return
  }

  let responsePath = assetPath
  try {
    if ((await stat(responsePath)).isDirectory()) {
      responsePath = path.join(responsePath, 'index.html')
    }
  } catch {
    responsePath = path.join(buildRoot, 'index.html')
  }

  try {
    const body = await readFile(responsePath)
    response.writeHead(200, {
      'content-type':
        CONTENT_TYPES.get(path.extname(responsePath)) ??
        'application/octet-stream',
    })
    response.end(body)
  } catch {
    response.writeHead(404).end()
  }
}

/**
 * Serves the compiled client bundle on a temporary loopback HTTP server and
 * loads `/` in headless Chromium, verifying zero uncaught `pageerror`s and no
 * visible fatal error boundary.
 */
export async function runClientSmoke(
  config: ResolvedApplicationConfig,
  options: RunClientSmokeOptions = {},
): Promise<void> {
  const buildRoot = path.resolve(
    config.root,
    options.dir ??
      process.env['CLIENT_BUILD_ROOT'] ??
      path.join(config.paths.output, 'client'),
  )
  const settleMs = options.settleMs ?? DEFAULT_SMOKE_SETTLE_MS
  const fatalHeading = options.fatalHeading ?? DEFAULT_FATAL_HEADING

  const server = createServer((request, response) => {
    void serveBuild(buildRoot, request, response)
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, LISTEN_HOST, () => resolve())
  })

  let browser: Browser | undefined

  try {
    const address = server.address()
    if (!address || typeof address === 'string') {
      throw new Error(
        'Production client smoke server did not expose a TCP port.',
      )
    }

    const chromium = await loadPlaywright(config.root)
    browser = await chromium.launch()
    const page = await browser.newPage()
    const pageErrors: string[] = []
    page.on('pageerror', (error) => pageErrors.push(error.message))

    await page.goto(`http://${LISTEN_HOST}:${address.port}/`, {
      waitUntil: 'domcontentloaded',
    })
    await page.waitForTimeout(settleMs)

    const renderedFatalBoundary = fatalHeading
      ? await page
          .getByRole('heading', { name: fatalHeading })
          .isVisible()
          .catch(() => false)
      : false

    if (renderedFatalBoundary || pageErrors.length > 0) {
      throw new Error(
        `Compiled client failed during boot: ${pageErrors.join('; ') || 'fatal boundary rendered'}`,
      )
    }
  } finally {
    await browser?.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}
