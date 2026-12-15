import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { resolveApplicationConfig } from './config'
import {
  buildPwaServiceWorker,
  collectPwaShellWarmUrls,
  createPwaVitePlugin,
  resolveBuildRevision,
} from './pwa-build'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'typeferry-pwa-build-'))
  tempDirs.push(dir)
  return dir
}

describe('pwa build tooling', () => {
  afterEach(async () => {
    await Promise.all(
      tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })),
    )
  })

  it('resolves revision from COMMIT_SHA, commit artifact, and rejects malformed SHAs', async () => {
    const dir = await makeTempDir()
    const validSha = 'a'.repeat(40)
    const artifactSha = 'b'.repeat(40)

    await expect(
      resolveBuildRevision(dir, {
        environment: { COMMIT_SHA: `  ${validSha}\n` },
      }),
    ).resolves.toBe(validSha)

    await writeFile(path.join(dir, 'commit'), `${artifactSha}\n`)
    await expect(
      resolveBuildRevision(dir, { environment: {} }),
    ).resolves.toBe(artifactSha)

    await expect(
      resolveBuildRevision(dir, {
        environment: { COMMIT_SHA: 'not-a-sha' },
      }),
    ).rejects.toThrow('Invalid COMMIT_SHA revision')
  })

  it('collects index assets, contained CSS fonts, and matched root assets while applying excludePatterns', async () => {
    const dir = await makeTempDir()
    await mkdir(path.join(dir, 'assets'), { recursive: true })

    await writeFile(
      path.join(dir, 'index.html'),
      `<!doctype html><html><head>
        <link rel="stylesheet" href="/assets/app-123.css" />
        <script type="module" src="/assets/main-456.js"></script>
      </head></html>`,
    )
    await writeFile(
      path.join(dir, 'assets', 'app-123.css'),
      `
        @font-face { src: url('./inter-latin-400.woff2') format('woff2'); }
        @font-face { src: url('./inter-cyrillic-400.woff2') format('woff2'); }
        .bg { background: url('./hero.png'); }
      `,
    )
    await writeFile(path.join(dir, 'manifest.webmanifest'), '{}')
    await writeFile(path.join(dir, 'pwa-icon-192.png'), 'png')
    await writeFile(path.join(dir, 'unrelated.txt'), 'skip')

    const urls = await collectPwaShellWarmUrls(dir, {
      rootAssetPatterns: [/^pwa-icon-[^/]+\.png$/u],
      excludePatterns: [/cyrillic/u],
      extra: ['/offline'],
    })

    expect(urls).toEqual([
      '/assets/app-123.css',
      '/assets/inter-latin-400.woff2',
      '/assets/main-456.js',
      '/index.html',
      '/manifest.webmanifest',
      '/offline',
      '/pwa-icon-192.png',
    ])
  })

  it('bundles the configured service worker with injected warm URLs for web target and skips ios', async () => {
    const root = await makeTempDir()
    await mkdir(path.join(root, 'client'), { recursive: true })
    await mkdir(path.join(root, 'dist/client/assets'), { recursive: true })

    await writeFile(
      path.join(root, 'client/sw.ts'),
      `declare const __COMMIT_HASH__: string
declare const __OFFLINE_SHELL_WARM_URLS__: readonly string[]
globalThis.__SW_TEST__ = { hash: __COMMIT_HASH__, urls: __OFFLINE_SHELL_WARM_URLS__ }
`,
    )
    await writeFile(
      path.join(root, 'dist/client/index.html'),
      `<script type="module" src="/assets/main-abc.js"></script>`,
    )

    const resolved = resolveApplicationConfig(root, {
      build: {
        pwa: {
          enabled: true,
        },
      },
    })

    await buildPwaServiceWorker(resolved, 'ios')
    await expect(
      readFile(path.join(root, 'dist/client/sw.js'), 'utf8'),
    ).rejects.toThrow()

    await buildPwaServiceWorker(resolved, 'web')
    const bundle = await readFile(path.join(root, 'dist/client/sw.js'), 'utf8')
    expect(bundle).toContain('/index.html')
    expect(bundle).toContain('/assets/main-abc.js')
  })

  it('collects matching subdirectory assetPatterns and bundles via createPwaVitePlugin with deterministic content hash', async () => {
    const root = await makeTempDir()
    const outDir = path.join(root, 'dist')
    await mkdir(path.join(root, 'src'), { recursive: true })
    await mkdir(path.join(outDir, 'assets'), { recursive: true })

    await writeFile(
      path.join(root, 'src/sw.ts'),
      `declare const __COMMIT_HASH__: string
declare const __OFFLINE_SHELL_WARM_URLS__: readonly string[]
globalThis.__VITE_PWA__ = { revision: __COMMIT_HASH__, urls: __OFFLINE_SHELL_WARM_URLS__ }
`,
    )
    await writeFile(path.join(outDir, 'index.html'), '<html><body>app</body></html>')
    await writeFile(path.join(outDir, 'manifest.webmanifest'), '{"name":"app"}')
    await writeFile(path.join(outDir, 'assets/app-1234abcd.js'), 'console.log(1)')
    await writeFile(path.join(outDir, 'assets/ignored-1234abcd.js'), 'console.log(2)')

    const collected = await collectPwaShellWarmUrls(outDir, {
      excludePatterns: [/^\/index\.html$/u],
      extra: ['/'],
      assetPatterns: [/^assets\/app-[a-z0-9]+\.js$/u],
    })
    expect(collected).toEqual([
      '/',
      '/assets/app-1234abcd.js',
      '/manifest.webmanifest',
    ])

    const plugin = createPwaVitePlugin({
      swEntry: 'src/sw.ts',
      warmUrls: {
        excludePatterns: [/^\/index\.html$/u],
        extra: ['/'],
        assetPatterns: [/^assets\/app-[a-z0-9]+\.js$/u],
      },
    })
    plugin.configResolved({ root, build: { outDir: 'dist' } })
    await plugin.closeBundle()

    const swBundle = await readFile(path.join(outDir, 'sw.js'), 'utf8')
    expect(swBundle).toContain('/assets/app-1234abcd.js')
    expect(swBundle).not.toContain('ignored-1234abcd.js')
    expect(swBundle).toMatch(/revision:"[0-9a-f]{16}"/u)
  })

  it('rejects service worker entries or output files that escape root/outDir', async () => {
    const root = await makeTempDir()
    const outDir = path.join(root, 'dist')
    await mkdir(path.join(root, 'client'), { recursive: true })
    await mkdir(outDir, { recursive: true })
    await writeFile(path.join(root, 'client/sw.ts'), 'export {}\n')

    const traversalOutfile = createPwaVitePlugin({
      swEntry: 'client/sw.ts',
      swOutFile: '../escaped-sw.js',
    })
    traversalOutfile.configResolved({ root, build: { outDir: 'dist' } })
    await expect(traversalOutfile.closeBundle()).rejects.toThrow('escapes')

    const traversalEntry = createPwaVitePlugin({
      swEntry: '../outside-sw.ts',
      swOutFile: 'sw.js',
    })
    traversalEntry.configResolved({ root, build: { outDir: 'dist' } })
    await expect(traversalEntry.closeBundle()).rejects.toThrow('escapes')
  })
})
