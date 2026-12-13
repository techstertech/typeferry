import { access, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const REPOSITORY_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
)
const PACKAGE_ROOT = path.join(REPOSITORY_ROOT, 'typeferry-ts')
const EXTERNAL_PACKAGE = 'fast-deep-equal'

async function main() {
  const temporaryRoot = await mkdtemp(
    path.join(os.tmpdir(), 'typeferry-consumer-'),
  )
  const applicationRoot = path.join(temporaryRoot, 'application')

  try {
    const packOutput = run(
      'npm',
      ['pack', '--json', '--pack-destination', temporaryRoot],
      PACKAGE_ROOT,
      false,
    )
    const packReport = JSON.parse(packOutput)
    const packageFile = path.join(temporaryRoot, packReport[0].filename)

    const cleanNoticeEnv = createCleanNoticeEnv()
    await writeFixture(applicationRoot, packageFile)
    run('npm', ['install', '--no-audit', '--no-fund'], applicationRoot)
    await verifyTemplateReferenceSurface(applicationRoot, cleanNoticeEnv)

    for (const scriptName of ['format:check', 'lint']) {
      const result = runWithEnv('npm', ['run', scriptName], applicationRoot, cleanNoticeEnv, true)
      assert.equal(
        `${result.stdout}${result.stderr}`.includes('node_modules/typeferry/dist/AGENTS.md'),
        false,
      )
    }

    await verifyZeroConfigFailureModes(applicationRoot)
    await verifyOverrideMode(applicationRoot)
    await verifyManagedGitHooks(applicationRoot)
    await verifyNativeIosReleaseCli(applicationRoot)
    await verifyWave1Ergonomics(applicationRoot)
    await verifyTypecheckOrchestration(applicationRoot)
    await verifyBrowserDeclarationIsolation(applicationRoot)

    for (const scriptName of ['build', 'test']) {
      const result = runWithEnv('npm', ['run', scriptName], applicationRoot, cleanNoticeEnv, true)
      assert.equal(
        `${result.stdout}${result.stderr}`.includes('node_modules/typeferry/dist/AGENTS.md'),
        false,
      )
    }

    run('npm', ['run', 'runtime-smoke'], applicationRoot)

    await Promise.all([
      access(path.join(applicationRoot, 'dist/client/index.html')),
      access(path.join(applicationRoot, 'dist/server/index.cjs')),
    ])
    await assert.rejects(
      access(path.join(applicationRoot, 'dist/server/index.cjs.map')),
    )
    const serverBundle = await readFile(
      path.join(applicationRoot, 'dist/server/index.cjs'),
      'utf8',
    )
    assert.match(serverBundle, /require\("fast-deep-equal"\)/u)

    console.log('Verified packed TypeFerry application consumer.')
  } finally {
    await rm(temporaryRoot, { force: true, recursive: true })
  }
}

async function verifyZeroConfigFailureModes(applicationRoot) {
  const badImportPath = path.join(applicationRoot, 'client/bad-import.ts')
  await writeFile(
    badImportPath,
    "import equal from '@/server/index'\n\nexport const leaked = equal\n",
  )

  try {
    runExpectFailure('npm', ['run', 'lint'], applicationRoot)
  } finally {
    await rm(badImportPath, { force: true })
  }

  const unformattedPath = path.join(applicationRoot, 'client/unformatted.ts')
  await writeFile(unformattedPath, 'export const semi = 1;\n')

  try {
    runExpectFailure('npm', ['run', 'format:check'], applicationRoot)
    run(
      'npx',
      ['typeferry', 'format', '--', 'client/unformatted.ts'],
      applicationRoot,
    )
    run('npm', ['run', 'format:check'], applicationRoot)
  } finally {
    await rm(unformattedPath, { force: true })
  }
}

