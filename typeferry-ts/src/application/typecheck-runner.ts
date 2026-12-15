import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'

import { resolveTypecheckCacheDirectory } from './clean'
import type { ResolvedApplicationConfig, TypecheckEngine } from './config'
import {
  createSafeSpawnInvocation,
  hasCliFlag,
  resolvePackageBinaryFromRoot,
} from './tool-process'
import type { ResolvedTypecheckProject } from './typecheck-projects'

const DEFAULT_MAX_TYPECHECK_CONCURRENCY = 4
const JS_SCRIPT_EXTENSION_PATTERN = /\.(?:[cm]?js)$/iu
const TSGO_PACKAGE_NAME = '@typescript/native-preview'

export interface ResolvedTypecheckBinary {
  readonly command: string
  readonly prefixArguments: readonly string[]
}

export interface ProjectExecutionResult {
  readonly project: ResolvedTypecheckProject
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
  readonly durationMs: number
}

export interface ExecuteTypecheckProjectsOptions {
  readonly tscArguments: readonly string[]
  readonly concurrency?: number | undefined
  readonly failFast?: boolean | undefined
  readonly explicitNoCache?: boolean | undefined
  readonly baseEnvironment?: NodeJS.ProcessEnv | undefined
  readonly stdout?: NodeJS.WritableStream | undefined
  readonly stderr?: NodeJS.WritableStream | undefined
  readonly isTTY?: boolean | undefined
  readonly resolveBinary?:
    | ((root: string, engine: TypecheckEngine) => ResolvedTypecheckBinary)
    | undefined
}

/**
 * Applies `maxOldSpaceSizeMb` through `NODE_OPTIONS` without overwriting an
 * explicit heap limit supplied by the caller.
 */
export function buildTypecheckEnvironment(
  baseEnvironment: NodeJS.ProcessEnv,
  maxOldSpaceSizeMb: number | undefined,
): NodeJS.ProcessEnv {
  if (maxOldSpaceSizeMb === undefined) {
    return baseEnvironment
  }

  const currentNodeOptions = baseEnvironment['NODE_OPTIONS'] ?? ''
  if (/--max-old-space-size(?:=|\s)/u.test(currentNodeOptions)) {
    return baseEnvironment
  }

  const heapFlag = `--max-old-space-size=${maxOldSpaceSizeMb}`
  const nextNodeOptions = currentNodeOptions.trim()
    ? `${currentNodeOptions.trim()} ${heapFlag}`
    : heapFlag

  return {
    ...baseEnvironment,
    NODE_OPTIONS: nextNodeOptions,
  }
}

/**
 * Returns the bounded default parallel worker count for `noEmit` projects.
 */
export function resolveDefaultTypecheckConcurrency(): number {
  const available =
    typeof os.availableParallelism === 'function'
      ? os.availableParallelism()
      : os.cpus().length
  return Math.min(DEFAULT_MAX_TYPECHECK_CONCURRENCY, Math.max(1, available))
}

/**
 * Resolves the `tsc` or consumer-installed `tsgo` executable for `root`.
 */
export function resolveTypecheckBinary(
  root: string,
  engine: TypecheckEngine,
): ResolvedTypecheckBinary {
  if (engine === 'tsc') {
    const tscBinary = resolvePackageBinaryFromRoot(
      root,
      'typescript',
      'bin/tsc',
    )
    return {
      command: process.execPath,
      prefixArguments: [tscBinary],
    }
  }

  const tsgoBinary = findConsumerTsgoBinary(root)
  if (tsgoBinary === undefined) {
    throw new Error(
      `TypeFerry typecheck error: tsgo engine requested, but "${TSGO_PACKAGE_NAME}" (tsgo) is not installed in ${root}. Install "${TSGO_PACKAGE_NAME}" as a devDependency or switch to --engine tsc.`,
    )
  }

  if (JS_SCRIPT_EXTENSION_PATTERN.test(tsgoBinary)) {
    return {
      command: process.execPath,
      prefixArguments: [tsgoBinary],
    }
  }

  return {
    command: tsgoBinary,
    prefixArguments: [],
  }
}

