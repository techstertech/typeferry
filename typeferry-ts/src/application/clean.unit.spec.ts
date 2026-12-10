import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { runClean } from './clean'
import { resolveApplicationConfig } from './config'

const temporaryRoots: string[] = []

afterEach(async () => {
  await Promise.all(
    temporaryRoots
      .splice(0)
      .map(root => rm(root, { force: true, recursive: true })),
  )
})

describe('runClean', () => {
  it('removes only the Vite cache directory when cacheOnly is true', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'typeferry-clean-'))
    temporaryRoots.push(root)

    const cacheDir = path.join(root, 'node_modules', '.vite')
    const distDir = path.join(root, 'dist')
    await mkdir(cacheDir, { recursive: true })
    await mkdir(distDir, { recursive: true })
    await writeFile(path.join(cacheDir, 'deps.json'), '{}')
    await writeFile(path.join(distDir, 'bundle.js'), 'export {}\n')

    await runClean(resolveApplicationConfig(root), { cacheOnly: true })

    await expect(access(cacheDir)).rejects.toThrow()
    await expect(access(distDir)).resolves.toBeUndefined()
  })

  it('removes both the Vite cache and build output when cacheOnly is false', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'typeferry-clean-'))
    temporaryRoots.push(root)

    const cacheDir = path.join(root, 'node_modules', '.vite')
    const distDir = path.join(root, 'dist')
    await mkdir(cacheDir, { recursive: true })
    await mkdir(distDir, { recursive: true })
    await writeFile(path.join(cacheDir, 'deps.json'), '{}')
    await writeFile(path.join(distDir, 'bundle.js'), 'export {}\n')

    await runClean(resolveApplicationConfig(root), { cacheOnly: false })

    await expect(access(cacheDir)).rejects.toThrow()
    await expect(access(distDir)).rejects.toThrow()
  })
})
