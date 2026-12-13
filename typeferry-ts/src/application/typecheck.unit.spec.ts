import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'

import { afterEach, describe, expect, it } from 'vitest'

import { runClean } from './clean'
import { resolveApplicationConfig } from './config'
import {
  buildTypecheckEnvironment,
  buildTypecheckInvocations,
  resolveTypecheckProjects,
  runTypecheck,
} from './typecheck'
import { buildManagedBuildInfoPath } from './typecheck-runner'

const temporaryRoots: string[] = []

afterEach(async () => {
  await Promise.all(
    temporaryRoots
      .splice(0)
      .map(root => rm(root, { force: true, recursive: true })),
  )
})

describe('application typecheck helpers', () => {
  it('discovers default root configs and deduplicates configured extra projects', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'typeferry-tsc-'))
    temporaryRoots.push(root)
    await writeFile(path.join(root, 'tsconfig.json'), '{}')
    await writeFile(path.join(root, 'tsconfig.develop.json'), '{}')
    await mkdir(path.join(root, 'packages/worker'), { recursive: true })

    const config = resolveApplicationConfig(root, {
      typecheck: {
        projects: ['tsconfig.develop.json', 'packages/worker/tsconfig.json'],
      },
    })

    expect(resolveTypecheckProjects(config)).toEqual([
      'tsconfig.json',
      'tsconfig.develop.json',
      'packages/worker/tsconfig.json',
    ])
  })

  it('builds project invocations and respects explicit -p or info flags', () => {
    expect(
      buildTypecheckInvocations(['tsconfig.json', 'tsconfig.develop.json'], []),
    ).toEqual([
      ['--noEmit', '-p', 'tsconfig.json'],
      ['--noEmit', '-p', 'tsconfig.develop.json'],
    ])

    expect(
      buildTypecheckInvocations(
        ['tsconfig.json', 'tsconfig.develop.json'],
        ['-p', 'custom.json'],
      ),
    ).toEqual([['--noEmit', '-p', 'custom.json']])

    expect(
      buildTypecheckInvocations(['tsconfig.json'], ['--version']),
    ).toEqual([['--version']])
  })

  it('adds NODE_OPTIONS heap limit unless already supplied', () => {
    expect(buildTypecheckEnvironment({}, 8192)).toEqual({
      NODE_OPTIONS: '--max-old-space-size=8192',
    })

    expect(
      buildTypecheckEnvironment({ NODE_OPTIONS: '--trace-warnings' }, 8192),
    ).toEqual({
      NODE_OPTIONS: '--trace-warnings --max-old-space-size=8192',
    })

    expect(
      buildTypecheckEnvironment(
        { NODE_OPTIONS: '--max-old-space-size=4096' },
        8192,
      ),
    ).toEqual({
      NODE_OPTIONS: '--max-old-space-size=4096',
    })
  })

  it('runs groups, file-scoped checks, multi-failure reporting, and cache cleanup end-to-end', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'typeferry-tsc-e2e-'))
    temporaryRoots.push(root)
    await mkdir(path.join(root, 'src'), { recursive: true })
    await mkdir(path.join(root, 'tests'), { recursive: true })

    await writeFile(
      path.join(root, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: { strict: true, module: 'ESNext', moduleResolution: 'bundler' },
        include: ['src/**/*.ts'],
      }),
    )
    await writeFile(
      path.join(root, 'tsconfig.tests.json'),
      JSON.stringify({
        compilerOptions: { strict: true, module: 'ESNext', moduleResolution: 'bundler' },
        include: ['tests/**/*.ts'],
      }),
    )
    await writeFile(path.join(root, 'src/ok.ts'), 'export const x: number = 1\n')
    await writeFile(path.join(root, 'tests/bad.ts'), 'export const bad: number = "oops"\n')
    await writeFile(path.join(root, 'README.md'), '# readme\n')

    const config = resolveApplicationConfig(root, {
      typecheck: {
        projects: [
          { path: 'tsconfig.json', name: 'runtime', groups: ['runtime'] },
          { path: 'tsconfig.tests.json', name: 'tests', groups: ['tests'] },
        ],
      },
    })

    // Running --group runtime passes and creates managed .tsbuildinfo cache.
    expect(
      await runTypecheck(config, {
        groups: ['runtime'],
        tscArguments: [],
      }),
    ).toBe(0)

    const runtimeCacheFile = buildManagedBuildInfoPath(
      root,
      config.typecheck.cacheDir,
      'tsconfig.json',
      'tsc',
    )
    expect(existsSync(runtimeCacheFile)).toBe(true)

    // Running --files src/ok.ts routes only to runtime and passes even though tests/bad.ts is broken.
    expect(
      await runTypecheck(config, {
        files: ['src/ok.ts'],
        tscArguments: [],
      }),
    ).toBe(0)

    // Running --files README.md matches 0 projects and exits 0 cleanly.
    expect(
      await runTypecheck(config, {
        files: ['README.md'],
        tscArguments: [],
      }),
    ).toBe(0)

    // Running all projects fails because tests/bad.ts has a type error.
    expect(
      await runTypecheck(config, {
        tscArguments: [],
      }),
    ).not.toBe(0)

    // typeferry clean --cache removes the managed .tsbuildinfo cache.
    await runClean(config, { cacheOnly: true })
    expect(existsSync(runtimeCacheFile)).toBe(false)

    // Rejects combining orchestration flags with explicit -p / --version passthrough flags.
    await expect(
      runTypecheck(config, {
        groups: ['runtime'],
        tscArguments: ['-p', 'tsconfig.json'],
      }),
    ).rejects.toThrow(/Cannot combine/u)

    // Raw --version passthrough bypasses project scheduling and suppresses timing summary.
    const passthroughStdout = new PassThrough()
    const chunks: Buffer[] = []
    passthroughStdout.on('data', (chunk: Buffer) => chunks.push(chunk))
    expect(
      await runTypecheck(config, {
        tscArguments: ['--version'],
        stdout: passthroughStdout,
      }),
    ).toBe(0)
    expect(Buffer.concat(chunks).toString('utf8')).not.toContain('Typecheck summary:')
  }, 30_000)
})