function findConsumerTsgoBinary(root: string): string | undefined {
  try {
    const appRequire = createRequire(path.join(root, 'package.json'))
    const manifestPath = appRequire.resolve(`${TSGO_PACKAGE_NAME}/package.json`)
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      readonly bin?: string | Readonly<Record<string, string>>
    }
    const relativeBin =
      typeof manifest.bin === 'string'
        ? manifest.bin
        : manifest.bin?.['tsgo']
    if (relativeBin) {
      const candidate = path.resolve(path.dirname(manifestPath), relativeBin)
      if (existsSync(candidate)) {
        return realpathSync(candidate)
      }
    }
  } catch {
    // Fall back to searching ancestor node_modules/.bin directories below.
  }

  const binaryName = process.platform === 'win32' ? 'tsgo.cmd' : 'tsgo'
  let current = path.resolve(root)
  while (true) {
    const candidate = path.join(current, 'node_modules', '.bin', binaryName)
    if (existsSync(candidate)) {
      return candidate
    }
    const parent = path.dirname(current)
    if (parent === current) {
      return undefined
    }
    current = parent
  }
}

/**
 * Computes a collision-free managed `.tsbuildinfo` path inside `cacheDir`
 * keyed by normalized project path and typecheck engine.
 */
export function buildManagedBuildInfoPath(
  root: string,
  cacheDir: string,
  projectPath: string,
  engine: TypecheckEngine,
): string {
  const absCacheDir = path.resolve(root, cacheDir)
  const slug =
    projectPath.replace(/[^a-zA-Z0-9._-]+/gu, '_').replace(/^_+|_+$/gu, '') ||
    'tsconfig'
  const hash = createHash('sha256')
    .update(`${projectPath}\0${engine}`)
    .digest('hex')
    .slice(0, 8)
  return path.join(absCacheDir, `${slug}-${hash}.tsbuildinfo`)
}

/**
 * Builds the CLI argument vector for one resolved `tsconfig` project.
 */
export function buildProjectInvocationArguments(
  project: ResolvedTypecheckProject,
  options: {
    readonly root: string
    readonly cacheDir: string
    readonly tscArguments: readonly string[]
    readonly explicitNoCache: boolean
    readonly isTTY: boolean
  },
): string[] {
  const arguments_: string[] = []
  const callerConfiguredPretty = hasCliFlag(options.tscArguments, ['--pretty'])

  if (project.mode === 'build') {
    arguments_.push('-b', project.path)
    if (
      options.explicitNoCache &&
      !hasCliFlag(options.tscArguments, ['--force', '-f'])
    ) {
      arguments_.push('--force')
    }
  } else {
    const hasExplicitNoEmit = hasCliFlag(options.tscArguments, ['--noEmit'])
    if (!hasExplicitNoEmit) {
      arguments_.push('--noEmit')
    }
    arguments_.push('-p', project.path)

    const hasExplicitIncremental = hasCliFlag(options.tscArguments, [
      '--incremental',
      '-i',
      '--tsBuildInfoFile',
    ])
    if (project.incremental && !hasExplicitIncremental) {
      arguments_.push(
        '--incremental',
        '--tsBuildInfoFile',
        buildManagedBuildInfoPath(
          options.root,
          options.cacheDir,
          project.path,
          project.engine,
        ),
      )
    }
  }

  if (options.isTTY && !callerConfiguredPretty) {
    arguments_.push('--pretty')
  }

  arguments_.push(...options.tscArguments)
  return arguments_
}

/**
 * Formats an environment map for a project; `tsgo` ignores Node heap flags so
 * its environment is returned unchanged.
 */
export function buildProjectEnvironment(
  baseEnvironment: NodeJS.ProcessEnv,
  project: ResolvedTypecheckProject,
): NodeJS.ProcessEnv {
  if (project.engine === 'tsgo') {
    return baseEnvironment
  }
  return buildTypecheckEnvironment(baseEnvironment, project.maxOldSpaceSizeMb)
}

/**
 * Executes `mode: 'build'` projects sequentially followed by `mode: 'noEmit'`
 * projects in a concurrency-capped worker pool, writing non-interleaved output
 * and a per-project timing summary.
 */
