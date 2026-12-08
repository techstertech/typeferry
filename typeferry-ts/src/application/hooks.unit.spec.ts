import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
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
    expect(subdirRunnerShim).toContain('cd "${repo_root}/"\'packages/my app\'')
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

    // Uninstall and non-forced install preserve unrelated core.hooksPath while
    // updating .git/typeferry-hooks shims so existing hooks can chain to them.
    await runGit(['config', '--local', 'core.hooksPath', '.custom-hooks'], root)
    await uninstallHooks(updatedConfig)
    expect(await runGit(['config', '--local', '--get', 'core.hooksPath'], root)).toBe(
      '.custom-hooks',
    )
    expect(await installHooks(updatedConfig)).toEqual({
      installed: true,
      hooksPath: '.git/typeferry-hooks',
      hooks: ['pre-commit'],
      preservedHooksPath: '.custom-hooks',
    })
    expect(existsSync(path.join(root, '.git/typeferry-hooks/pre-commit'))).toBe(true)
    expect(existsSync(path.join(root, '.git/typeferry-hooks/registry.json'))).toBe(
      true,
    )
    expect(await runGit(['config', '--local', '--get', 'core.hooksPath'], root)).toBe(
      '.custom-hooks',
    )

    await installHooks(updatedConfig, { force: true })
    expect(await runGit(['config', '--local', '--get', 'core.hooksPath'], root)).toBe(
      '.git/typeferry-hooks',
    )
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

  it('coordinates multiple nested monorepo apps via registry.json and dispatches change-scoped Git hooks', async () => {
    const repoRoot = await mkdtemp(path.join(os.tmpdir(), 'typeferry-monorepo-hooks-'))
    const bareRemote = await mkdtemp(path.join(os.tmpdir(), 'typeferry-bare-remote-'))
    temporaryRoots.push(repoRoot, bareRemote)

    await runGit(['init', '--bare'], bareRemote)
    await runGit(['init'], repoRoot)
    await runGit(['config', 'user.name', 'TypeFerry Test'], repoRoot)
    await runGit(['config', 'user.email', 'test@typeferry.invalid'], repoRoot)
    await runGit(['remote', 'add', 'origin', bareRemote], repoRoot)

    const alphaRoot = path.join(repoRoot, 'apps/alpha')
    const betaRoot = path.join(repoRoot, 'apps/beta')
    for (const appRoot of [alphaRoot, betaRoot]) {
      await mkdir(path.join(appRoot, 'node_modules/.bin'), { recursive: true })
      await writeFile(
        path.join(appRoot, 'package.json'),
        JSON.stringify({ name: path.basename(appRoot), private: true }),
      )

      // Tiny stub recording hook runs and forwarded pre-push stdin without invoking Vite/tsc.
      const stubPath = path.join(appRoot, 'node_modules/.bin/typeferry')
      await writeFile(
        stubPath,
        [
          `#!${process.execPath}`,
          "const fs = require('node:fs');",
          "const args = process.argv.slice(2);",
          "const hook = args[2] ?? 'unknown';",
          "const stdin = hook === 'pre-push' ? fs.readFileSync(0, 'utf8') : '';",
          "const line = JSON.stringify({ cwd: process.cwd(), args, stdin }) + '\\n';",
          "fs.appendFileSync('.hook-invocations.jsonl', line);",
        ].join('\n') + '\n',
      )
      await chmod(stubPath, 0o755)
    }

    const alphaConfig = resolveApplicationConfig(alphaRoot, {
      hooks: {
        postCommit: ['echo alpha'],
        prePush: ['echo alpha-push'],
      },
    })
    const betaConfig = resolveApplicationConfig(betaRoot, {
      hooks: {
        postCommit: ['echo beta'],
        prePush: ['echo beta-push'],
      },
    })

    await installHooks(alphaConfig)
    await installHooks(betaConfig)

    const registry = JSON.parse(
      await readFile(path.join(repoRoot, '.git/typeferry-hooks/registry.json'), 'utf8'),
    ) as { version: number; apps: Record<string, { hooks: string[] }> }
    expect(registry.version).toBe(1)
    expect(Object.keys(registry.apps)).toEqual(['apps/alpha', 'apps/beta'])

    // Initial commit touching only apps/alpha runs hooks only for apps/alpha.
    await writeFile(path.join(alphaRoot, 'index.ts'), 'export const a = 1\n')
    await runGit(['add', 'apps/alpha/index.ts'], repoRoot)
    await runGit(['commit', '-m', 'touch alpha'], repoRoot)

    const alphaFirstCalls = (
      await readFile(path.join(alphaRoot, '.hook-invocations.jsonl'), 'utf8')
    )
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as { args: string[]; stdin: string })
    expect(alphaFirstCalls.map(entry => entry.args[2])).toEqual([
      'pre-commit',
      'post-commit',
    ])
    expect(existsSync(path.join(betaRoot, '.hook-invocations.jsonl'))).toBe(false)

    // Initial push touching only apps/alpha runs pre-push only for apps/alpha with stdin intact.
    await runGit(['push', '-u', 'origin', 'HEAD'], repoRoot)
    const alphaAfterPush1 = (
      await readFile(path.join(alphaRoot, '.hook-invocations.jsonl'), 'utf8')
    )
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as { args: string[]; stdin: string })
    expect(alphaAfterPush1).toHaveLength(3)
    expect(alphaAfterPush1[2]?.args[2]).toBe('pre-push')
    expect(alphaAfterPush1[2]?.stdin).toContain('refs/heads/')
    expect(existsSync(path.join(betaRoot, '.hook-invocations.jsonl'))).toBe(false)

    // Subsequent commit & push touching BOTH apps runs both and feeds stdin to both.
    await rm(path.join(alphaRoot, '.hook-invocations.jsonl'), { force: true })
    await writeFile(path.join(alphaRoot, 'index.ts'), 'export const a = 2\n')
    await writeFile(path.join(betaRoot, 'index.ts'), 'export const b = 1\n')
    await runGit(['add', 'apps/alpha/index.ts', 'apps/beta/index.ts'], repoRoot)
    await runGit(['commit', '-m', 'touch both'], repoRoot)
    await runGit(['push', 'origin', 'HEAD'], repoRoot)

    const alphaBoth = (
      await readFile(path.join(alphaRoot, '.hook-invocations.jsonl'), 'utf8')
    )
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as { args: string[]; stdin: string })
    const betaBoth = (
      await readFile(path.join(betaRoot, '.hook-invocations.jsonl'), 'utf8')
    )
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as { args: string[]; stdin: string })

    expect(alphaBoth.map(entry => entry.args[2])).toEqual([
      'pre-commit',
      'post-commit',
      'pre-push',
    ])
    expect(betaBoth.map(entry => entry.args[2])).toEqual([
      'pre-commit',
      'post-commit',
      'pre-push',
    ])
    expect(alphaBoth[2]?.stdin).toContain('refs/heads/')
    expect(betaBoth[2]?.stdin).toContain('refs/heads/')

    // Uninstalling apps/beta leaves apps/alpha and core.hooksPath intact.
    await uninstallHooks(betaConfig)
    expect(await runGit(['config', '--local', '--get', 'core.hooksPath'], repoRoot)).toBe(
      '.git/typeferry-hooks',
    )
    const afterBetaUninstall = JSON.parse(
      await readFile(path.join(repoRoot, '.git/typeferry-hooks/registry.json'), 'utf8'),
    ) as { apps: Record<string, unknown> }
    expect(Object.keys(afterBetaUninstall.apps)).toEqual(['apps/alpha'])

    // Deleting a registered directory from disk without uninstalling first
    // does not break commits, and re-installing prunes the missing app.
    await installHooks(betaConfig)
    await rm(betaRoot, { force: true, recursive: true })
    await runGit(['add', '-A'], repoRoot)
    await runGit(['commit', '-m', 'remove beta'], repoRoot)
    await installHooks(alphaConfig)
    const afterPrune = JSON.parse(
      await readFile(path.join(repoRoot, '.git/typeferry-hooks/registry.json'), 'utf8'),
    ) as { apps: Record<string, unknown> }
    expect(Object.keys(afterPrune.apps)).toEqual(['apps/alpha'])

    await uninstallHooks(alphaConfig)
    await expect(
      runGit(['config', '--local', '--get', 'core.hooksPath'], repoRoot),
    ).rejects.toThrow()
    expect(existsSync(path.join(repoRoot, '.git/typeferry-hooks'))).toBe(false)
  })
})
