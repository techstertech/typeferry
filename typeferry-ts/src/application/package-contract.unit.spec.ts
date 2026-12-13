import { readFile, readdir } from 'node:fs/promises'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

import * as testApi from '../testing'

const PACKAGE_ROOT = path.resolve(import.meta.dirname, '../..')
const TOOL_IMPORT_PATTERN =
  /from ['"](?:vite|vitest|vitest\/node|esbuild|jiti|tree-kill|eslint|@eslint\/|@eslint-react\/|eslint-|typescript-eslint|prettier|prettier-plugin-|globals|@vitejs\/|@vitest\/|@tailwindcss\/|@rollup\/plugin-babel)/u
const OPTIONAL_NATIVE_STATIC_IMPORT_PATTERN =
  /^\s*import\s+(?!type\b)[\s\S]*?\sfrom\s+['"](?:@capacitor\/core|@simplewebauthn\/browser)['"]/mu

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
    expect(manifest.exports).toHaveProperty('./native')
    expect(manifest.exports).toHaveProperty('./config')
    expect(manifest.exports).toHaveProperty('./eslint')
    expect(manifest.exports).toHaveProperty('./prettier')
    expect(manifest.exports).toHaveProperty('./test')
    expect(manifest.exports).toHaveProperty('./test/browser')
    expect(manifest.exports).toHaveProperty('./test/server')
    expect(manifest.exports).toHaveProperty('./application/audit')
    expect(manifest.exports).toHaveProperty('./application/package-runtime')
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