export async function executeTypecheckProjects(
  config: ResolvedApplicationConfig,
  projects: readonly ResolvedTypecheckProject[],
  options: ExecuteTypecheckProjectsOptions,
): Promise<number> {
  const stdout = options.stdout ?? process.stdout
  const stderr = options.stderr ?? process.stderr
  const isTTY = options.isTTY ?? Boolean(process.stdout.isTTY)
  const failFast = options.failFast ?? false
  const explicitNoCache = options.explicitNoCache ?? false
  const binaryResolver = options.resolveBinary ?? resolveTypecheckBinary
  const effectiveConcurrency =
    options.concurrency ??
    config.typecheck.concurrency ??
    resolveDefaultTypecheckConcurrency()

  const needsManagedCacheDir =
    !hasCliFlag(options.tscArguments, [
      '--incremental',
      '-i',
      '--tsBuildInfoFile',
    ]) &&
    projects.some(
      project => project.mode === 'noEmit' && project.incremental,
    )

  if (needsManagedCacheDir) {
    await mkdir(resolveTypecheckCacheDirectory(config), { recursive: true })
  }

  const baseEnv = options.baseEnvironment ?? process.env
  const binaries = new Map<TypecheckEngine, ResolvedTypecheckBinary>()
  for (const project of projects) {
    if (!binaries.has(project.engine)) {
      binaries.set(project.engine, binaryResolver(config.root, project.engine))
    }
  }

  const indexedProjects = projects.map((project, index) => ({ index, project }))
  const buildEntries = indexedProjects.filter(
    entry => entry.project.mode === 'build',
  )
  const noEmitEntries = indexedProjects.filter(
    entry => entry.project.mode === 'noEmit',
  )

  const results: Array<ProjectExecutionResult | undefined> = new Array(
    projects.length,
  ).fill(undefined)
  let aborted = false
  const runStartMs = performance.now()

  const runEntry = async (entry: {
    readonly index: number
    readonly project: ResolvedTypecheckProject
  }): Promise<ProjectExecutionResult> => {
    const binary = binaries.get(entry.project.engine)
    if (binary === undefined) {
      throw new Error(`Missing resolved binary for engine ${entry.project.engine}`)
    }

    const projectArgs = buildProjectInvocationArguments(entry.project, {
      root: config.root,
      cacheDir: config.typecheck.cacheDir,
      tscArguments: options.tscArguments,
      explicitNoCache,
      isTTY,
    })
    const env = buildProjectEnvironment(baseEnv, entry.project)
    const outcome = await runBufferedCommand(
      binary.command,
      [...binary.prefixArguments, ...projectArgs],
      config.root,
      env,
    )

    const result: ProjectExecutionResult = {
      project: entry.project,
      ...outcome,
    }
    results[entry.index] = result
    return result
  }

  for (const entry of buildEntries) {
    if (aborted) break
    const result = await runEntry(entry)
    if (result.exitCode !== 0 && failFast) {
      aborted = true
    }
  }

  if (!aborted && noEmitEntries.length > 0) {
    const workerCount = Math.min(effectiveConcurrency, noEmitEntries.length)
    let cursor = 0

    const workers = Array.from({ length: workerCount }, async () => {
      while (!aborted) {
        const currentIndex = cursor
        cursor += 1
        const entry = noEmitEntries[currentIndex]
        if (entry === undefined) return

        const result = await runEntry(entry)
        if (result.exitCode !== 0 && failFast) {
          aborted = true
        }
      }
    })

    await Promise.all(workers)
  }

  const totalDurationMs = performance.now() - runStartMs
  const completedResults = results.filter(
    (result): result is ProjectExecutionResult => result !== undefined,
  )

  emitOrderedProjectOutputs(
    completedResults,
    projects.length,
    stdout,
    stderr,
  )
  stdout.write(
    formatTypecheckSummary(
      completedResults,
      totalDurationMs,
      projects.length,
    ),
  )

  const firstFailure = completedResults.find(result => result.exitCode !== 0)
  return firstFailure?.exitCode ?? 0
}

