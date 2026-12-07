import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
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

    await writeFixture(applicationRoot, packageFile)
    run('npm', ['install', '--no-audit', '--no-fund'], applicationRoot)
    run('npm', ['run', 'format:check'], applicationRoot)
    run('npm', ['run', 'lint'], applicationRoot)
    await verifyZeroConfigFailureModes(applicationRoot)
    await verifyOverrideMode(applicationRoot)
    run('npm', ['run', 'build'], applicationRoot)
    run('npm', ['run', 'test'], applicationRoot)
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
    ['client/main.ts', "document.body.textContent = 'TypeFerry'\n"],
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

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
