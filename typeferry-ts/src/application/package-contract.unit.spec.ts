import { readFile, readdir } from 'node:fs/promises'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

import * as testApi from '../testing'

const PACKAGE_ROOT = path.resolve(import.meta.dirname, '../..')
const TOOL_IMPORT_PATTERN =
  /from ['"](?:vite|vitest|vitest\/node|esbuild|jiti|tree-kill|eslint|@eslint\/|@eslint-react\/|eslint-|typescript-eslint|prettier|prettier-plugin-|globals|@vitejs\/|@vitest\/|@tailwindcss\/|@rollup\/plugin-babel)/u
const OPTIONAL_NATIVE_STATIC_IMPORT_PATTERN =
  /^\s*import\s+(?!type\b)[\s\S]*?\sfrom\s+['"](?:@capacitor\/core|@simplewebauthn\/browser)['"]/mu
const SERVER_OR_MONGODB_TYPE_LEAK_PATTERN =
  /\bfrom\s+['"](?:mongodb|zod|node:[^'"]+|[^'"]*\/server(?:\/[^'"]*)?|(?:\.\.?\/)+mongodb\/live\/types|\.\.?\/types)['"]/u

describe('application package contract', () => {
  it('publishes the CLI and additive application exports', async () => {
    const manifest = JSON.parse(
      await readFile(path.join(PACKAGE_ROOT, 'package.json'), 'utf8'),
    ) as {
      readonly bin?: Record<string, string>
      readonly exports?: Record<string, unknown>
    }

    expect(manifest.bin?.['typeferry']).toBe('dist/cli/index.js')
    expect(manifest.exports).toHaveProperty('./auth/client')
    expect(manifest.exports).toHaveProperty('./auth/server')
    expect(manifest.exports).toHaveProperty('./auth/server/webauthn')
    expect(manifest.exports).toHaveProperty('./server/http')
    expect(manifest.exports).toHaveProperty('./native')
    expect(manifest.exports).toHaveProperty('./config')
    expect(manifest.exports).toHaveProperty('./eslint')
    expect(manifest.exports).toHaveProperty('./prettier')
    expect(manifest.exports).toHaveProperty('./test')
    expect(manifest.exports).toHaveProperty('./test/browser')
    expect(manifest.exports).toHaveProperty('./test/server')
    expect(manifest.exports).toHaveProperty('./offline')
    expect(manifest.exports).toHaveProperty('./sync')
    expect(manifest.exports).toHaveProperty('./pwa')
    expect(manifest.exports).toHaveProperty('./pwa/sw')
    expect(manifest.exports).toHaveProperty('./application/audit')
    expect(manifest.exports).toHaveProperty('./application/package-runtime')
    expect(manifest.exports).toHaveProperty('./application/pwa-build')
    expect(manifest.exports).toHaveProperty('./minimongo')
    expect(manifest.exports).toHaveProperty('./sqlite')
    expect(manifest.exports).toHaveProperty('./sqlite/server')
    expect(manifest.exports).toHaveProperty('./sqlite/react')
  })

  it('mirrors the installed Vitest API and browser test helpers', () => {
    expect(testApi.describe).toBeTypeOf('function')
    expect(testApi.expect).toBeTypeOf('function')
    expect(testApi.vi).toBeTypeOf('object')
    expect(testApi.toBrowserPagePoint).toBeTypeOf('function')
  })

  it('keeps application tooling out of existing runtime source', async () => {
    const sourceFiles = await collectSourceFiles(path.join(PACKAGE_ROOT, 'src'))
    const runtimeFiles = sourceFiles.filter(
      file =>
        !file.includes('/application/') &&
        !file.includes('/cli/') &&
        !file.includes('/test/') &&
        !file.includes('/testing/') &&
        !/\.(?:(?:unit|integration|browser)\.spec|test)\.tsx?$/u.test(file),
    )

    const violations: string[] = []
    for (const file of runtimeFiles) {
      const source = await readFile(file, 'utf8')
      if (TOOL_IMPORT_PATTERN.test(source)) {
        violations.push(path.relative(PACKAGE_ROOT, file))
      }
    }

    expect(violations).toEqual([])
  })

  it('keeps static runtime imports of @capacitor/core and @simplewebauthn/browser out of web native and react source', async () => {
    const sourceFiles = await collectSourceFiles(path.join(PACKAGE_ROOT, 'src'))
    const webClientFiles = sourceFiles.filter(
      file =>
        (file.includes('/src/native/') || file.includes('/src/react/')) &&
        !/\.(?:(?:unit|integration|browser)\.spec|test)\.tsx?$/u.test(file),
    )

    const violations: string[] = []
    for (const file of webClientFiles) {
      const source = await readFile(file, 'utf8')
      if (OPTIONAL_NATIVE_STATIC_IMPORT_PATTERN.test(source)) {
        violations.push(path.relative(PACKAGE_ROOT, file))
      }
    }

    expect(violations).toEqual([])
  })

  it('keeps react and browser-safe live modules isolated from mongodb, server, and NodeJS types', async () => {
    const sourceFiles = await collectSourceFiles(path.join(PACKAGE_ROOT, 'src'))
    const browserLiveFiles = new Set([
      'src/mongodb/live/client.ts',
      'src/mongodb/live/client-types.ts',
      'src/mongodb/live/canonical-id.ts',
      'src/mongodb/live/window.ts',
    ])
    const browserSafeFiles = sourceFiles.filter(file => {
      const relative = path.relative(PACKAGE_ROOT, file).split(path.sep).join('/')
      if (/\.(?:(?:unit|integration|browser)\.spec|test|type-test)\.tsx?$/u.test(relative)) {
        return false
      }
      return (
        relative.startsWith('src/react/') ||
        relative.startsWith('src/offline/') ||
        relative.startsWith('src/sync/') ||
        relative.startsWith('src/pwa/') ||
        browserLiveFiles.has(relative)
      )
    })

    const importViolations: string[] = []
    for (const file of browserSafeFiles) {
      const source = await readFile(file, 'utf8')
      if (SERVER_OR_MONGODB_TYPE_LEAK_PATTERN.test(source)) {
        importViolations.push(path.relative(PACKAGE_ROOT, file))
      }
    }

    const clientFiles = sourceFiles.filter(file => {
      const relative = path.relative(PACKAGE_ROOT, file).split(path.sep).join('/')
      return (
        relative.startsWith('src/client/') &&
        !/\.(?:(?:unit|integration|browser)\.spec|test|type-test)\.tsx?$/u.test(relative)
      )
    })
    const nodeGlobalViolations: string[] = []
    for (const file of clientFiles) {
      const source = await readFile(file, 'utf8')
      if (/\bNodeJS\b/u.test(source)) {
        nodeGlobalViolations.push(path.relative(PACKAGE_ROOT, file))
      }
    }

    expect(importViolations).toEqual([])
    expect(nodeGlobalViolations).toEqual([])
  })
})

async function collectSourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true })
  const files = await Promise.all(
    entries.map(async entry => {
      const entryPath = path.join(directory, entry.name)
      if (entry.isDirectory()) return collectSourceFiles(entryPath)
      return entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')
        ? [entryPath]
        : []
    }),
  )

  return files.flat()
}
