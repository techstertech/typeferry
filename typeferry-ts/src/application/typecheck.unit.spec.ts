import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { resolveApplicationConfig } from './config'
import {
  buildTypecheckEnvironment,
  buildTypecheckInvocations,
  resolveTypecheckProjects,
} from './typecheck'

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
})
