import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'

import { afterEach, describe, expect, it } from 'vitest'

import { resolveApplicationConfig } from './config'
import type { ResolvedTypecheckProject } from './typecheck-projects'
import { createSafeSpawnInvocation } from './tool-process'
import {
  buildManagedBuildInfoPath,
  buildProjectEnvironment,
  buildProjectInvocationArguments,
  executeTypecheckProjects,
  formatTypecheckSummary,
  resolveTypecheckBinary,
} from './typecheck-runner'

const temporaryRoots: string[] = []

afterEach(async () => {
  await Promise.all(
    temporaryRoots
      .splice(0)
      .map(root => rm(root, { force: true, recursive: true })),
  )
})

async function createTempRoot(prefix = 'typeferry-tsc-runner-'): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix))
  temporaryRoots.push(root)
  return root
}

function createCaptureStream(): {
  readonly stream: PassThrough
  readonly read: () => string
} {
  const stream = new PassThrough()
  const chunks: Buffer[] = []
  stream.on('data', (chunk: Buffer) => chunks.push(chunk))
  return {
    stream,
    read: () => Buffer.concat(chunks).toString('utf8'),
  }
}

describe('typecheck runner helpers', () => {
  it('builds collision-free managed tsbuildinfo paths per project and engine', () => {
    const root = '/workspace/app'
    const cacheDir = 'node_modules/.cache/typeferry/typecheck'

    const pathA = buildManagedBuildInfoPath(
      root,
      cacheDir,
      'a/b/tsconfig.json',
      'tsc',
    )
    const pathB = buildManagedBuildInfoPath(
      root,
      cacheDir,
      'a-b/tsconfig.json',
      'tsc',
    )
    const pathTsgo = buildManagedBuildInfoPath(
      root,
      cacheDir,
      'a/b/tsconfig.json',
      'tsgo',
    )

    expect(pathA).toContain(path.resolve(root, cacheDir))
    expect(pathA.endsWith('.tsbuildinfo')).toBe(true)
    expect(pathA).not.toBe(pathB)
    expect(pathA).not.toBe(pathTsgo)
  })

  it('constructs noEmit incremental and build-mode invocations appropriately', () => {
    const noEmitProject: ResolvedTypecheckProject = {
      path: 'tsconfig.json',
      name: 'runtime',
      groups: [],
      mode: 'noEmit',
      engine: 'tsc',
      incremental: true,
    }
    const noEmitArgs = buildProjectInvocationArguments(noEmitProject, {
      root: '/workspace/app',
      cacheDir: 'node_modules/.cache/typeferry/typecheck',
      tscArguments: ['--noErrorTruncation'],
      explicitNoCache: false,
      isTTY: false,
    })
    expect(noEmitArgs.slice(0, 4)).toEqual([
      '--noEmit',
      '-p',
      'tsconfig.json',
      '--incremental',
    ])
    expect(noEmitArgs[4]).toBe('--tsBuildInfoFile')
    expect(noEmitArgs[5]).toContain('.tsbuildinfo')
    expect(noEmitArgs[6]).toBe('--noErrorTruncation')

    // Caller-supplied --tsBuildInfoFile skips managed cache injection.
    const explicitCacheArgs = buildProjectInvocationArguments(noEmitProject, {
      root: '/workspace/app',
      cacheDir: 'node_modules/.cache/typeferry/typecheck',
      tscArguments: ['--tsBuildInfoFile', 'custom.tsbuildinfo'],
      explicitNoCache: false,
      isTTY: false,
    })
    expect(explicitCacheArgs).toEqual([
      '--noEmit',
      '-p',
      'tsconfig.json',
      '--tsBuildInfoFile',
      'custom.tsbuildinfo',
    ])

    // Build mode uses -b, never passes --noEmit or --tsBuildInfoFile, and passes --force when --no-cache is set.
    const buildProject: ResolvedTypecheckProject = {
      path: 'tsconfig.tests.json',
      name: 'tests',
      groups: [],
      mode: 'build',
      engine: 'tsc',
      incremental: true,
    }
    expect(
      buildProjectInvocationArguments(buildProject, {
        root: '/workspace/app',
        cacheDir: 'node_modules/.cache/typeferry/typecheck',
        tscArguments: [],
        explicitNoCache: true,
        isTTY: true,
      }),
    ).toEqual(['-b', 'tsconfig.tests.json', '--force', '--pretty'])
  })

  it('resolves consumer-installed tsgo binary and throws actionable guidance when missing', async () => {
    const missingRoot = await createTempRoot()
    await writeFile(path.join(missingRoot, 'package.json'), '{"name":"missing"}')
    expect(() => resolveTypecheckBinary(missingRoot, 'tsgo')).toThrow(
      /@typescript\/native-preview/u,
    )

    const presentRoot = await createTempRoot()
    const pkgDir = path.join(
      presentRoot,
      'node_modules/@typescript/native-preview',
    )
    await mkdir(path.join(pkgDir, 'bin'), { recursive: true })
    await writeFile(path.join(presentRoot, 'package.json'), '{"name":"present"}')
    await writeFile(
      path.join(pkgDir, 'package.json'),
      JSON.stringify({
        name: '@typescript/native-preview',
        bin: { tsgo: 'bin/tsgo.js' },
      }),
    )
    await writeFile(path.join(pkgDir, 'bin/tsgo.js'), 'console.log("tsgo")\n')

    const resolved = resolveTypecheckBinary(presentRoot, 'tsgo')
    expect(resolved.command).toBe(process.execPath)
    expect(resolved.prefixArguments).toEqual([
      await import('node:fs').then(fs =>
        fs.realpathSync(path.join(pkgDir, 'bin/tsgo.js')),
      ),
    ])
  })
})

