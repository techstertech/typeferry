import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { resolveApplicationConfig } from './config'
import { runMigrateCreate } from './migrate'

describe('runMigrateCreate', () => {
  const temporaryRoots: string[] = []

  afterEach(async () => {
    vi.restoreAllMocks()
    await Promise.all(
      temporaryRoots
        .splice(0)
        .map(dir => fs.rm(dir, { recursive: true, force: true })),
    )
  })

  it('creates a migration in the configured directory and appends to index.ts', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'typeferry-app-mig-'))
    temporaryRoots.push(root)

    const config = resolveApplicationConfig(root, {
      migrations: {
        dir: 'db/migrations',
        importPath: '@/db/migrator',
        symbol: 'Registry',
      },
    })

    const writeSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true)

    const created = await runMigrateCreate(config, {
      name: 'add index',
      timestamp: 4200,
    })

    expect(created.filePath).toBe(
      path.resolve(root, 'db/migrations', '4200-add-index.ts'),
    )
    expect(await fs.readFile(created.filePath, 'utf8')).toContain(
      "import { Registry } from '@/db/migrator'",
    )
    expect(await fs.readFile(created.indexPath, 'utf8')).toBe(
      "import './4200-add-index'\n",
    )
    expect(writeSpy).toHaveBeenCalledWith(
      expect.stringContaining('4200-add-index.ts'),
    )
  })
})