function emitOrderedProjectOutputs(
  results: readonly ProjectExecutionResult[],
  totalRequested: number,
  stdout: NodeJS.WritableStream,
  stderr: NodeJS.WritableStream,
): void {
  for (const result of results) {
    const hasOutput =
      result.stdout.trim().length > 0 || result.stderr.trim().length > 0
    if (!hasOutput && result.exitCode === 0) continue

    if (totalRequested > 1) {
      const label = formatProjectLabel(result.project)
      const mode = formatEngineMode(result.project)
      const header = `--- typecheck: ${label} (${mode}) ---\n`
      if (result.stderr.trim().length > 0 && result.stdout.trim().length === 0) {
        stderr.write(header)
      } else {
        stdout.write(header)
      }
    }

    if (result.stdout.length > 0) {
      stdout.write(
        result.stdout.endsWith('\n') ? result.stdout : `${result.stdout}\n`,
      )
    }
    if (result.stderr.length > 0) {
      stderr.write(
        result.stderr.endsWith('\n') ? result.stderr : `${result.stderr}\n`,
      )
    }
  }
}

/**
 * Formats the per-project pass/fail timing summary printed after execution.
 */
export function formatTypecheckSummary(
  results: readonly ProjectExecutionResult[],
  totalDurationMs: number,
  totalRequested: number = results.length,
): string {
  const lines = ['Typecheck summary:']
  let passedCount = 0
  let failedCount = 0

  for (const result of results) {
    const label = formatProjectLabel(result.project)
    const mode = formatEngineMode(result.project)
    const duration = formatDuration(result.durationMs)
    if (result.exitCode === 0) {
      passedCount += 1
      lines.push(`  PASS  ${label} (${mode}, ${duration})`)
    } else {
      failedCount += 1
      lines.push(
        `  FAIL  ${label} (${mode}, ${duration}) [exit ${result.exitCode}]`,
      )
    }
  }

  const skippedCount = Math.max(0, totalRequested - results.length)
  const noun = totalRequested === 1 ? 'project' : 'projects'
  const skippedSuffix = skippedCount > 0 ? `, ${skippedCount} skipped` : ''
  lines.push(
    `Total: ${totalRequested} ${noun}, ${passedCount} passed, ${failedCount} failed${skippedSuffix} in ${formatDuration(totalDurationMs)}`,
  )

  return `${lines.join('\n')}\n`
}

function formatProjectLabel(project: ResolvedTypecheckProject): string {
  return project.name !== project.path
    ? `${project.name} (${project.path})`
    : project.path
}

function formatEngineMode(project: ResolvedTypecheckProject): string {
  return project.mode === 'build' ? `${project.engine} -b` : project.engine
}

function formatDuration(durationMs: number): string {
  if (durationMs < 1000) {
    return `${Math.round(durationMs)}ms`
  }
  return `${(durationMs / 1000).toFixed(2)}s`
}

async function runBufferedCommand(
  command: string,
  arguments_: readonly string[],
  cwd: string,
  environment: NodeJS.ProcessEnv,
): Promise<{
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
  readonly durationMs: number
}> {
  const startMs = performance.now()
  const invocation = createSafeSpawnInvocation(command, arguments_)

  return new Promise((resolve, reject) => {
    const child = spawn(invocation.file, invocation.args, {
      cwd,
      env: environment,
      shell: invocation.shell,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk))
    child.once('error', reject)
    child.once('close', (code, signal) => {
      resolve({
        exitCode: signal ? 1 : (code ?? 0),
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        durationMs: performance.now() - startMs,
      })
    })
  })
}

/**
 * Runs a typecheck binary with inherited terminal I/O for raw passthrough
 * invocations (`-p`, `-b`, `--version`, `--help`, `--showConfig`, `--init`).
 */
export async function runInheritedTypecheckCommand(
  command: string,
  arguments_: readonly string[],
  cwd: string,
  environment: NodeJS.ProcessEnv,
): Promise<number> {
  const invocation = createSafeSpawnInvocation(command, arguments_)
  return new Promise((resolve, reject) => {
    const child = spawn(invocation.file, invocation.args, {
      cwd,
      env: environment,
      shell: invocation.shell,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      stdio: 'inherit',
    })

    child.once('error', reject)
    child.once('close', (code, signal) => {
      if (signal) {
        resolve(1)
        return
      }
      resolve(code ?? 0)
    })
  })
}