async function verifyOverrideMode(applicationRoot) {
  await writeFile(
    path.join(applicationRoot, 'prettier.config.mjs'),
    [
      "import { definePrettierConfig } from 'typeferry/prettier'",
      '',
      'export default definePrettierConfig({ printWidth: 100 })',
      '',
    ].join('\n'),
  )

  await writeFile(
    path.join(applicationRoot, 'eslint.config.ts'),
    [
      "import { defineEslintConfig } from 'typeferry/eslint'",
      '',
      'export default defineEslintConfig({',
      '  overrides: [{ rules: { complexity: \'off\' } }],',
      '})',
      '',
    ].join('\n'),
  )

  // Verify both overrides: line length 86 (between 80 and 100) and complexity > 10.
  await writeFile(
    path.join(applicationRoot, 'client/override-check.ts'),
    [
      "export const wideLabel = '123456789012345678901234567890123456789012345678901234567'",
      '',
      'export function classifyOverridden(value: number): number {',
      '  if (value === 1) return 1',
      '  if (value === 2) return 2',
      '  if (value === 3) return 3',
      '  if (value === 4) return 4',
      '  if (value === 5) return 5',
      '  if (value === 6) return 6',
      '  if (value === 7) return 7',
      '  if (value === 8) return 8',
      '  if (value === 9) return 9',
      '  if (value === 10) return 10',
      '  return 0',
      '}',
      '',
    ].join('\n'),
  )

  run('npm', ['run', 'format:check'], applicationRoot)
  run('npm', ['run', 'lint'], applicationRoot)
}

async function verifyManagedGitHooks(applicationRoot) {
  await writeFile(
    path.join(applicationRoot, '.gitignore'),
    'node_modules/\ndist/\n.last-commit\n',
  )
  run('git', ['init'], applicationRoot, false)
  run('git', ['config', 'user.name', 'TypeFerry Consumer'], applicationRoot, false)
  run(
    'git',
    ['config', 'user.email', 'consumer@typeferry.invalid'],
    applicationRoot,
    false,
  )

  const manifestPath = path.join(applicationRoot, 'package.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  manifest.scripts = {
    ...manifest.scripts,
    typecheck: 'node -e "process.exit(0)"',
  }
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)

  await writeFile(
    path.join(applicationRoot, 'typeferry.config.ts'),
    [
      "import { defineConfig } from 'typeferry/config'",
      '',
      'export default defineConfig({',
      '  build: {',
      '    sourceMaps: false,',
      '    server: {',
      `      external: ['${EXTERNAL_PACKAGE}'],`,
      '    },',
      '  },',
      '  hooks: {',
      "    postCommit: ['git rev-parse HEAD > .last-commit'],",
      '  },',
      '})',
      '',
    ].join('\n'),
  )

  run('npx', ['typeferry', 'hooks', 'install'], applicationRoot)
  assert.equal(
    run('git', ['config', '--local', '--get', 'core.hooksPath'], applicationRoot, false).trim(),
    '.git/typeferry-hooks',
  )

  const hooksNoticeEnv = { ...process.env }
  delete hooksNoticeEnv['CI']
  delete hooksNoticeEnv['TYPEFERRY_NO_TEMPLATE_NOTICE']
  const hooksInstallResult = runWithEnv(
    'npx',
    ['typeferry', 'hooks', 'install'],
    applicationRoot,
    hooksNoticeEnv,
  )
  assert.match(hooksInstallResult.stdout, /node_modules\/typeferry\/dist\/AGENTS\.md/u)

  const hooksSuppressedResult = runWithEnv(
    'npx',
    ['typeferry', 'hooks', 'install'],
    applicationRoot,
    { ...hooksNoticeEnv, CI: 'true' },
  )
  assert.equal(
    hooksSuppressedResult.stdout.includes('node_modules/typeferry/dist/AGENTS.md'),
    false,
  )

  await writeFile(
    path.join(applicationRoot, 'client/hook-check.ts'),
    'export const hookFormatted = 1;\n',
  )
  run('git', ['add', '-A'], applicationRoot, false)
  run('git', ['commit', '-m', 'verify managed hooks'], applicationRoot)

  const committedHookCheck = run(
    'git',
    ['show', 'HEAD:client/hook-check.ts'],
    applicationRoot,
    false,
  )
  assert.equal(committedHookCheck, 'export const hookFormatted = 1\n')

  const headRevision = run('git', ['rev-parse', 'HEAD'], applicationRoot, false).trim()
  const lastCommitFile = (
    await readFile(path.join(applicationRoot, '.last-commit'), 'utf8')
  ).trim()
  assert.equal(lastCommitFile, headRevision)

  const badHookPath = path.join(applicationRoot, 'client/hook-bad.ts')
  await writeFile(
    badHookPath,
    'export function bad(x: any): unknown {\n  return x\n}\n',
  )
  try {
    run('git', ['add', 'client/hook-bad.ts'], applicationRoot, false)
    runExpectFailure('git', ['commit', '-m', 'should fail'], applicationRoot)
  } finally {
    run('git', ['reset', '-q', 'HEAD', '--', 'client/hook-bad.ts'], applicationRoot, false)
    await rm(badHookPath, { force: true })
  }

  run('npx', ['typeferry', 'hooks', 'uninstall'], applicationRoot)
  runExpectFailure(
    'git',
    ['config', '--local', '--get', 'core.hooksPath'],
    applicationRoot,
  )
  assert.equal(existsSync(path.join(applicationRoot, '.git/typeferry-hooks')), false)
}

