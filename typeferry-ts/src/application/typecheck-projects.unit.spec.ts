import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { resolveApplicationConfig } from './config'
import {
  collectChangedFilesForTypecheck,
  filterProjectsByFiles,
  resolveTypecheckProjectSpecs,
} from './typecheck-projects'

const temporaryRoots: string[] = []

afterEach(async () => {
  await Promise.all(
    temporaryRoots
      .splice(0)
      .map(root => rm(root, { force: true, recursive: true })),
  )
})

async function createTempRoot(prefix = 'typeferry-tsc-projects-'): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix))
  temporaryRoots.push(root)
  return root
}

function runGit(cwd: string, args: readonly string[]): string {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: process.env,
  })
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`)
  }
  return result.stdout
}

describe('typecheck project and group resolution', () => {
  it('enriches auto-discovered default projects and preserves configured overrides', async () => {
    const root = await createTempRoot()
    await writeFile(path.join(root, 'tsconfig.json'), '{}')
    await writeFile(path.join(root, 'tsconfig.develop.json'), '{}')

    const config = resolveApplicationConfig(root, {
      typecheck: {
        maxOldSpaceSizeMb: 4096,
        projects: [
          {
            path: './tsconfig.json',
            name: 'runtime',
            groups: ['runtime', 'ci'],
            maxOldSpaceSizeMb: 2048,
            mode: 'build',
          },
          {
            path: 'tsconfig.tests.json',
            name: 'tests',
            groups: ['ci'],
            engine: 'tsgo',
            incremental: false,
          },
        ],
      },
    })

    expect(resolveTypecheckProjectSpecs(config)).toEqual([
      {
        path: 'tsconfig.json',
        name: 'runtime',
        groups: ['runtime', 'ci'],
        mode: 'build',
        engine: 'tsc',
        incremental: true,
        maxOldSpaceSizeMb: 2048,
      },
      {
        path: 'tsconfig.develop.json',
        name: 'tsconfig.develop.json',
        groups: [],
        mode: 'noEmit',
        engine: 'tsc',
        incremental: true,
        maxOldSpaceSizeMb: 4096,
      },
      {
        path: 'tsconfig.tests.json',
        name: 'tests',
        groups: ['ci'],
        mode: 'noEmit',
        engine: 'tsgo',
        incremental: false,
        maxOldSpaceSizeMb: 4096,
      },
    ])
  })

  it('filters projects by named groups, defaultGroup, and CLI overrides', async () => {
    const root = await createTempRoot()
    await writeFile(path.join(root, 'tsconfig.json'), '{}')

    const config = resolveApplicationConfig(root, {
      typecheck: {
        projects: [
          { path: 'tsconfig.json', name: 'runtime', groups: ['runtime'] },
          { path: 'tsconfig.unit.json', name: 'unit', groups: ['unit-tests'] },
          { path: 'tsconfig.e2e.json', name: 'e2e' },
        ],
        groups: {
          fast: ['runtime', 'unit'],
          heavy: ['tsconfig.e2e.json', 'tsconfig.extra.json'],
        },
        defaultGroup: 'fast',
      },
    })

    // Default group applies when no CLI --group is provided.
    expect(resolveTypecheckProjectSpecs(config).map(p => p.path)).toEqual([
      'tsconfig.json',
      'tsconfig.unit.json',
    ])

    // Explicit CLI groups override defaultGroup and deduplicate union in order.
    expect(
      resolveTypecheckProjectSpecs(config, {
        groups: ['unit-tests', 'heavy', 'unit-tests'],
        engine: 'tsgo',
        cache: false,
      }).map(p => ({ path: p.path, engine: p.engine, incremental: p.incremental })),
    ).toEqual([
      { path: 'tsconfig.unit.json', engine: 'tsgo', incremental: false },
      { path: 'tsconfig.e2e.json', engine: 'tsgo', incremental: false },
      { path: 'tsconfig.extra.json', engine: 'tsgo', incremental: false },
    ])

    expect(() =>
      resolveTypecheckProjectSpecs(config, { groups: ['unknown'] }),
    ).toThrow(/Unknown typecheck group "unknown"/u)
  })

  it('rejects groups referencing unknown non-json project identifiers', async () => {
    const root = await createTempRoot()
    const config = resolveApplicationConfig(root, {
      typecheck: {
        groups: { broken: ['nonexistent-project'] },
      },
    })

    expect(() =>
      resolveTypecheckProjectSpecs(config, { groups: ['broken'] }),
    ).toThrow(/nonexistent-project/u)
  })
})

describe('file ownership mapping and git change discovery', () => {
  it('maps touched files, extends chains, package.json, and project references to owning projects', async () => {
    const root = await createTempRoot()
    await mkdir(path.join(root, 'server/src'), { recursive: true })
    await mkdir(path.join(root, 'server/tests'), { recursive: true })
    await writeFile(path.join(root, 'package.json'), '{"name":"fixture"}')
    await writeFile(
      path.join(root, 'tsconfig.base.json'),
      JSON.stringify({ compilerOptions: { strict: true } }),
    )
    await writeFile(
      path.join(root, 'tsconfig.runtime.json'),
      JSON.stringify({
        extends: './tsconfig.base.json',
        compilerOptions: { composite: true, outDir: './dist/runtime' },
        include: ['server/src/**/*.ts'],
      }),
    )
    await writeFile(
      path.join(root, 'tsconfig.tests.json'),
      JSON.stringify({
        include: ['server/tests/**/*.ts'],
        references: [{ path: './tsconfig.runtime.json' }],
      }),
    )
    await writeFile(
      path.join(root, 'tsconfig.standalone.json'),
      JSON.stringify({
        include: ['standalone/**/*.ts'],
      }),
    )
    await mkdir(path.join(root, 'standalone'), { recursive: true })
    await writeFile(path.join(root, 'standalone/tool.ts'), 'export const t = 1\n')
    await writeFile(path.join(root, 'server/src/app.ts'), 'export const a = 1\n')
    await writeFile(path.join(root, 'server/tests/app.test.ts'), 'export const b = 2\n')
    await writeFile(path.join(root, 'README.md'), '# Docs\n')

    const config = resolveApplicationConfig(root, {
      typecheck: {
        projects: [
          'tsconfig.runtime.json',
          'tsconfig.tests.json',
          'tsconfig.standalone.json',
        ],
      },
    })
    const specs = resolveTypecheckProjectSpecs(config)

    // Test file selects only the test project.
    expect(
      filterProjectsByFiles(root, specs, [
        path.join(root, 'server/tests/app.test.ts'),
      ]).map(p => p.path),
    ).toEqual(['tsconfig.tests.json'])

    // Runtime file selects runtime plus dependent referenced test project, not standalone.
    expect(
      filterProjectsByFiles(root, specs, [
        path.join(root, 'server/src/app.ts'),
      ]).map(p => p.path),
    ).toEqual(['tsconfig.runtime.json', 'tsconfig.tests.json'])

    // Modifying tsconfig.base.json affects extending project and its dependents.
    expect(
      filterProjectsByFiles(root, specs, [
        path.join(root, 'tsconfig.base.json'),
      ]).map(p => p.path),
    ).toEqual(['tsconfig.runtime.json', 'tsconfig.tests.json'])

    // Non-TypeScript file matches zero projects.
    expect(
      filterProjectsByFiles(root, specs, [path.join(root, 'README.md')]),
    ).toEqual([])

    // Deleted TypeScript file falls back to all candidate projects.
    expect(
      filterProjectsByFiles(root, specs, [
        path.join(root, 'server/src/deleted.ts'),
      ]).map(p => p.path),
    ).toEqual([
      'tsconfig.runtime.json',
      'tsconfig.tests.json',
      'tsconfig.standalone.json',
    ])

    // Root package.json change falls back to all candidate projects.
    expect(
      filterProjectsByFiles(root, specs, [path.join(root, 'package.json')]).map(
        p => p.path,
      ),
    ).toEqual([
      'tsconfig.runtime.json',
      'tsconfig.tests.json',
      'tsconfig.standalone.json',
    ])
  })

  it('collects staged, working-tree changed, and base-diffed files inside the application root', async () => {
    const repoRoot = await createTempRoot('typeferry-tsc-git-')
    const appRoot = path.join(repoRoot, 'apps/web')
    await mkdir(path.join(appRoot, 'src'), { recursive: true })
    await mkdir(path.join(repoRoot, 'other'), { recursive: true })

    runGit(repoRoot, ['init'])
    runGit(repoRoot, ['config', 'user.name', 'TypeFerry Test'])
    runGit(repoRoot, ['config', 'user.email', 'test@typeferry.invalid'])

    await writeFile(path.join(appRoot, 'src/index.ts'), 'export const a = 1\n')
    await writeFile(path.join(appRoot, 'src/keep.ts'), 'export const k = 1\n')
    await writeFile(path.join(repoRoot, 'other/outside.ts'), 'export const o = 1\n')
    runGit(repoRoot, ['add', '-A'])
    runGit(repoRoot, ['commit', '-m', 'initial'])
    runGit(repoRoot, ['branch', '-M', 'main'])

    // Create a feature branch commit + staged edit + untracked file.
    runGit(repoRoot, ['checkout', '-b', 'feat'])
    await writeFile(path.join(appRoot, 'src/branch.ts'), 'export const b = 1\n')
    runGit(repoRoot, ['add', 'apps/web/src/branch.ts'])
    runGit(repoRoot, ['commit', '-m', 'feature commit'])

    await writeFile(path.join(appRoot, 'src/index.ts'), 'export const a = 2\n')
    await writeFile(path.join(repoRoot, 'other/outside.ts'), 'export const o = 2\n')
    runGit(repoRoot, ['add', 'apps/web/src/index.ts', 'other/outside.ts'])
    await writeFile(path.join(appRoot, 'src/untracked.ts'), 'export const u = 1\n')

    const appRootReal = await realpath(appRoot)

    const staged = await collectChangedFilesForTypecheck(appRoot, { staged: true })
    expect(staged).toEqual([path.join(appRootReal, 'src/index.ts')])

    const changed = await collectChangedFilesForTypecheck(appRoot, {
      staged: false,
    })
    expect(changed.sort()).toEqual([
      path.join(appRootReal, 'src/index.ts'),
      path.join(appRootReal, 'src/untracked.ts'),
    ])

    const changedFromBase = await collectChangedFilesForTypecheck(appRoot, {
      staged: false,
      base: 'main',
    })
    expect(changedFromBase.sort()).toEqual([
      path.join(appRootReal, 'src/branch.ts'),
      path.join(appRootReal, 'src/index.ts'),
      path.join(appRootReal, 'src/untracked.ts'),
    ])
  })

  it('throws a clear error when git change discovery runs outside a repository', async () => {
    const nonGitRoot = await createTempRoot('typeferry-nongit-')
    await expect(
      collectChangedFilesForTypecheck(nonGitRoot, { staged: false }),
    ).rejects.toThrow(/Git/u)
  })
})
