import { describe, expect, it } from 'vitest'

import { parseCliArguments } from './cli-arguments'

describe('application CLI arguments', () => {
  it('parses help and supported commands', () => {
    expect(parseCliArguments(['help'])).toEqual({ command: 'help' })
    expect(parseCliArguments(['--help'])).toEqual({ command: 'help' })
    expect(parseCliArguments(['-h'])).toEqual({ command: 'help' })
    expect(parseCliArguments(['build'])).toEqual({ command: 'build' })
    expect(parseCliArguments(['clean'])).toEqual({
      command: 'clean',
      cacheOnly: false,
    })
    expect(parseCliArguments(['clean', '--cache'])).toEqual({
      command: 'clean',
      cacheOnly: true,
    })
    expect(parseCliArguments(['typecheck'])).toEqual({
      command: 'typecheck',
      groups: [],
      files: [],
      changed: false,
      staged: false,
      failFast: false,
      tscArguments: [],
    })
    expect(
      parseCliArguments(['typecheck', '--', '-p', 'tsconfig.develop.json']),
    ).toEqual({
      command: 'typecheck',
      groups: [],
      files: [],
      changed: false,
      staged: false,
      failFast: false,
      tscArguments: ['-p', 'tsconfig.develop.json'],
    })
    expect(
      parseCliArguments([
        'typecheck',
        '--group',
        'runtime',
        '--group',
        'unit-tests',
        '--group',
        'runtime',
        '--concurrency',
        '3',
        '--engine',
        'tsgo',
        '--no-cache',
        '--fail-fast',
        '--files',
        'server/a.ts',
        'server/b.ts',
        '--files',
        'common/c.ts',
        '--',
        '--noErrorTruncation',
      ]),
    ).toEqual({
      command: 'typecheck',
      groups: ['runtime', 'unit-tests'],
      files: ['server/a.ts', 'server/b.ts', 'common/c.ts'],
      changed: false,
      staged: false,
      failFast: true,
      concurrency: 3,
      engine: 'tsgo',
      cache: false,
      tscArguments: ['--noErrorTruncation'],
    })
    expect(
      parseCliArguments([
        'typecheck',
        '--changed',
        '--base',
        'origin/main',
        '--incremental',
      ]),
    ).toEqual({
      command: 'typecheck',
      groups: [],
      files: [],
      changed: true,
      staged: false,
      failFast: false,
      base: 'origin/main',
      cache: true,
      tscArguments: [],
    })
    expect(parseCliArguments(['typecheck', '--staged'])).toEqual({
      command: 'typecheck',
      groups: [],
      files: [],
      changed: false,
      staged: true,
      failFast: false,
      tscArguments: [],
    })
    expect(parseCliArguments(['test', 'browser', '--watch'])).toEqual({
      command: 'test',
      project: 'browser',
      testArguments: [],
      watch: true,
    })
    expect(
      parseCliArguments([
        'test',
        'unit',
        '--',
        'server/example.unit.spec.ts',
        '--testNamePattern=example',
      ]),
    ).toEqual({
      command: 'test',
      project: 'unit',
      testArguments: [
        'server/example.unit.spec.ts',
        '--testNamePattern=example',
      ],
      watch: false,
    })
    expect(parseCliArguments(['develop', '--', '--seed'])).toEqual({
      command: 'develop',
      serverArguments: ['--seed'],
    })
    expect(parseCliArguments(['lint'])).toEqual({
      command: 'lint',
      fix: false,
      cache: false,
      eslintArguments: [],
    })
    expect(parseCliArguments(['lint', '--fix', '--cache'])).toEqual({
      command: 'lint',
      fix: true,
      cache: true,
      eslintArguments: [],
    })
    expect(
      parseCliArguments([
        'lint',
        '--fix',
        '--',
        'client/app.tsx',
        '--max-warnings',
        '5',
      ]),
    ).toEqual({
      command: 'lint',
      fix: true,
      cache: false,
      eslintArguments: ['client/app.tsx', '--max-warnings', '5'],
    })
    expect(parseCliArguments(['format'])).toEqual({
      command: 'format',
      check: false,
      prettierArguments: [],
    })
    expect(parseCliArguments(['format', '--check'])).toEqual({
      command: 'format',
      check: true,
      prettierArguments: [],
    })
    expect(
      parseCliArguments(['format', '--check', '--', 'server/index.ts']),
    ).toEqual({
      command: 'format',
      check: true,
      prettierArguments: ['server/index.ts'],
    })
  })

  it('rejects unknown commands, test projects, and malformed lint/format options', () => {
    expect(() => parseCliArguments(['help', 'extra'])).toThrow(/Unexpected help arguments/u)
    expect(() => parseCliArguments(['--help', 'extra'])).toThrow(/Unexpected help arguments/u)
    expect(() => parseCliArguments(['-h', 'extra'])).toThrow(/Unexpected help arguments/u)
    expect(() => parseCliArguments(['deploy'])).toThrow(/Unknown command/u)
    expect(() => parseCliArguments(['test', 'e2e'])).toThrow(
      /Unknown test project/u,
    )
    expect(() => parseCliArguments(['test', '--', '--watch'])).not.toThrow()
    expect(() => parseCliArguments(['lint', '--fix', '--fix'])).toThrow()
    expect(() => parseCliArguments(['lint', '--unknown'])).toThrow()
    expect(() => parseCliArguments(['lint', 'client/app.tsx'])).toThrow()
    expect(() => parseCliArguments(['format', '--check', '--check'])).toThrow()
    expect(() => parseCliArguments(['format', '--unknown'])).toThrow()
    expect(() => parseCliArguments(['format', 'server/index.ts'])).toThrow()
    expect(() => parseCliArguments(['clean', '--unknown'])).toThrow()
    expect(() => parseCliArguments(['clean', '--cache', '--cache'])).toThrow()
    expect(() => parseCliArguments(['typecheck', '-p', 'tsconfig.json'])).toThrow()
    expect(() => parseCliArguments(['typecheck', '--group'])).toThrow()
    expect(() => parseCliArguments(['typecheck', '--concurrency', '0'])).toThrow()
    expect(() => parseCliArguments(['typecheck', '--concurrency', 'abc'])).toThrow()
    expect(() => parseCliArguments(['typecheck', '--concurrency', '2', '--concurrency', '3'])).toThrow()
    expect(() => parseCliArguments(['typecheck', '--engine', 'swc'])).toThrow()
    expect(() => parseCliArguments(['typecheck', '--engine', 'tsc', '--engine', 'tsgo'])).toThrow()
    expect(() => parseCliArguments(['typecheck', '--files'])).toThrow()
    expect(() => parseCliArguments(['typecheck', '--files', '--changed'])).toThrow()
    expect(() => parseCliArguments(['typecheck', '--base', 'origin/main'])).toThrow()
    expect(() => parseCliArguments(['typecheck', '--changed', '--staged'])).toThrow()
    expect(() => parseCliArguments(['typecheck', '--staged', '--files', 'a.ts'])).toThrow()
    expect(() => parseCliArguments(['typecheck', '--no-cache', '--incremental'])).toThrow()
    expect(() => parseCliArguments(['typecheck', '--changed', '--changed'])).toThrow()
    expect(() => parseCliArguments(['typecheck', '--staged', '--staged'])).toThrow()
    expect(() => parseCliArguments(['typecheck', '--fail-fast', '--fail-fast'])).toThrow()
    expect(() => parseCliArguments(['typecheck', 'a.ts'])).toThrow()
  })
})

