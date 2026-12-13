import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { runClean } from './clean'
import { DEFAULT_TYPECHECK_CACHE_DIR, resolveApplicationConfig } from './config'

const temporaryRoots: string[] = []

afterEach(async () => {
  await Promise.all(
    temporaryRoots
      .splice(0)
      .map(root => rm(root, { force: true, recursive: true })),
  )
})

describe('runClean', () => {
  it('removes Vite and managed typecheck cache directories when cacheOnly is true', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'typeferry-clean-'))
    temporaryRoots.push(root)

    const cacheDir = path.join(root, 'node_modules', '.vite')
    const typecheckCacheDir = path.join(root, DEFAULT_TYPECHECK_CACHE_DIR)
    const distDir = path.join(root, 'dist')
    await mkdir(cacheDir, { recursive: true })
    await mkdir(typecheckCacheDir, { recursive: true })
    await mkdir(distDir, { recursive: true })
    await writeFile(path.join(cacheDir, 'deps.json'), '{}')
    await writeFile(path.join(typecheckCacheDir, 'tsconfig.tsbuildinfo'), '{}')
    await writeFile(path.join(distDir, 'bundle.js'), 'export {}\n')

    await runClean(resolveApplicationConfig(root), { cacheOnly: true })

    await expect(access(cacheDir)).rejects.toThrow()
    await expect(access(typecheckCacheDir)).rejects.toThrow()
    await expect(access(distDir)).resolves.toBeUndefined()
  })

  it('removes custom configured typecheck.cacheDir when cacheOnly is true', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'typeferry-clean-'))
    temporaryRoots.push(root)

    const customCacheDir = path.join(root, '.cache', 'custom-typecheck')
    const distDir = path.join(root, 'dist')
    await mkdir(customCacheDir, { recursive: true })
    await mkdir(distDir, { recursive: true })
    await writeFile(path.join(customCacheDir, 'app.tsbuildinfo'), '{}')
    await writeFile(path.join(distDir, 'bundle.js'), 'export {}\n')

    await runClean(
      resolveApplicationConfig(root, {
        typecheck: { cacheDir: '.cache/custom-typecheck' },
      }),
      { cacheOnly: true },
    )

    await expect(access(customCacheDir)).rejects.toThrow()
    await expect(access(distDir)).resolves.toBeUndefined()
  })

  it('removes Vite cache, typecheck cache, and build output when cacheOnly is false', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'typeferry-clean-'))
    temporaryRoots.push(root)

    const cacheDir = path.join(root, 'node_modules', '.vite')
    const typecheckCacheDir = path.join(root, DEFAULT_TYPECHECK_CACHE_DIR)
    const distDir = path.join(root, 'dist')
    await mkdir(cacheDir, { recursive: true })
    await mkdir(typecheckCacheDir, { recursive: true })
    await mkdir(distDir, { recursive: true })
    await writeFile(path.join(cacheDir, 'deps.json'), '{}')
    await writeFile(path.join(typecheckCacheDir, 'tsconfig.tsbuildinfo'), '{}')
    await writeFile(path.join(distDir, 'bundle.js'), 'export {}\n')

    await runClean(resolveApplicationConfig(root), { cacheOnly: false })

    await expect(access(cacheDir)).rejects.toThrow()
    await expect(access(typecheckCacheDir)).rejects.toThrow()
    await expect(access(distDir)).rejects.toThrow()
  })
})