describe('parallel execution, buffering, heap isolation, and timing summary', () => {
  it('caps concurrency, buffers output per project without interleaving, and reports all failures', async () => {
    const root = await createTempRoot()
    const activeDir = path.join(root, '.active')
    const peakFile = path.join(root, '.peak')
    const heapLogFile = path.join(root, '.heaps')
    const fakeRunner = path.join(root, 'fake-tsc.mjs')
    await mkdir(activeDir, { recursive: true })
    await writeFile(peakFile, '0')
    await writeFile(heapLogFile, '')

    await writeFile(
      fakeRunner,
      [
        "import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'",
        "import path from 'node:path'",
        'const args = process.argv.slice(2)',
        "const pIndex = args.indexOf('-p')",
        "const project = pIndex !== -1 ? args[pIndex + 1] : 'unknown'",
        `const activeFile = path.join(${JSON.stringify(activeDir)}, project.replace(/[^a-z0-9]/gi, '_'))`,
        'writeFileSync(activeFile, "1")',
        `const currentActive = readdirSync(${JSON.stringify(activeDir)}).length`,
        `const prevPeak = Number(readFileSync(${JSON.stringify(peakFile)}, 'utf8'))`,
        `if (currentActive > prevPeak) writeFileSync(${JSON.stringify(peakFile)}, String(currentActive))`,
        `appendFileSync(${JSON.stringify(heapLogFile)}, project + '=' + (process.env.NODE_OPTIONS ?? '') + '\\n')`,
        'await new Promise(resolve => setTimeout(resolve, 60))',
        'process.stdout.write(`line-1:${project}\\n`)',
        'process.stdout.write(`line-2:${project}\\n`)',
        'rmSync(activeFile, { force: true })',
        'if (project.includes("fail")) {',
        '  process.stderr.write(`error-in:${project}\\n`)',
        '  process.exit(2)',
        '}',
      ].join('\n'),
    )

    const config = resolveApplicationConfig(root)
    const projects: ResolvedTypecheckProject[] = [
      {
        path: 'tsconfig.pass-1.json',
        name: 'pass-1',
        groups: [],
        mode: 'noEmit',
        engine: 'tsc',
        incremental: false,
        maxOldSpaceSizeMb: 2048,
      },
      {
        path: 'tsconfig.fail-1.json',
        name: 'fail-1',
        groups: [],
        mode: 'noEmit',
        engine: 'tsc',
        incremental: false,
        maxOldSpaceSizeMb: 4096,
      },
      {
        path: 'tsconfig.pass-2.json',
        name: 'pass-2',
        groups: [],
        mode: 'noEmit',
        engine: 'tsc',
        incremental: false,
      },
      {
        path: 'tsconfig.fail-2.json',
        name: 'fail-2',
        groups: [],
        mode: 'noEmit',
        engine: 'tsgo',
        incremental: false,
        maxOldSpaceSizeMb: 8192,
      },
    ]

    const stdout = createCaptureStream()
    const stderr = createCaptureStream()
    const cleanEnv = { ...process.env }
    delete cleanEnv['NODE_OPTIONS']

    const exitCode = await executeTypecheckProjects(config, projects, {
      tscArguments: [],
      concurrency: 2,
      failFast: false,
      explicitNoCache: false,
      baseEnvironment: cleanEnv,
      isTTY: false,
      stdout: stdout.stream,
      stderr: stderr.stream,
      resolveBinary: () => ({
        command: process.execPath,
        prefixArguments: [fakeRunner],
      }),
    })

    expect(exitCode).toBe(2)

    const { readFile } = await import('node:fs/promises')
    const peak = Number(await readFile(peakFile, 'utf8'))
    expect(peak).toBe(2)

    const heaps = await readFile(heapLogFile, 'utf8')
    expect(heaps).toContain('tsconfig.pass-1.json=--max-old-space-size=2048')
    expect(heaps).toContain('tsconfig.fail-1.json=--max-old-space-size=4096')
    // tsgo must not receive NODE_OPTIONS heap limit.
    expect(heaps).toContain('tsconfig.fail-2.json=\n')

    const outText = stdout.read()
    const errText = stderr.read()
    // Output preserves deterministic project order without line interleaving.
    expect(outText).toContain('line-1:tsconfig.pass-1.json\nline-2:tsconfig.pass-1.json')
    expect(outText).toContain('line-1:tsconfig.fail-1.json\nline-2:tsconfig.fail-1.json')
    expect(outText).toContain('Typecheck summary:')
    expect(outText).toContain('PASS  pass-1 (tsconfig.pass-1.json)')
    expect(outText).toContain('FAIL  fail-1 (tsconfig.fail-1.json)')
    expect(outText).toContain('FAIL  fail-2 (tsconfig.fail-2.json)')
    expect(outText).toContain('Total: 4 projects, 2 passed, 2 failed')
    expect(errText).toContain('error-in:tsconfig.fail-1.json')
    expect(errText).toContain('error-in:tsconfig.fail-2.json')

    // Caller-supplied NODE_OPTIONS heap limit is preserved for tsc and untouched for tsgo.
    expect(
      buildProjectEnvironment(
        { NODE_OPTIONS: '--max-old-space-size=4096' },
        projects[0]!,
      ),
    ).toEqual({ NODE_OPTIONS: '--max-old-space-size=4096' })
    expect(
      buildProjectEnvironment(
        { NODE_OPTIONS: '--max-old-space-size=4096' },
        projects[3]!,
      ),
    ).toEqual({ NODE_OPTIONS: '--max-old-space-size=4096' })
  })

  it('stops queued work under --fail-fast', async () => {
    const root = await createTempRoot()
    const startedFile = path.join(root, '.started')
    const fakeRunner = path.join(root, 'fail-fast.mjs')
    await writeFile(startedFile, '')
    await writeFile(
      fakeRunner,
      [
        "import { appendFileSync } from 'node:fs'",
        'const args = process.argv.slice(2)',
        "const project = args[args.indexOf('-p') + 1]",
        `appendFileSync(${JSON.stringify(startedFile)}, project + '\\n')`,
        'if (project === "tsconfig.a.json") process.exit(2)',
      ].join('\n'),
    )

    const config = resolveApplicationConfig(root)
    const projects: ResolvedTypecheckProject[] = [
      { path: 'tsconfig.a.json', name: 'a', groups: [], mode: 'noEmit', engine: 'tsc', incremental: false },
      { path: 'tsconfig.b.json', name: 'b', groups: [], mode: 'noEmit', engine: 'tsc', incremental: false },
      { path: 'tsconfig.c.json', name: 'c', groups: [], mode: 'noEmit', engine: 'tsc', incremental: false },
    ]

    const stdout = createCaptureStream()
    const stderr = createCaptureStream()

    const exitCode = await executeTypecheckProjects(config, projects, {
      tscArguments: [],
      concurrency: 1,
      failFast: true,
      explicitNoCache: false,
      isTTY: false,
      stdout: stdout.stream,
      stderr: stderr.stream,
      resolveBinary: () => ({
        command: process.execPath,
        prefixArguments: [fakeRunner],
      }),
    })

    expect(exitCode).toBe(2)
    const { readFile } = await import('node:fs/promises')
    const started = (await readFile(startedFile, 'utf8')).trim().split('\n')
    expect(started).toEqual(['tsconfig.a.json'])
    expect(stdout.read()).toContain('2 skipped')
  })

  it('runs real tsc incremental and tsc -b project-reference builds cleanly', async () => {
    const root = await createTempRoot()
    await mkdir(path.join(root, 'lib'), { recursive: true })
    await mkdir(path.join(root, 'app'), { recursive: true })

    await writeFile(
      path.join(root, 'tsconfig.lib.json'),
      JSON.stringify({
        compilerOptions: {
          composite: true,
          declaration: true,
          emitDeclarationOnly: true,
          outDir: './.cache/lib-out',
          tsBuildInfoFile: './.cache/lib.tsbuildinfo',
          strict: true,
          module: 'ESNext',
          moduleResolution: 'bundler',
        },
        include: ['lib/**/*.ts'],
      }),
    )
    await writeFile(
      path.join(root, 'tsconfig.app.json'),
      JSON.stringify({
        compilerOptions: {
          composite: true,
          noEmit: true,
          strict: true,
          module: 'ESNext',
          moduleResolution: 'bundler',
        },
        references: [{ path: './tsconfig.lib.json' }],
        include: ['app/**/*.ts'],
      }),
    )
    await writeFile(
      path.join(root, 'tsconfig.standalone.json'),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          module: 'ESNext',
          moduleResolution: 'bundler',
        },
        include: ['standalone/**/*.ts'],
      }),
    )
    await mkdir(path.join(root, 'standalone'), { recursive: true })
    await writeFile(path.join(root, 'lib/math.ts'), 'export const add = (a: number, b: number): number => a + b\n')
    await writeFile(
      path.join(root, 'app/main.ts'),
      "import { add } from '../lib/math'\nexport const total: number = add(1, 2)\n",
    )
    await writeFile(
      path.join(root, 'standalone/check.ts'),
      'export const ok: boolean = true\n',
    )

    const config = resolveApplicationConfig(root)
    const projects: ResolvedTypecheckProject[] = [
      {
        path: 'tsconfig.app.json',
        name: 'app-ref',
        groups: [],
        mode: 'build',
        engine: 'tsc',
        incremental: true,
      },
      {
        path: 'tsconfig.standalone.json',
        name: 'standalone',
        groups: [],
        mode: 'noEmit',
        engine: 'tsc',
        incremental: true,
      },
    ]

    const stdout = createCaptureStream()
    const stderr = createCaptureStream()
    const exitCode = await executeTypecheckProjects(config, projects, {
      tscArguments: [],
      concurrency: 2,
      failFast: false,
      explicitNoCache: false,
      isTTY: false,
      stdout: stdout.stream,
      stderr: stderr.stream,
    })

    expect(exitCode).toBe(0)
    const out = stdout.read()
    expect(out).toContain('app-ref (tsconfig.app.json) (tsc -b')
    expect(out).toContain('standalone (tsconfig.standalone.json) (tsc')

    const { existsSync } = await import('node:fs')
    const managedCache = buildManagedBuildInfoPath(
      root,
      config.typecheck.cacheDir,
      'tsconfig.standalone.json',
      'tsc',
    )
    expect(existsSync(managedCache)).toBe(true)
    expect(existsSync(path.join(root, '.cache/lib.tsbuildinfo'))).toBe(true)
  }, 30_000)

  it('formats single and multi-project summaries concisely', () => {
    const text = formatTypecheckSummary(
      [
        {
          project: {
            path: 'tsconfig.json',
            name: 'tsconfig.json',
            groups: [],
            mode: 'noEmit',
            engine: 'tsc',
            incremental: true,
          },
          exitCode: 0,
          stdout: '',
          stderr: '',
          durationMs: 412,
        },
      ],
      420,
      1,
    )
    expect(text).toContain('PASS  tsconfig.json (tsc, 412ms)')
    expect(text).toContain('Total: 1 project, 1 passed, 0 failed in 420ms')
  })

  it('builds shell-free spawn invocations and rejects control characters', () => {
    const invocation = createSafeSpawnInvocation('tsc', ['--noEmit'])
    expect(invocation.shell).toBe(false)
    expect(invocation.file).toBe('tsc')
    expect(invocation.args).toEqual(['--noEmit'])

    expect(() =>
      createSafeSpawnInvocation('tsc', ['--project', 'bad\narg']),
    ).toThrow('control characters')
  })
})
