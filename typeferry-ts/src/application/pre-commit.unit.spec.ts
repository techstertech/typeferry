import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import { afterEach, describe, expect, it } from 'vitest'

import { resolveApplicationConfig } from './config'
import { runPreCommit } from './pre-commit'

const executeFile = promisify(execFile)
const temporaryRoots: string[] = []

afterEach(async () => {
  await Promise.all(
    temporaryRoots
      .splice(0)
      .map(root => rm(root, { force: true, recursive: true })),
  )
})

async function createPreCommitRepo(
  overrides: Parameters<typeof resolveApplicationConfig>[1] = {},
): Promise<{
  readonly root: string
  readonly config: ReturnType<typeof resolveApplicationConfig>
}> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'typeferry-pre-commit-'))
  temporaryRoots.push(root)

  await mkdir(path.join(root, 'client'), { recursive: true })
  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({
      name: 'pre-commit-fixture',
      private: true,
      type: 'module',
      scripts: {
        typecheck: `${JSON.stringify(process.execPath)} -e "require('node:fs').writeFileSync('.typecheck-ran', 'yes')"`,
      },
    }),
  )
  await runGit(['init'], root)
  await runGit(['config', 'user.name', 'TypeFerry Test'], root)
  await runGit(['config', 'user.email', 'test@typeferry.invalid'], root)

  return {
    root,
    config: resolveApplicationConfig(root, overrides),
  }
}

async function runGit(args: readonly string[], cwd: string): Promise<string> {
  const { stdout } = await executeFile('git', args, { cwd })
  return stdout
}

