import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  addMigrationImport,
  createMigrationFile,
  generateMigrationIndexContent,
  isMigrationSourceFilename,
  listMigrationFiles,
  toMigrationSlug,
} from './migration-scaffold'

describe('mongodb migration scaffold helpers', () => {
  const temporaryDirs: string[] = []

  afterEach(async () => {
    await Promise.all(
      temporaryDirs
        .splice(0)
        .map(dir => fs.rm(dir, { recursive: true, force: true })),
    )
  })

  it.each([
    ['3000-third.ts', true],
    ['3000_third.js', true],
    ['3000-third.integration.spec.ts', false],
    ['3000-third.unit.spec.ts', false],
    ['helper.ts', false],
    ['3000-types.d.ts', false],
    ['index.ts', false],
  ])('classifies %s as migration source: %s', (filename, expected) => {
    expect(isMigrationSourceFilename(filename)).toBe(expected)
  })

  it('normalizes migration slugs and rejects empty input', () => {
    expect(toMigrationSlug('  Add Users & Indexes! ')).toBe('add-users-indexes')
    expect(() => toMigrationSlug('---')).toThrow(
      'Migration name must contain at least one ASCII letter or digit.',
    )
  })

  it('appends imports idempotently without reordering existing entries', () => {
    const existing = [
      "import './2000-second'",
      "import './1000-first'",
      '',
    ].join('\n')

    const appended = addMigrationImport(existing, '3000-third.ts')
    expect(appended).toBe(
      [
        "import './2000-second'",
        "import './1000-first'",
        "import './3000-third'",
        '',
      ].join('\n'),
    )
    expect(addMigrationImport(appended, '3000-third.ts')).toBe(appended)
  })

  it('generates sorted static barrel contents from filenames', () => {
    expect(
      generateMigrationIndexContent([
        '2000-second.ts',
        'index.ts',
        'helper.ts',
        '1000-first.ts',
      ]),
    ).toBe("import './1000-first'\nimport './2000-second'\n")
  })

  it('creates migration files, appends to index.ts, and lists source files', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'typeferry-migrate-'))
    temporaryDirs.push(dir)

    await fs.writeFile(
      path.join(dir, 'index.ts'),
      "import './2000-second'\nimport './1000-first'\n",
      'utf8',
    )

    const created = await createMigrationFile({
      name: 'third migration',
      dir,
      importPath: '@/server/migrator',
      symbol: 'Migrator',
      timestamp: 3000,
    })

    expect(created).toEqual({
      filePath: path.resolve(dir, '3000-third-migration.ts'),
      fileName: '3000-third-migration.ts',
      indexPath: path.join(dir, 'index.ts'),
      timestamp: 3000,
      slug: 'third-migration',
    })

    const source = await fs.readFile(created.filePath, 'utf8')
    expect(source).toContain("import { Migrator } from '@/server/migrator'")
    expect(source).toContain(
      "Migrator.addMigration(3000, 'third-migration', async () => {})",
    )

    const index = await fs.readFile(created.indexPath, 'utf8')
    expect(index).toBe(
      "import './2000-second'\nimport './1000-first'\nimport './3000-third-migration'\n",
    )

    expect(listMigrationFiles(dir)).toEqual([
      path.join(dir, '3000-third-migration.ts'),
    ])
  })
})
