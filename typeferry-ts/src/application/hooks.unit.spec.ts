import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import { afterEach, describe, expect, it } from 'vitest'

import { resolveApplicationConfig } from './config'
import {
  installHooks,
  renderHookShim,
  runHook,
  TYPEFERRY_HOOK_MARKER,
  uninstallHooks,
} from './hooks'

const executeFile = promisify(execFile)
const temporaryRoots: string[] = []

afterEach(async () => {
  delete process.env['TYPEFERRY_SKIP_HOOKS']
  await Promise.all(
    temporaryRoots
      .splice(0)
      .map(root => rm(root, { force: true, recursive: true })),
  )
})

async function createGitApp(
  overrides: Parameters<typeof resolveApplicationConfig>[1] = {},
): Promise<{
  readonly root: string
  readonly config: ReturnType<typeof resolveApplicationConfig>
}> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'typeferry-hooks-'))
  temporaryRoots.push(root)
  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'hooks-fixture', private: true, type: 'module' }),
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
  return stdout.trim()
}

describe('managed Git hooks', () => {
  it('renders POSIX shims for host, subdirectory, and container runners', () => {
    const hostShim = renderHookShim('pre-commit', {
      runner: [],
      relativeAppDirectory: '.',
    })
    expect(hostShim).toContain(TYPEFERRY_HOOK_MARKER)
    expect(hostShim).toContain('TYPEFERRY_SKIP_HOOKS')
    expect(hostShim).toContain('./node_modules/.bin/typeferry hooks run pre-commit -- ${1+"$@"}')
    expect(hostShim).toContain('npx --no-install typeferry hooks run pre-commit -- ${1+"$@"}')
    expect(hostShim).not.toContain('cd ')

    const subdirRunnerShim = renderHookShim('post-commit', {
      runner: ['just', "app's"],
      relativeAppDirectory: 'packages/my app',
    })
    expect(subdirRunnerShim).toContain("cd 'packages/my app'")
    expect(subdirRunnerShim).toContain(
      'if [ -n "${hook_author_name}" ]; then set -- "GIT_AUTHOR_NAME=${hook_author_name}" "$@"; fi',
    )
    expect(subdirRunnerShim).toContain('./node_modules/.bin/typeferry')
    expect(subdirRunnerShim).toContain('exec \'just\' \'app\'\\\'\'s\' env "$@"')
    expect(subdirRunnerShim).toContain('GIT_AUTHOR_NAME=')
    expect(subdirRunnerShim).toContain('GIT_COMMITTER_EMAIL=')
    expect(subdirRunnerShim).toContain('hooks run post-commit -- ${1+"$@"}')
  })

  it('installs executable shims, cleans disabled managed hooks, and uninstalls safely', async () => {
    const { root, config } = await createGitApp({
      hooks: {
        postCommit: ['git rev-parse HEAD > commit'],
        prePush: [['node', '-e', 'process.exit(0)']],
      },
    })

    const installed = await installHooks(config)
    expect(installed).toEqual({
      installed: true,
      hooksPath: '.git/typeferry-hooks',
      hooks: ['pre-commit', 'post-commit', 'pre-push'],
    })

    expect(await runGit(['config', '--local', '--get', 'core.hooksPath'], root)).toBe(
      '.git/typeferry-hooks',
    )

    for (const hookName of ['pre-commit', 'post-commit', 'pre-push'] as const) {
      const hookPath = path.join(root, '.git/typeferry-hooks', hookName)
      expect(existsSync(hookPath)).toBe(true)
      const fileStat = await stat(hookPath)
      expect(fileStat.mode & 0o111).not.toBe(0)
    }

    // Re-install with postCommit and prePush removed: managed shims are deleted,
    // while unrelated unmanaged files inside the directory are left alone.
    await writeFile(
      path.join(root, '.git/typeferry-hooks/custom-note'),
      'user-owned note\n',
    )
    const updatedConfig = resolveApplicationConfig(root, {})
    const reinstalled = await installHooks(updatedConfig)
    expect(reinstalled.hooks).toEqual(['pre-commit'])
    expect(existsSync(path.join(root, '.git/typeferry-hooks/post-commit'))).toBe(
      false,
    )
    expect(existsSync(path.join(root, '.git/typeferry-hooks/pre-push'))).toBe(
      false,
    )
    expect(existsSync(path.join(root, '.git/typeferry-hooks/custom-note'))).toBe(
      true,
    )

    // Uninstall unsets core.hooksPath only when pointing at TypeFerry's directory.
    await runGit(['config', '--local', 'core.hooksPath', '.custom-hooks'], root)
    await uninstallHooks(updatedConfig)
    expect(await runGit(['config', '--local', '--get', 'core.hooksPath'], root)).toBe(
      '.custom-hooks',
    )

    await installHooks(updatedConfig)
    await uninstallHooks(updatedConfig)
    await expect(
      runGit(['config', '--local', '--get', 'core.hooksPath'], root),
    ).rejects.toThrow()
    expect(existsSync(path.join(root, '.git/typeferry-hooks'))).toBe(false)

    // When all managed hooks are disabled, installHooks cleans up instead of
    // leaving core.hooksPath pointing at an empty directory.
    await installHooks(updatedConfig)
    const allDisabledConfig = resolveApplicationConfig(root, {
      hooks: { preCommit: false },
    })
    expect(await installHooks(allDisabledConfig)).toEqual({
      installed: false,
      hooks: [],
    })
    await expect(
      runGit(['config', '--local', '--get', 'core.hooksPath'], root),
    ).rejects.toThrow()
    expect(existsSync(path.join(root, '.git/typeferry-hooks'))).toBe(false)
  })

  it('skips hook installation when TYPEFERRY_SKIP_HOOKS=1 or outside Git', async () => {
    const { root, config } = await createGitApp()
    process.env['TYPEFERRY_SKIP_HOOKS'] = '1'
    expect(await installHooks(config)).toEqual({ installed: false, hooks: [] })
    expect(existsSync(path.join(root, '.git/typeferry-hooks'))).toBe(false)

    delete process.env['TYPEFERRY_SKIP_HOOKS']
    const nonGitRoot = await mkdtemp(path.join(os.tmpdir(), 'typeferry-nogit-'))
    temporaryRoots.push(nonGitRoot)
    const nonGitConfig = resolveApplicationConfig(nonGitRoot, {})
    expect(await installHooks(nonGitConfig)).toEqual({
      installed: false,
      hooks: [],
    })
    expect(await uninstallHooks(nonGitConfig)).toEqual({ uninstalled: false })
  })

  it('executes post-commit shell commands and pre-push tuple commands with forwarded arguments', async () => {
    const { root, config } = await createGitApp({
      hooks: {
        postCommit: ['git rev-parse HEAD > commit'],
        prePush: [
          [
            process.execPath,
            '-e',
            "require('node:fs').writeFileSync('push-args.json', JSON.stringify(process.argv.slice(1)))",
          ],
        ],
      },
    })

    await writeFile(path.join(root, 'README.md'), '# hello\n')
    await runGit(['add', 'README.md'], root)
    await runGit(['commit', '-m', 'initial'], root)

    expect(await runHook(config, { hook: 'post-commit' })).toBe(0)
    const commitFile = (await readFile(path.join(root, 'commit'), 'utf8')).trim()
    expect(commitFile).toBe(await runGit(['rev-parse', 'HEAD'], root))

    expect(
      await runHook(config, {
        hook: 'pre-push',
        hookArguments: ['origin', 'https://example.test/repo.git'],
      }),
    ).toBe(0)
    const pushArgs = JSON.parse(
      await readFile(path.join(root, 'push-args.json'), 'utf8'),
    ) as string[]
    expect(pushArgs).toEqual(['origin', 'https://example.test/repo.git'])

    const failingConfig = resolveApplicationConfig(root, {
      hooks: {
        prePush: [
          [process.execPath, '-e', 'process.exit(3)'],
          [
            process.execPath,
            '-e',
            "require('node:fs').writeFileSync('should-not-run.txt', 'bad')",
          ],
        ],
      },
    })
    expect(await runHook(failingConfig, { hook: 'pre-push' })).toBe(3)
    expect(existsSync(path.join(root, 'should-not-run.txt'))).toBe(false)
  })
})