describe('typeferry pre-commit runner', () => {
  it('formats and re-stages staged files on an unborn branch and subsequent commits', async () => {
    const { root, config } = await createPreCommitRepo()
    const targetFile = path.join(root, 'client/unborn.ts')
    await writeFile(targetFile, 'export const initialValue = 1;\n')
    await runGit(['add', 'client/unborn.ts'], root)

    expect(await runPreCommit(config)).toBe(0)
    expect(await readFile(targetFile, 'utf8')).toBe('export const initialValue = 1\n')
    expect(await runGit(['show', ':client/unborn.ts'], root)).toBe(
      'export const initialValue = 1\n',
    )
    expect(existsSync(path.join(root, '.typecheck-ran'))).toBe(true)

    await runGit(['commit', '-m', 'initial commit'], root)

    await writeFile(targetFile, 'export const nextValue = 2;\n')
    await runGit(['add', 'client/unborn.ts'], root)

    expect(await runPreCommit(config)).toBe(0)
    expect(await runGit(['show', ':client/unborn.ts'], root)).toBe(
      'export const nextValue = 2\n',
    )
  })

  it('fixes auto-fixable ESLint issues, ignores ignored files, and fails on lint errors', async () => {
    const { root, config } = await createPreCommitRepo()
    await writeFile(path.join(root, 'client/a.ts'), 'export const a = 1\n')
    await writeFile(path.join(root, 'client/b.ts'), 'export const b = 2\n')
    const unsortedFile = path.join(root, 'client/unsorted.ts')
    await writeFile(
      unsortedFile,
      "import { b } from './b'\nimport { a } from './a'\n\nexport const sum = a + b\n",
    )

    // Staged files inside ignored output directories must not fail ESLint.
    await mkdir(path.join(root, 'dist'), { recursive: true })
    await writeFile(path.join(root, 'dist/ignored.ts'), 'export const x = 1;\n')
    await runGit(['add', 'client/a.ts', 'client/b.ts', 'client/unsorted.ts', 'dist/ignored.ts'], root)

    expect(await runPreCommit(config)).toBe(0)
    expect(await runGit(['show', ':client/unsorted.ts'], root)).toBe(
      "import { a } from './a'\nimport { b } from './b'\n\nexport const sum = a + b\n",
    )

    // Unfixable ESLint error blocks commit.
    await writeFile(
      path.join(root, 'client/bad.ts'),
      'export function leak(value: any): unknown {\n  return value\n}\n',
    )
    await runGit(['add', 'client/bad.ts'], root)
    expect(await runPreCommit(config)).not.toBe(0)
  })

  it('exits zero when only ignored files are staged', async () => {
    const { root, config } = await createPreCommitRepo()
    await writeFile(path.join(root, '.gitignore'), 'dist/\n')
    await mkdir(path.join(root, 'dist'), { recursive: true })
    await writeFile(path.join(root, 'dist/only-ignored.ts'), 'export const x = 1;\n')
    await runGit(['add', '-f', 'dist/only-ignored.ts'], root)

    expect(await runPreCommit(config)).toBe(0)
  })

  it('extends default formatExtensions rather than replacing them', async () => {
    const { root, config } = await createPreCommitRepo({
      hooks: {
        preCommit: {
          formatExtensions: ['.yaml'],
          lint: false,
          typecheck: false,
        },
      },
    })
    await writeFile(path.join(root, 'client/default.ts'), 'export const a = 1;\n')
    await writeFile(path.join(root, 'extra.yaml'), 'key:   "value"\n')
    await runGit(['add', 'client/default.ts', 'extra.yaml'], root)

    expect(await runPreCommit(config)).toBe(0)
    expect(await runGit(['show', ':client/default.ts'], root)).toBe(
      'export const a = 1\n',
    )
    expect(await runGit(['show', ':extra.yaml'], root)).toBe('key: \'value\'\n')
  })

  it('preserves an unstaged working-tree deletion while formatting the staged blob', async () => {
    const { root, config } = await createPreCommitRepo({
      hooks: { preCommit: { lint: false, typecheck: false } },
    })
    const deletedPath = path.join(root, 'client/deleted-unstaged.ts')
    await writeFile(deletedPath, 'export const staged = 1;\n')
    await runGit(['add', 'client/deleted-unstaged.ts'], root)
    await rm(deletedPath, { force: true })

    expect(await runPreCommit(config)).toBe(0)
    expect(existsSync(deletedPath)).toBe(false)
    expect(await runGit(['show', ':client/deleted-unstaged.ts'], root)).toBe(
      'export const staged = 1\n',
    )
  })

  it('preserves unstaged hunks on partially staged files while formatting only staged hunks', async () => {
    const { root, config } = await createPreCommitRepo()
    const filePath = path.join(root, 'client/partial.ts')
    await writeFile(
      filePath,
      [
        'export const first = 1',
        'export const line2 = 2',
        'export const line3 = 3',
        'export const line4 = 4',
        'export const line5 = 5',
        'export const line6 = 6',
        'export const line7 = 7',
        'export const line8 = 8',
        'export const last = 9',
        '',
      ].join('\n'),
    )
    await runGit(['add', 'client/partial.ts'], root)
    await runGit(['commit', '-m', 'base'], root)

    // Stage an unformatted top edit first.
    await writeFile(
      filePath,
      [
        'export const first = 100;',
        'export const line2 = 2',
        'export const line3 = 3',
        'export const line4 = 4',
        'export const line5 = 5',
        'export const line6 = 6',
        'export const line7 = 7',
        'export const line8 = 8',
        'export const last = 9',
        '',
      ].join('\n'),
    )
    await runGit(['add', 'client/partial.ts'], root)

    // Then add an unrelated unstaged edit at the bottom.
    await writeFile(
      filePath,
      [
        'export const first = 100;',
        'export const line2 = 2',
        'export const line3 = 3',
        'export const line4 = 4',
        'export const line5 = 5',
        'export const line6 = 6',
        'export const line7 = 7',
        'export const line8 = 8',
        'export const last = 900;',
        '',
      ].join('\n'),
    )

    expect(await runPreCommit(config)).toBe(0)

    const stagedContents = await runGit(['show', ':client/partial.ts'], root)
    expect(stagedContents).toContain('export const first = 100\n')
    expect(stagedContents).toContain('export const last = 9\n')
    expect(stagedContents).not.toContain('900')

    const workingTreeContents = await readFile(filePath, 'utf8')
    expect(workingTreeContents).toContain('export const first = 100\n')
    expect(workingTreeContents).toContain('export const last = 900;')
    expect((await runGit(['diff', '--name-only'], root)).trim()).toBe(
      'client/partial.ts',
    )
  })

  it('restores unstaged edits when lint fails on a partially staged file', async () => {
    const { root, config } = await createPreCommitRepo()
    const filePath = path.join(root, 'client/fail-partial.ts')
    await writeFile(
      filePath,
      [
        'export function ok(value: number): number {',
        '  return value',
        '}',
        'export const k1 = 1',
        'export const k2 = 2',
        'export const k3 = 3',
        'export const k4 = 4',
        'export const k5 = 5',
        'export const bottom = 10',
        '',
      ].join('\n'),
    )
    await runGit(['add', 'client/fail-partial.ts'], root)
    await runGit(['commit', '-m', 'base'], root)

    // Stage an unfixable lint violation at the top.
    await writeFile(
      filePath,
      [
        'export function ok(value: any): unknown {',
        '  return value',
        '}',
        'export const k1 = 1',
        'export const k2 = 2',
        'export const k3 = 3',
        'export const k4 = 4',
        'export const k5 = 5',
        'export const bottom = 10',
        '',
      ].join('\n'),
    )
    await runGit(['add', 'client/fail-partial.ts'], root)

    // Add unstaged working-tree edits at the bottom.
    const workingTreeWithUnstaged = [
      'export function ok(value: any): unknown {',
      '  return value',
      '}',
      'export const k1 = 1',
      'export const k2 = 2',
      'export const k3 = 3',
      'export const k4 = 4',
      'export const k5 = 5',
      'export const bottom = 999',
      '',
    ].join('\n')
    await writeFile(filePath, workingTreeWithUnstaged)

    expect(await runPreCommit(config)).not.toBe(0)
    expect(await readFile(filePath, 'utf8')).toBe(workingTreeWithUnstaged)
  })

  it('rolls back cleanly without conflict markers when reapplying overlapping unstaged edits fails', async () => {
    const { root, config } = await createPreCommitRepo({
      hooks: { preCommit: { lint: false, typecheck: false } },
    })
    const filePath = path.join(root, 'client/conflict.ts')
    await writeFile(filePath, 'export const values = [1, 2]\n')
    await runGit(['add', 'client/conflict.ts'], root)
    await runGit(['commit', '-m', 'base'], root)

    // Stage a multi-line edit that Prettier collapses onto one line.
    const stagedBefore = 'export const values = [\n  1,\n  2,\n];\n'
    await writeFile(filePath, stagedBefore)
    await runGit(['add', 'client/conflict.ts'], root)

    // Leave an unstaged edit touching the exact same line inside the collapsed region.
    const workingBefore = 'export const values = [\n  1,\n  999,\n];\n'
    await writeFile(filePath, workingBefore)

    expect(await runPreCommit(config)).toBe(1)
    expect(await runGit(['show', ':client/conflict.ts'], root)).toBe(
      stagedBefore,
    )
    const workingAfter = await readFile(filePath, 'utf8')
    expect(workingAfter).toBe(workingBefore)
    expect(workingAfter).not.toContain('<<<<<<<')
  })

  it('respects --no-* flags, config toggles, custom typecheck, and custom commands', async () => {
    const { root } = await createPreCommitRepo({
      hooks: {
        preCommit: {
          format: true,
          lint: true,
          typecheck: [
            process.execPath,
            '-e',
            "require('node:fs').writeFileSync('.custom-typecheck', 'ok')",
          ],
          commands: [
            [
              process.execPath,
              '-e',
              "require('node:fs').writeFileSync('.custom-cmd', 'ok')",
            ],
          ],
        },
      },
    })

    const appConfig = resolveApplicationConfig(root, {
      hooks: {
        preCommit: {
          format: true,
          lint: true,
          typecheck: [
            process.execPath,
            '-e',
            "require('node:fs').writeFileSync('.custom-typecheck', 'ok')",
          ],
          commands: [
            [
              process.execPath,
              '-e',
              "require('node:fs').writeFileSync('.custom-cmd', 'ok')",
            ],
          ],
        },
      },
    })

    await writeFile(
      path.join(root, 'client/skip.ts'),
      'export const leak = (x: any): unknown => x;\n',
    )
    await runGit(['add', 'client/skip.ts'], root)

    // Skipping format, lint, and typecheck runs only custom commands.
    expect(
      await runPreCommit(appConfig, {
        format: false,
        lint: false,
        typecheck: false,
      }),
    ).toBe(0)
    expect(existsSync(path.join(root, '.custom-typecheck'))).toBe(false)
    expect(existsSync(path.join(root, '.custom-cmd'))).toBe(true)

    // Running with typecheck enabled executes custom typecheck command.
    expect(
      await runPreCommit(appConfig, {
        format: false,
        lint: false,
        typecheck: true,
      }),
    ).toBe(0)
    expect(existsSync(path.join(root, '.custom-typecheck'))).toBe(true)

    // preCommit: false exits 0 immediately without touching files or running commands.
    await rm(path.join(root, '.custom-cmd'), { force: true })
    const disabledConfig = resolveApplicationConfig(root, {
      hooks: { preCommit: false },
    })
    expect(await runPreCommit(disabledConfig)).toBe(0)
    expect(existsSync(path.join(root, '.custom-cmd'))).toBe(false)
  })

  it('scopes pre-commit checks in nested monorepo apps to staged changes inside that app', async () => {
    const repoRoot = await mkdtemp(
      path.join(os.tmpdir(), 'typeferry-pre-commit-monorepo-'),
    )
    temporaryRoots.push(repoRoot)

    await runGit(['init'], repoRoot)
    await runGit(['config', 'user.name', 'TypeFerry Test'], repoRoot)
    await runGit(['config', 'user.email', 'test@typeferry.invalid'], repoRoot)

    const alphaRoot = path.join(repoRoot, 'apps/alpha')
    const betaRoot = path.join(repoRoot, 'apps/beta')
    await mkdir(path.join(alphaRoot, 'client'), { recursive: true })
    await mkdir(path.join(betaRoot, 'client'), { recursive: true })
    await writeFile(
      path.join(alphaRoot, 'package.json'),
      JSON.stringify({ name: 'alpha', private: true, type: 'module' }),
    )
    await writeFile(
      path.join(betaRoot, 'package.json'),
      JSON.stringify({ name: 'beta', private: true, type: 'module' }),
    )
    await writeFile(path.join(repoRoot, 'README.md'), '# monorepo\n')
    await writeFile(
      path.join(alphaRoot, 'client/obsolete.ts'),
      'export const old = 1\n',
    )
    await runGit(['add', '-A'], repoRoot)
    await runGit(['commit', '-m', 'base'], repoRoot)

    const alphaConfig = resolveApplicationConfig(alphaRoot, {
      hooks: {
        preCommit: {
          typecheck: [
            process.execPath,
            '-e',
            "require('node:fs').writeFileSync('.alpha-typecheck', 'yes')",
          ],
          commands: [
            [
              process.execPath,
              '-e',
              "require('node:fs').writeFileSync('.alpha-cmd', 'yes')",
            ],
          ],
        },
      },
    })

    // Unrelated root or sibling app changes skip nested app typecheck & commands.
    await writeFile(path.join(betaRoot, 'client/other.ts'), 'export const b = 1;\n')
    await writeFile(path.join(repoRoot, 'README.md'), '# updated\n')
    await runGit(['add', 'apps/beta/client/other.ts', 'README.md'], repoRoot)

    expect(await runPreCommit(alphaConfig)).toBe(0)
    expect(existsSync(path.join(alphaRoot, '.alpha-typecheck'))).toBe(false)
    expect(existsSync(path.join(alphaRoot, '.alpha-cmd'))).toBe(false)

    // Staged deletion inside apps/alpha still counts as a change to apps/alpha.
    await runGit(['rm', 'apps/alpha/client/obsolete.ts'], repoRoot)
    expect(await runPreCommit(alphaConfig)).toBe(0)
    expect(existsSync(path.join(alphaRoot, '.alpha-typecheck'))).toBe(true)
    expect(existsSync(path.join(alphaRoot, '.alpha-cmd'))).toBe(true)

    // Staged file in apps/alpha formats/re-stages only apps/alpha while leaving apps/beta untouched.
    await rm(path.join(alphaRoot, '.alpha-typecheck'), { force: true })
    await rm(path.join(alphaRoot, '.alpha-cmd'), { force: true })
    await mkdir(path.join(alphaRoot, 'client'), { recursive: true })
    await writeFile(path.join(alphaRoot, 'client/a.ts'), 'export const a = 1;\n')
    await runGit(['add', 'apps/alpha/client/a.ts'], repoRoot)

    expect(await runPreCommit(alphaConfig)).toBe(0)
    expect(await runGit(['show', ':apps/alpha/client/a.ts'], repoRoot)).toBe(
      'export const a = 1\n',
    )
    expect(await runGit(['show', ':apps/beta/client/other.ts'], repoRoot)).toBe(
      'export const b = 1;\n',
    )
    expect(existsSync(path.join(alphaRoot, '.alpha-typecheck'))).toBe(true)
  })

  it('supports staged and group-scoped typecheck configuration in pre-commit', async () => {
    const { root } = await createPreCommitRepo()
    await mkdir(path.join(root, 'a'), { recursive: true })
    await mkdir(path.join(root, 'b'), { recursive: true })

    await writeFile(
      path.join(root, 'tsconfig.a.json'),
      JSON.stringify({
        compilerOptions: { strict: true, module: 'ESNext', moduleResolution: 'bundler' },
        include: ['a/**/*.ts'],
      }),
    )
    await writeFile(
      path.join(root, 'tsconfig.b.json'),
      JSON.stringify({
        compilerOptions: { strict: true, module: 'ESNext', moduleResolution: 'bundler' },
        include: ['b/**/*.ts'],
      }),
    )
    await writeFile(path.join(root, 'a/good.ts'), 'export const ok: number = 1\n')
    await writeFile(path.join(root, 'b/broken.ts'), 'export const bad: number = "oops"\n')
    await writeFile(path.join(root, 'README.md'), '# initial\n')
    await runGit(['add', '-A'], root)
    await runGit(['commit', '-m', 'init'], root)

    const stagedConfig = resolveApplicationConfig(root, {
      typecheck: {
        projects: [
          { path: 'tsconfig.a.json', name: 'a', groups: ['runtime'] },
          { path: 'tsconfig.b.json', name: 'b', groups: ['extra'] },
        ],
      },
      hooks: {
        preCommit: {
          format: false,
          lint: false,
          typecheck: { mode: 'staged' },
        },
      },
    })

    // Staging valid a/good.ts ignores unrelated error in b/broken.ts.
    await writeFile(path.join(root, 'a/good.ts'), 'export const ok: number = 2\n')
    await runGit(['add', 'a/good.ts'], root)
    expect(await runPreCommit(stagedConfig)).toBe(0)

    // Staging only README.md matches zero projects and exits 0.
    await runGit(['reset', '-q', 'HEAD', '--', 'a/good.ts'], root)
    await writeFile(path.join(root, 'README.md'), '# updated\n')
    await runGit(['add', 'README.md'], root)
    expect(await runPreCommit(stagedConfig)).toBe(0)

    // Staging a type error inside project a fails pre-commit.
    await writeFile(path.join(root, 'a/fail.ts'), 'export const nope: number = "bad"\n')
    await runGit(['add', 'a/fail.ts'], root)
    expect(await runPreCommit(stagedConfig)).not.toBe(0)

    // Group-scoped staged typecheck restricts checking to the configured group.
    await runGit(['reset', '-q', 'HEAD', '--', 'a/fail.ts'], root)
    await writeFile(path.join(root, 'b/broken.ts'), 'export const stillBad: number = "oops"\n')
    await runGit(['add', 'b/broken.ts'], root)
    const runtimeGroupConfig = resolveApplicationConfig(root, {
      typecheck: {
        projects: [
          { path: 'tsconfig.a.json', name: 'a', groups: ['runtime'] },
          { path: 'tsconfig.b.json', name: 'b', groups: ['extra'] },
        ],
      },
      hooks: {
        preCommit: {
          format: false,
          lint: false,
          typecheck: { mode: 'staged', group: 'runtime' },
        },
      },
    })
    expect(await runPreCommit(runtimeGroupConfig)).toBe(0)
  }, 30_000)
})