async function writeFixture(applicationRoot, packageFile) {
  const files = new Map([
    [
      'package.json',
      `${JSON.stringify(
        {
          name: 'typeferry-application-consumer',
          private: true,
          type: 'module',
          scripts: {
            build: 'typeferry build',
            format: 'typeferry format',
            'format:check': 'typeferry format --check',
            lint: 'typeferry lint',
            'lint:fix': 'typeferry lint --fix',
            test: 'typeferry test unit',
            'runtime-smoke':
              'node -e "Promise.all([import(\'typeferry/client\'), import(\'typeferry/server\'), import(\'typeferry/ejson\'), import(\'typeferry/minimongo\'), import(\'typeferry/sqlite\'), import(\'typeferry/sqlite/server\')])"',
          },
          dependencies: {
            [EXTERNAL_PACKAGE]: '^3.1.3',
            react: '^19.3.1',
            typeferry: `file:${packageFile}`,
          },
        },
        null,
        2,
      )}\n`,
    ],
    [
      'client/index.html',
      [
        '<!doctype html>',
        '<html>',
        '  <body>',
        '    <script type="module" src="/main.ts"></script>',
        '  </body>',
        '</html>',
        '',
      ].join('\n'),
    ],
    [
      'client/main.ts',
      [
        "import { useAuth } from 'typeferry/react'",
        '',
        "document.body.textContent = typeof useAuth === 'function' ? 'TypeFerry' : ''",
        '',
      ].join('\n'),
    ],
    [
      'server/index.ts',
      [
        "import equal from 'fast-deep-equal'",
        '',
        "console.log(equal('TypeFerry', 'TypeFerry'))",
        '',
      ].join('\n'),
    ],
    [
      'typeferry.config.ts',
      [
        "import { defineConfig } from 'typeferry/config'",
        '',
        'export default defineConfig({',
        '  build: {',
        '    sourceMaps: false,',
        '    server: {',
        `      external: ['${EXTERNAL_PACKAGE}'],`,
        '    },',
        '  },',
        '})',
        '',
      ].join('\n'),
    ],
    [
      'test/application.unit.spec.ts',
      [
        "import { LocalCollection } from 'typeferry/minimongo'",
        "import { expect, it } from 'typeferry/test'",
        '',
        "it('runs the packaged Minimongo export', () => {",
        '  const collection = new LocalCollection<{ name: string }>()',
        "  collection.insert({ name: 'TypeFerry' })",
        '',
        "  expect(collection.findOne({ name: 'TypeFerry' })?.name).toBe('TypeFerry')",
        '})',
        '',
      ].join('\n'),
    ],
  ])

  for (const [relativePath, contents] of files) {
    const filePath = path.join(applicationRoot, relativePath)
    await mkdir(path.dirname(filePath), { recursive: true })
    await writeFile(filePath, contents)
  }
}

function runExpectFailure(command, arguments_, cwd) {
  const result = spawnSync(command, arguments_, {
    cwd,
    encoding: 'utf8',
    env: process.env,
  })

  if (result.status === 0) {
    throw new Error(
      `Expected ${command} ${arguments_.join(' ')} to fail in ${cwd}, but it exited 0`,
    )
  }
}

function run(command, arguments_, cwd, showOutput = true) {
  const result = spawnSync(command, arguments_, {
    cwd,
    encoding: 'utf8',
    env: process.env,
  })

  if (result.status !== 0) {
    throw new Error(
      [
        `${command} ${arguments_.join(' ')} failed in ${cwd}`,
        result.stdout,
        result.stderr,
      ].join('\n'),
    )
  }

  if (showOutput && result.stdout) process.stdout.write(result.stdout)
  if (showOutput && result.stderr) process.stderr.write(result.stderr)
  return result.stdout
}

