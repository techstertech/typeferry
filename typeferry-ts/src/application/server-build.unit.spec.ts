import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

import { resolveApplicationConfig } from './config'
import {
  checkServerBundleSyntax,
  createServerBuildOptions,
} from './server-build'

describe('server build helpers', () => {
  it('always externalizes vite without duplicates and sets utf8 and keepNames defaults', () => {
    const config = resolveApplicationConfig('/tmp/sample-app', {
      build: {
        server: {
          external: ['sharp', 'vite', 'mongodb'],
        },
      },
    })

    const options = createServerBuildOptions(config)

    expect(options.charset).toBe('utf8')
    expect(options.keepNames).toBe(true)
    expect(options.external).toEqual(['vite', 'sharp', 'mongodb'])
  })

  it('checks emitted server bundle syntax with node --check', async () => {
    const workspace = await mkdtemp(
      path.join(os.tmpdir(), 'typeferry-server-check-'),
    )
    try {
      const validFile = path.join(workspace, 'valid.cjs')
      const invalidFile = path.join(workspace, 'invalid.cjs')

      await writeFile(validFile, 'module.exports = { ok: true }\n')
      await writeFile(invalidFile, 'const broken = (\n')

      await expect(checkServerBundleSyntax(validFile)).resolves.toBeUndefined()
      await expect(checkServerBundleSyntax(invalidFile)).rejects.toThrow()
    } finally {
      await rm(workspace, { force: true, recursive: true })
    }
  })
})