describe('native simulator CLI arguments', () => {
  it.each(['add', 'sync', 'open'])('preserves native %s', action => {
    expect(parseCliArguments(['native', action, 'ios'])).toEqual({ command: 'native', action, target: 'ios' })
  })
  it.each(['devices', 'doctor'])('supports JSON for %s', action => {
    expect(parseCliArguments(['native', action, 'ios', '--json'])).toEqual({ command: 'native', action, target: 'ios', json: true })
    expect(parseCliArguments(['native', action, 'ios'])).toEqual({ command: 'native', action, target: 'ios', json: false })
  })
  it.each(['doctor', 'run', 'logs', 'screenshot'])('supports an exact device for %s', action => {
    expect(parseCliArguments(['native', action, 'ios', '--device', ' Example phone '])).toEqual({ command: 'native', action, target: 'ios', device: 'Example phone', ...(action === 'doctor' ? { json: false } : action === 'run' ? { headless: false } : {}) })
  })
  it('supports screenshot output and doctor option ordering', () => {
    expect(parseCliArguments(['native', 'screenshot', 'ios', '--output', ' ./image file.png ', '--device', 'device-id'])).toEqual({ command: 'native', action: 'screenshot', target: 'ios', output: './image file.png', device: 'device-id' })
    expect(parseCliArguments(['native', 'doctor', 'ios', '--device', 'device-id', '--json'])).toEqual({ command: 'native', action: 'doctor', target: 'ios', device: 'device-id', json: true })
  })
  it.each([
    ['run', 'ios', '--json'], ['devices', 'ios', '--device', 'phone'],
    ['run', 'ios', '--output', 'file'], ['sync', 'ios', '--json'],
    ['doctor', 'ios', '--json', '--json'], ['run', 'ios', '--device', 'a', '--device', 'b'],
    ['screenshot', 'ios', '--output', 'a', '--output', 'b'],
    ['run', 'ios', '--device'], ['run', 'ios', '--device', '--json'],
    ['run', 'ios', '--device', ' '], ['run', 'ios', '--device', 'a\0b'],
    ['screenshot', 'ios', '--output', ''], ['screenshot', 'ios', '--output', 'a\0b'],
    ['run', 'ios', '--unknown'], ['run', 'android'], ['unknown', 'ios'],
    ['logs', 'ios', 'extra'], ['run', 'ios', '--device=phone'],
  ])('rejects malformed native arguments: %j', (...args) => {
    expect(() => parseCliArguments(['native', ...args])).toThrow()
  })
})