function createCleanNoticeEnv() {
  const env = { ...process.env }
  delete env['CI']
  delete env['TYPEFERRY_NO_TEMPLATE_NOTICE']
  return env
}

function runWithEnv(command, arguments_, cwd, env, showOutput = false) {
  const result = spawnSync(command, arguments_, {
    cwd,
    encoding: 'utf8',
    env,
  })

  if (result.status !== 0) {
    throw new Error(
      [
        `${command} ${arguments_.join(' ')} failed in ${cwd}`,
        result.stdout,
        result.stderr,
      ].join('\n'),
    )
  }

  if (showOutput && result.stdout) process.stdout.write(result.stdout)
  if (showOutput && result.stderr) process.stderr.write(result.stderr)
  return result
}

function countOccurrences(haystack, needle) {
  return haystack.split(needle).length - 1
}

function assertNoRelativeMarkdownLinks(markdown) {
  const fenceOpenPattern = /^[ ]{0,3}(`{3,}|~{3,})/u
  const linkPattern = /\[[^\]]+\]\(([^)\s]+)(?:\s+"[^"]*")?\)/gu
  let activeFence = null

  for (const rawLine of markdown.split('\n')) {
    const line = rawLine.replace(/\r$/u, '')
    if (activeFence !== null) {
      const trimmed = line.trimStart()
      if (line.length - trimmed.length <= 3) {
        let count = 0
        while (count < trimmed.length && trimmed[count] === activeFence[0]) {
          count += 1
        }
        if (count >= activeFence.length && trimmed.slice(count).trim() === '') {
          activeFence = null
        }
      }
      continue
    }

    const fenceMatch = fenceOpenPattern.exec(line)
    if (fenceMatch !== null) {
      activeFence = fenceMatch[1]
      continue
    }

    for (const match of line.matchAll(linkPattern)) {
      const target = match[1]
      assert.ok(
        target.startsWith('http://') ||
          target.startsWith('https://') ||
          target.startsWith('mailto:') ||
          target.startsWith('#'),
        `Unexpected relative Markdown link in packaged AGENTS.md: ${target}`,
      )
    }
  }
}

async function verifyNativeIosReleaseCli(applicationRoot) {
  const configPath = path.join(applicationRoot, 'typeferry.config.ts')
  const originalConfig = await readFile(configPath, 'utf8')
  const outputDir = path.join(applicationRoot, 'ios/App/output')
  const appDir = path.join(applicationRoot, 'ios/App/App')

  try {
    await writeFile(
      configPath,
      [
        "import { defineConfig } from 'typeferry/config'",
        '',
        'export default defineConfig({',
        "  application: { id: 'com.example.consumer', name: 'Consumer App' },",
        '  client: {',
        '    targets: {',
        '      ios: {',
        "        runtime: 'capacitor',",
        "        backend: { origin: 'https://example.invalid' },",
        "        release: { outputDir: 'ios/App/output' },",
        '      },',
        '    },',
        '  },',
        '})',
        '',
      ].join('\n'),
    )

    const { IOS_NATIVE_TEMPLATES } = await import(
      path.join(applicationRoot, 'node_modules/typeferry/dist/native/templates/index.js')
    )

    const missingBridge = spawnSync('npx', ['typeferry', 'native', 'verify-bridge', 'ios'], {
      cwd: applicationRoot,
      encoding: 'utf8',
    })
    assert.notEqual(missingBridge.status, 0)
    assert.match(missingBridge.stderr, /Missing ios\/App\/App\/TypeFerryNative\.swift/u)

    await mkdir(appDir, { recursive: true })
    await writeFile(
      path.join(appDir, 'TypeFerryNative.swift'),
      Object.values(IOS_NATIVE_TEMPLATES).join('\n'),
    )

    const validBridge = run('npx', ['typeferry', 'native', 'verify-bridge', 'ios'], applicationRoot, false)
    assert.match(validBridge, /Verified native bridge/u)

    for (const build of ['2026121001', '2026121002']) {
      const releaseDir = path.join(outputDir, `Release-1.0-${build}`)
      await mkdir(path.join(releaseDir, 'App.xcarchive'), { recursive: true })
      await writeFile(path.join(releaseDir, 'App.xcarchive/blob'), 'x'.repeat(512))
      await writeFile(path.join(releaseDir, 'receipt.json'), '{"ok":true}\n')
    }

    const cleanOutput = run(
      'npx',
      ['typeferry', 'native', 'clean-releases', 'ios', '--keep', '1', '--dry-run'],
      applicationRoot,
      false,
    )
    assert.match(cleanOutput, /Dry run: would prune 1 older release/u)
  } finally {
    await rm(path.join(applicationRoot, 'ios'), { recursive: true, force: true })
    await writeFile(configPath, originalConfig)
  }
}

async function verifyWave1Ergonomics(applicationRoot) {
  const sourcePackagesFile = path.join(
    applicationRoot,
    'ios/SourcePackages/checkouts/generated.js',
  )
  const localIgnoredFile = path.join(
    applicationRoot,
    'test-ignored-local/sample.js',
  )
  const gitIgnoredFile = path.join(applicationRoot, 'data/sub/ignored.json')
  const gitIgnorePath = path.join(applicationRoot, '.gitignore')
  const originalGitIgnore = existsSync(gitIgnorePath)
    ? await readFile(gitIgnorePath, 'utf8')
    : undefined
  const localIgnorePath = path.join(applicationRoot, '.prettierignore')
  const decoratedUnitPath = path.join(
    applicationRoot,
    'server/decorated-sample.unit.spec.ts',
  )
  const tsconfigPath = path.join(applicationRoot, 'tsconfig.json')
  const originalLocalIgnore = existsSync(localIgnorePath)
    ? await readFile(localIgnorePath, 'utf8')
    : undefined
  const originalTsconfig = existsSync(tsconfigPath)
    ? await readFile(tsconfigPath, 'utf8')
    : undefined

  try {
    // 1. Even with a local .prettierignore, generated ios/SourcePackages AND .gitignore stay ignored.
    await mkdir(path.dirname(sourcePackagesFile), { recursive: true })
    await writeFile(sourcePackagesFile, 'var unused = 1;\n')
    await mkdir(path.dirname(localIgnoredFile), { recursive: true })
    await writeFile(localIgnoredFile, 'export const localIgnored = 1;\n')
    await mkdir(path.dirname(gitIgnoredFile), { recursive: true })
    await writeFile(gitIgnoredFile, '{invalid json')
    await writeFile(
      gitIgnorePath,
      `${originalGitIgnore ?? ''}\n/data/\n`,
    )
    await writeFile(localIgnorePath, 'test-ignored-local/**\n')
    run('npm', ['run', 'format:check'], applicationRoot)
    run('npm', ['run', 'lint'], applicationRoot)

    // 2. Unit tests with TC39 decorators run without app Babel config, and single-file test routes to unit.
    await writeFile(
      decoratedUnitPath,
      [
        "import { describe, expect, it } from 'typeferry/test'",
        'function mark(_target: unknown, ctx: DecoratorContext) { ctx.addInitializer(() => {}) }',
        '@mark',
        'class DecoratedExample {',
        '  value = 42',
        '}',
        "describe('decorated unit', () => {",
        "  it('runs without Babel', () => {",
        '    expect(new DecoratedExample().value).toBe(42)',
        '  })',
        '})',
        '',
      ].join('\n'),
    )
    run(
      'npx',
      ['typeferry', 'test', '--', 'server/decorated-sample.unit.spec.ts'],
      applicationRoot,
    )

    // 3. typeferry clean --cache clears Vite cache, and typeferry typecheck works via typeferry/tsconfig/base.json.
    const viteCacheDir = path.join(applicationRoot, 'node_modules/.vite')
    await mkdir(viteCacheDir, { recursive: true })
    await writeFile(path.join(viteCacheDir, 'marker.json'), '{}')
    run('npx', ['typeferry', 'clean', '--cache'], applicationRoot)
    assert.equal(existsSync(viteCacheDir), false)

    await writeFile(
      tsconfigPath,
      JSON.stringify(
        {
          extends: 'typeferry/tsconfig/base.json',
          compilerOptions: {
            paths: { '@/*': ['./*'] },
          },
          include: ['client/**/*.ts', 'client/**/*.tsx', 'server/**/*.ts'],
        },
        null,
        2,
      ),
    )
    run('npx', ['typeferry', 'typecheck'], applicationRoot)
  } finally {
    await rm(path.join(applicationRoot, 'ios'), { recursive: true, force: true })
    await rm(path.join(applicationRoot, 'test-ignored-local'), { recursive: true, force: true })
    await rm(path.join(applicationRoot, 'data'), { recursive: true, force: true })
    if (originalGitIgnore !== undefined) {
      await writeFile(gitIgnorePath, originalGitIgnore)
    }
    await rm(decoratedUnitPath, { force: true })
    if (originalLocalIgnore === undefined) {
      await rm(localIgnorePath, { force: true })
    } else {
      await writeFile(localIgnorePath, originalLocalIgnore)
    }
    if (originalTsconfig === undefined) {
      await rm(tsconfigPath, { force: true })
    } else {
      await writeFile(tsconfigPath, originalTsconfig)
    }
  }
}

async function verifyTypecheckOrchestration(applicationRoot) {
  const configPath = path.join(applicationRoot, 'typeferry.config.ts')
  const originalConfig = await readFile(configPath, 'utf8')
  const tsconfigPath = path.join(applicationRoot, 'tsconfig.json')
  const extraTsconfigPath = path.join(applicationRoot, 'tsconfig.extra.json')
  const originalTsconfig = existsSync(tsconfigPath)
    ? await readFile(tsconfigPath, 'utf8')
    : undefined
  const managedCacheDir = path.join(
    applicationRoot,
    'node_modules/.cache/typeferry/typecheck',
  )

  try {
    await writeFile(
      tsconfigPath,
      JSON.stringify(
        {
          extends: 'typeferry/tsconfig/base.json',
          compilerOptions: {
            paths: { '@/*': ['./*'] },
          },
          include: ['client/**/*.ts', 'client/**/*.tsx', 'server/**/*.ts'],
        },
        null,
        2,
      ),
    )
    await writeFile(
      extraTsconfigPath,
      JSON.stringify(
        {
          extends: 'typeferry/tsconfig/base.json',
          include: ['test/**/*.ts'],
        },
        null,
        2,
      ),
    )
    await writeFile(
      configPath,
      [
        "import { defineConfig } from 'typeferry/config'",
        '',
        'export default defineConfig({',
        '  build: {',
        '    sourceMaps: false,',
        '    server: {',
        `      external: ['${EXTERNAL_PACKAGE}'],`,
        '    },',
        '  },',
        '  typecheck: {',
        '    projects: [',
        "      { path: 'tsconfig.json', name: 'runtime', groups: ['runtime'], maxOldSpaceSizeMb: 4096 },",
        "      { path: 'tsconfig.extra.json', name: 'extra', groups: ['extra'] },",
        '    ],',
        '    concurrency: 2,',
        '  },',
        '})',
        '',
      ].join('\n'),
    )

    const allOutput = run('npx', ['typeferry', 'typecheck'], applicationRoot, false)
    assert.match(allOutput, /Typecheck summary:/u)
    assert.match(allOutput, /PASS\s+runtime \(tsconfig\.json\)/u)
    assert.match(allOutput, /PASS\s+extra \(tsconfig\.extra\.json\)/u)
    assert.match(allOutput, /Total: 2 projects, 2 passed, 0 failed/u)
    assert.equal(existsSync(managedCacheDir), true)

    const groupOutput = run(
      'npx',
      ['typeferry', 'typecheck', '--group', 'runtime'],
      applicationRoot,
      false,
    )
    assert.match(groupOutput, /PASS\s+runtime \(tsconfig\.json\)/u)
    assert.equal(groupOutput.includes('tsconfig.extra.json'), false)

    const fileScopedOutput = run(
      'npx',
      ['typeferry', 'typecheck', '--files', 'client/main.ts'],
      applicationRoot,
      false,
    )
    assert.match(fileScopedOutput, /PASS\s+runtime \(tsconfig\.json\)/u)
    assert.equal(fileScopedOutput.includes('tsconfig.extra.json'), false)

    run('npx', ['typeferry', 'clean', '--cache'], applicationRoot, false)
    assert.equal(existsSync(managedCacheDir), false)
  } finally {
    await rm(extraTsconfigPath, { force: true })
    await rm(managedCacheDir, { recursive: true, force: true })
    await writeFile(configPath, originalConfig)
    if (originalTsconfig === undefined) {
      await rm(tsconfigPath, { force: true })
    } else {
      await writeFile(tsconfigPath, originalTsconfig)
    }
  }
}

async function verifyBrowserDeclarationIsolation(applicationRoot) {
  const strictTsconfigPath = path.join(applicationRoot, 'tsconfig.client-strict.json')
  const strictClientEntryPath = path.join(applicationRoot, 'client/strict-types-check.tsx')
  const strictReactAmbientPath = path.join(applicationRoot, 'client/react-ambient.d.ts')

  try {
    await writeFile(
      strictReactAmbientPath,
      [
        'declare namespace React {',
        '  export type ReactNode = unknown',
        '  export type PropsWithChildren<P = unknown> = P & { children?: ReactNode }',
        '  export type SetStateAction<S> = S | ((prevState: S) => S)',
        '  export type Dispatch<A> = (value: A) => void',
        '  export interface Context<T> { Provider: unknown; Consumer: unknown; displayName?: string; readonly _value?: T }',
        '  export namespace JSX { export interface Element {} }',
        '}',
        "declare module 'react' {",
        '  export = React',
        '}',
        '',
      ].join('\n'),
    )

    await writeFile(
      strictClientEntryPath,
      [
        "import { Client } from 'typeferry/client'",
        "import { ClientProvider, useAuth, useClient, useMongoLivePublication } from 'typeferry/react'",
        '',
        'export const checks = [Client, ClientProvider, useAuth, useClient, useMongoLivePublication]',
        '',
      ].join('\n'),
    )

    await writeFile(
      strictTsconfigPath,
      JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'bundler',
            esModuleInterop: true,
            strict: true,
            noEmit: true,
            jsx: 'react-jsx',
            lib: ['ES2022', 'DOM', 'DOM.Iterable'],
            types: [],
            skipLibCheck: false,
          },
          include: ['client/react-ambient.d.ts', 'client/strict-types-check.tsx'],
        },
        null,
        2,
      ),
    )

    run(
      'npx',
      ['typeferry', 'typecheck', '--', '-p', 'tsconfig.client-strict.json'],
      applicationRoot,
      false,
    )
  } finally {
    await rm(strictTsconfigPath, { force: true })
    await rm(strictClientEntryPath, { force: true })
    await rm(strictReactAmbientPath, { force: true })
  }
}

async function verifyTemplateReferenceSurface(applicationRoot, cleanNoticeEnv) {
  const installedManifest = JSON.parse(
    await readFile(
      path.join(applicationRoot, 'node_modules/typeferry/package.json'),
      'utf8',
    ),
  )
  const expectedTemplateUrl = `https://github.com/techstertech/typeferry/tree/v${installedManifest.version}/template`

  const packagedAgents = await readFile(
    path.join(applicationRoot, 'node_modules/typeferry/dist/AGENTS.md'),
    'utf8',
  )
  assert.ok(packagedAgents.includes(expectedTemplateUrl))
  assertNoRelativeMarkdownLinks(packagedAgents)

  const helpOutput = run('npx', ['typeferry', '--help'], applicationRoot, false)
  assert.match(helpOutput, /Usage: typeferry/u)
  assert.ok(helpOutput.includes(expectedTemplateUrl))
  assert.ok(helpOutput.includes('node_modules/typeferry/dist/AGENTS.md'))

  const unknownCmdResult = spawnSync('npx', ['typeferry', 'unknown-cmd'], {
    cwd: applicationRoot,
    encoding: 'utf8',
    env: cleanNoticeEnv,
  })
  assert.notEqual(unknownCmdResult.status, 0)
  assert.equal(countOccurrences(unknownCmdResult.stderr, 'Usage: typeferry'), 1)
  assert.equal(
    countOccurrences(unknownCmdResult.stderr, 'node_modules/typeferry/dist/AGENTS.md'),
    1,
  )

  const clientEntryPath = path.join(applicationRoot, 'client/index.html')
  const parkedEntryPath = path.join(applicationRoot, 'client/index.html.parked')
  await rename(clientEntryPath, parkedEntryPath)
  try {
    const missingEntryResult = spawnSync('npx', ['typeferry', 'build'], {
      cwd: applicationRoot,
      encoding: 'utf8',
      env: cleanNoticeEnv,
    })
    assert.notEqual(missingEntryResult.status, 0)
    assert.match(missingEntryResult.stderr, /client\/index\.html/u)
    assert.equal(
      countOccurrences(missingEntryResult.stderr, 'node_modules/typeferry/dist/AGENTS.md'),
      1,
    )
    assert.equal(missingEntryResult.stderr.includes('Usage: typeferry'), false)
  } finally {
    await rename(parkedEntryPath, clientEntryPath)
  }
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
