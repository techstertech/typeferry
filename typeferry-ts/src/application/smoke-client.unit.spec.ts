import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

import { resolveApplicationConfig } from './config'
import { runClientSmoke } from './smoke-client'

describe('runClientSmoke', () => {
  it('passes when a compiled client page boots with no errors or fatal boundary', async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'typeferry-smoke-'))
    try {
      const clientDir = path.join(workspace, 'dist', 'client')
      await mkdir(clientDir, { recursive: true })
      await writeFile(
        path.join(clientDir, 'index.html'),
        '<!doctype html><html><body><main><h1>Healthy App</h1></main></body></html>',
      )

      const config = resolveApplicationConfig(workspace)
      await expect(
        runClientSmoke(config, { settleMs: 25 }),
      ).resolves.toBeUndefined()
    } finally {
      await rm(workspace, { force: true, recursive: true })
    }
  })

  it('fails when the booted page emits an uncaught pageerror', async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'typeferry-smoke-'))
    try {
      const clientDir = path.join(workspace, 'dist', 'client')
      await mkdir(clientDir, { recursive: true })
      await writeFile(
        path.join(clientDir, 'index.html'),
        '<!doctype html><html><body><script>throw new Error("boom-smoke")</script></body></html>',
      )

      const config = resolveApplicationConfig(workspace)
      await expect(runClientSmoke(config, { settleMs: 25 })).rejects.toThrow(
        'boom-smoke',
      )
    } finally {
      await rm(workspace, { force: true, recursive: true })
    }
  })

  it('fails when the booted page renders the fatal error boundary heading', async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'typeferry-smoke-'))
    try {
      const clientDir = path.join(workspace, 'dist', 'client')
      await mkdir(clientDir, { recursive: true })
      await writeFile(
        path.join(clientDir, 'index.html'),
        '<!doctype html><html><body><h1>Something went wrong</h1></body></html>',
      )

      const config = resolveApplicationConfig(workspace)
      await expect(runClientSmoke(config, { settleMs: 25 })).rejects.toThrow(
        'fatal boundary rendered',
      )
    } finally {
      await rm(workspace, { force: true, recursive: true })
    }
  })
})