describe('native headless run', () => {
  it('supports an explicit headless run without changing other actions', () => {
    expect(parseCliArguments(['native', 'run', 'ios', '--headless'])).toEqual({ command: 'native', action: 'run', target: 'ios', headless: true })
    expect(parseCliArguments(['native', 'run', 'ios'])).toEqual({ command: 'native', action: 'run', target: 'ios', headless: false })
    expect(() => parseCliArguments(['native', 'run', 'ios', '--headless', '--headless'])).toThrow()
    expect(() => parseCliArguments(['native', 'logs', 'ios', '--headless'])).toThrow()
  })
})

describe('managed Git hooks and pre-commit CLI arguments', () => {
  it('parses hooks install, uninstall, run, and pre-commit commands', () => {
    expect(parseCliArguments(['hooks', 'install'])).toEqual({
      command: 'hooks',
      action: 'install',
      force: false,
    })
    expect(parseCliArguments(['hooks', 'install', '--force'])).toEqual({
      command: 'hooks',
      action: 'install',
      force: true,
    })
    expect(parseCliArguments(['hooks', 'uninstall'])).toEqual({
      command: 'hooks',
      action: 'uninstall',
    })
    expect(parseCliArguments(['hooks', 'run', 'pre-commit'])).toEqual({
      command: 'hooks',
      action: 'run',
      hook: 'pre-commit',
      format: true,
      lint: true,
      typecheck: true,
      hookArguments: [],
    })
    expect(
      parseCliArguments([
        'hooks',
        'run',
        'pre-commit',
        '--no-format',
        '--no-typecheck',
        '--',
        'extra',
      ]),
    ).toEqual({
      command: 'hooks',
      action: 'run',
      hook: 'pre-commit',
      format: false,
      lint: true,
      typecheck: false,
      hookArguments: ['extra'],
    })
    expect(parseCliArguments(['hooks', 'run', 'post-commit'])).toEqual({
      command: 'hooks',
      action: 'run',
      hook: 'post-commit',
      format: true,
      lint: true,
      typecheck: true,
      hookArguments: [],
    })
    expect(
      parseCliArguments([
        'hooks',
        'run',
        'pre-push',
        '--',
        'origin',
        'https://example.test/repo.git',
      ]),
    ).toEqual({
      command: 'hooks',
      action: 'run',
      hook: 'pre-push',
      format: true,
      lint: true,
      typecheck: true,
      hookArguments: ['origin', 'https://example.test/repo.git'],
    })
    expect(parseCliArguments(['pre-commit'])).toEqual({
      command: 'pre-commit',
      format: true,
      lint: true,
      typecheck: true,
      hookArguments: [],
    })
    expect(
      parseCliArguments(['pre-commit', '--no-lint', '--no-typecheck']),
    ).toEqual({
      command: 'pre-commit',
      format: true,
      lint: false,
      typecheck: false,
      hookArguments: [],
    })
  })

  it.each([
    ['hooks'],
    ['hooks', 'unknown'],
    ['hooks', 'install', '--force', '--force'],
    ['hooks', 'install', '--unknown'],
    ['hooks', 'uninstall', '--force'],
    ['hooks', 'install', '--extra'],
    ['hooks', 'uninstall', '--extra'],
    ['hooks', 'run'],
    ['hooks', 'run', 'commit-msg'],
    ['hooks', 'run', 'post-commit', '--no-lint'],
    ['pre-commit', '--no-lint', '--no-lint'],
    ['pre-commit', '--unknown'],
    ['pre-commit', 'foo'],
  ])('rejects malformed hook arguments: %j', (...arguments_) => {
    expect(() => parseCliArguments(arguments_)).toThrow()
  })
})

describe('native release CLI arguments', () => {
  it('parses verify-bridge, prepare-release, release, upload, and clean-releases', () => {
    expect(parseCliArguments(['native', 'verify-bridge', 'ios'])).toEqual({
      command: 'native',
      action: 'verify-bridge',
      target: 'ios',
    })
    expect(
      parseCliArguments([
        'native',
        'prepare-release',
        'ios',
        '--build',
        '2026121001',
        '--output-dir',
        'ios/App/output',
        '--skip-build',
      ]),
    ).toEqual({
      command: 'native',
      action: 'prepare-release',
      target: 'ios',
      buildNumber: '2026121001',
      outputDir: 'ios/App/output',
      skipBuild: true,
    })
    expect(
      parseCliArguments([
        'native',
        'release',
        'ios',
        '--',
        '-authenticationKeyPath',
        '/tmp/AuthKey.p8',
      ]),
    ).toEqual({
      command: 'native',
      action: 'release',
      target: 'ios',
      skipBuild: false,
      xcodebuildArguments: ['-authenticationKeyPath', '/tmp/AuthKey.p8'],
    })
    expect(
      parseCliArguments([
        'native',
        'upload',
        'ios',
        'ios/App/output/Release-1.0-2026121001',
        '--force',
        '--output-dir',
        'ios/App/output',
        '--',
        '-authenticationKeyID',
        'KEY123',
      ]),
    ).toEqual({
      command: 'native',
      action: 'upload',
      target: 'ios',
      releaseDir: 'ios/App/output/Release-1.0-2026121001',
      outputDir: 'ios/App/output',
      force: true,
      xcodebuildArguments: ['-authenticationKeyID', 'KEY123'],
    })
    expect(
      parseCliArguments([
        'native',
        'clean-releases',
        'ios',
        '--keep',
        '3',
        '--dry-run',
      ]),
    ).toEqual({
      command: 'native',
      action: 'clean-releases',
      target: 'ios',
      keep: 3,
      dryRun: true,
    })
  })

  it.each([
    ['verify-bridge', 'ios', '--skip-build'],
    ['prepare-release', 'ios', '--build', '0'],
    ['prepare-release', 'ios', '--build', 'abc'],
    ['prepare-release', 'ios', '--force'],
    ['prepare-release', 'ios', '--', '-foo'],
    ['release', 'ios', '--dry-run'],
    ['release', 'ios', '--build', '1', '--build', '2'],
    ['upload', 'ios', 'dir1', 'dir2'],
    ['upload', 'ios', '--skip-build'],
    ['clean-releases', 'ios', '--keep', '0'],
    ['clean-releases', 'ios', '--keep', 'abc'],
    ['clean-releases', 'ios', '--', '-foo'],
  ])('rejects malformed native release arguments: %j', (...arguments_) => {
    expect(() => parseCliArguments(['native', ...arguments_])).toThrow()
  })

  it('parses Wave 3 audit, package-runtime, and smoke client commands', () => {
    expect(parseCliArguments(['audit'])).toEqual({
      command: 'audit',
      skipNode: false,
      skipPackages: false,
    })
    expect(
      parseCliArguments(['audit', '--skip-node', '--max-attempts', '5']),
    ).toEqual({
      command: 'audit',
      skipNode: true,
      skipPackages: false,
      maxAttempts: 5,
    })
    expect(
      parseCliArguments([
        'package-runtime',
        '--source',
        'node_modules',
        '--output',
        'runtime',
        '--roots-file',
        'config/server-runtime-packages.json',
        '--root',
        'sharp',
      ]),
    ).toEqual({
      command: 'package-runtime',
      source: 'node_modules',
      output: 'runtime',
      rootsFile: 'config/server-runtime-packages.json',
      roots: ['sharp'],
    })
    expect(
      parseCliArguments([
        'smoke',
        'client',
        '--dir',
        'dist/client',
        '--settle-ms',
        '500',
        '--fatal-heading',
        'Application Error',
      ]),
    ).toEqual({
      command: 'smoke',
      target: 'client',
      dir: 'dist/client',
      settleMs: 500,
      fatalHeading: 'Application Error',
    })
  })

  it.each([
    ['audit', '--max-attempts', '0'],
    ['audit', '--skip-node', '--skip-node'],
    ['audit', '--unknown'],
    ['package-runtime'],
    ['package-runtime', '--output', 'runtime', '--source'],
    ['smoke'],
    ['smoke', 'server'],
    ['smoke', 'client', '--settle-ms', '-1'],
    ['migrate'],
    ['migrate', 'drop'],
    ['migrate', 'create'],
    ['migrate', 'create', 'add-index', '--dir'],
    ['migrate', 'create', 'add-index', '--unknown'],
  ])('rejects malformed Wave 3 and Wave 6 CLI arguments: %j', (...arguments_) => {
    expect(() => parseCliArguments(arguments_)).toThrow()
  })

  it('parses migrate create command and optional flags', () => {
    expect(parseCliArguments(['migrate', 'create', 'add indexes'])).toEqual({
      command: 'migrate',
      action: 'create',
      name: 'add indexes',
    })
    expect(
      parseCliArguments([
        'migrate',
        'create',
        'add-index',
        '--dir',
        'server/migrations',
        '--import-path',
        '@/server/migrator',
        '--symbol',
        'Migrator',
      ]),
    ).toEqual({
      command: 'migrate',
      action: 'create',
      name: 'add-index',
      dir: 'server/migrations',
      importPath: '@/server/migrator',
      symbol: 'Migrator',
    })
  })
})
