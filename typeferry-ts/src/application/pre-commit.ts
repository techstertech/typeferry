import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import type {
  HookCommand,
  ResolvedApplicationConfig,
  ResolvedPreCommitTypecheckConfig,
  ResolvedPreCommitTypecheckSetting,
} from './config'
import { runFormat } from './format'
import { runLint } from './lint'
import { createSafeSpawnInvocation } from './tool-process'
import { runTypecheck } from './typecheck'

/**
 * Default file extensions formatted during `typeferry pre-commit`.
 */
export const DEFAULT_PRE_COMMIT_FORMAT_EXTENSIONS: readonly string[] = [
  '.js',
  '.jsx',
  '.ts',
  '.tsx',
  '.mjs',
  '.cjs',
  '.mts',
  '.cts',
  '.scss',
  '.css',
  '.html',
  '.json',
  '.md',
]

/**
 * Default file extensions linted during `typeferry pre-commit`.
 */
export const DEFAULT_PRE_COMMIT_LINT_EXTENSIONS: readonly string[] = [
  '.js',
  '.jsx',
  '.ts',
  '.tsx',
  '.mjs',
  '.cjs',
  '.mts',
  '.cts',
]

const GIT_ARGUMENT_BATCH_SIZE = 100
const PARTIAL_STAGE_BACKUP_PREFIX = 'typeferry-pre-commit-'

interface StagedFileTarget {
  readonly gitRelativePath: string
  readonly appRelativePath: string
  readonly extension: string
}

interface PartiallyStagedEntry {
  readonly gitRelativePath: string
  readonly backupPath: string
  readonly existed: boolean
  readonly indexMode: string
  readonly indexBlob: string
}

interface PartiallyStagedBackup {
  readonly directory: string
  readonly entries: readonly PartiallyStagedEntry[]
  readonly patchPath: string
  readonly hasPatch: boolean
}

interface SpawnCaptureResult {
  readonly exitCode: number
  readonly stdout: Buffer
  readonly stderr: string
}

export interface RunPreCommitOptions {
  readonly format?: boolean | undefined
  readonly lint?: boolean | undefined
  readonly typecheck?: boolean | undefined
  readonly hookArguments?: readonly string[] | undefined
}

/**
 * Executes a shell command string or argument tuple in `cwd`, forwarding any
 * hook arguments without enabling an extra shell for tuple invocations.
 */
export async function runHookCommand(
  command: HookCommand,
  cwd: string,
  hookArguments: readonly string[],
): Promise<number> {
  const [executable, args] =
    typeof command === 'string'
      ? ['/bin/sh', ['-c', command, 'typeferry-hook', ...hookArguments]]
      : [command[0] ?? '', [...command.slice(1), ...hookArguments]]

  if (!executable) {
    process.stderr.write('TypeFerry hook error: hook command is empty.\n')
    return 1
  }

  return spawnInherited(executable, args, cwd)
}

/**
 * Runs staged Prettier formatting, staged ESLint fixes, typechecking, and any
 * configured custom pre-commit commands while preserving unstaged hunks.
 */
export async function runPreCommit(
  config: ResolvedApplicationConfig,
  options: RunPreCommitOptions = {},
): Promise<number> {
  if (!config.hooks.preCommit.enabled) {
    return 0
  }

  const effectiveFormat =
    config.hooks.preCommit.format && (options.format ?? true)
  const effectiveLint = config.hooks.preCommit.lint && (options.lint ?? true)
  const effectiveTypecheck =
    options.typecheck === false ? false : config.hooks.preCommit.typecheck
  const hookArguments = options.hookArguments ?? []

  const gitTopLevel = await resolveGitTopLevel(config.root)
  if (gitTopLevel === undefined) {
    process.stderr.write(
      `TypeFerry pre-commit error: ${config.root} is not inside a Git work tree.\n`,
    )
    return 1
  }

  const appRootReal = await realpath(config.root)
  if (
    appRootReal !== gitTopLevel &&
    !(await hasAnyStagedChangeInsideApp(gitTopLevel, appRootReal))
  ) {
    return 0
  }

  const stagedTargets = await collectStagedTargets(gitTopLevel, appRootReal)

  const formatExtensions = effectiveFormat
    ? new Set([
        ...DEFAULT_PRE_COMMIT_FORMAT_EXTENSIONS,
        ...config.hooks.preCommit.formatExtensions,
      ])
    : undefined
  const lintExtensions = effectiveLint
    ? new Set([
        ...DEFAULT_PRE_COMMIT_LINT_EXTENSIONS,
        ...config.hooks.preCommit.lintExtensions,
      ])
    : undefined

  const formatFiles = stagedTargets
    .filter(target => formatExtensions?.has(target.extension))
    .map(target => target.appRelativePath)
  const lintFiles = stagedTargets
    .filter(target => lintExtensions?.has(target.extension))
    .map(target => target.appRelativePath)
  const processedTargets = stagedTargets.filter(
    target =>
      formatExtensions?.has(target.extension) ||
      lintExtensions?.has(target.extension),
  )

  if (processedTargets.length > 0) {
    const fileStepExit = await processStagedFiles(
      config,
      gitTopLevel,
      formatFiles,
      lintFiles,
      processedTargets,
    )
    if (fileStepExit !== 0) {
      return fileStepExit
    }
  }

  if (effectiveTypecheck !== false) {
    const typecheckExit = await runPreCommitTypecheck(
      config,
      gitTopLevel,
      effectiveTypecheck,
    )
    if (typecheckExit !== 0) {
      return typecheckExit
    }
  }

  for (const command of config.hooks.preCommit.commands) {
    const commandExit = await runHookCommand(command, config.root, hookArguments)
    if (commandExit !== 0) {
      return commandExit
    }
  }

  return 0
}

async function processStagedFiles(
  config: ResolvedApplicationConfig,
  gitTopLevel: string,
  formatFiles: readonly string[],
  lintFiles: readonly string[],
  processedTargets: readonly StagedFileTarget[],
): Promise<number> {
  const processedGitPaths = processedTargets.map(
    target => target.gitRelativePath,
  )
  const partiallyStagedPaths = await findPartiallyStagedPaths(
    gitTopLevel,
    processedGitPaths,
  )
  const backup =
    partiallyStagedPaths.length > 0
      ? await preparePartiallyStagedBackup(gitTopLevel, partiallyStagedPaths)
      : undefined

  let stagedSuccessfully = false
  let restoreFailed = false

  try {
    if (formatFiles.length > 0) {
      const formatExit = await runFormatBatches(config, formatFiles)
      if (formatExit !== 0) {
        return formatExit
      }
    }

    if (lintFiles.length > 0) {
      const lintExit = await runLintBatches(config, lintFiles)
      if (lintExit !== 0) {
        return lintExit
      }
    }

    const stageExit = await stageGitPaths(gitTopLevel, processedGitPaths)
    if (stageExit !== 0) {
      return stageExit
    }

    stagedSuccessfully = true
  } finally {
    if (backup !== undefined) {
      if (!stagedSuccessfully) {
        await restoreWorkingTreeCopies(gitTopLevel, backup.entries)
      } else {
        const applied = await restoreUnstagedPatch(gitTopLevel, backup)
        if (!applied) {
          restoreFailed = true
        }
      }
      await rm(backup.directory, { force: true, recursive: true })
    }
  }

  return restoreFailed ? 1 : 0
}

async function runFormatBatches(
  config: ResolvedApplicationConfig,
  files: readonly string[],
): Promise<number> {
  for (const batch of chunkArray(files, GIT_ARGUMENT_BATCH_SIZE)) {
    const exitCode = await runFormat(config, {
      check: false,
      prettierArguments: ['--no-error-on-unmatched-pattern', '--', ...batch],
    })
    if (exitCode !== 0) {
      return exitCode
    }
  }
  return 0
}

async function runLintBatches(
  config: ResolvedApplicationConfig,
  files: readonly string[],
): Promise<number> {
  for (const batch of chunkArray(files, GIT_ARGUMENT_BATCH_SIZE)) {
    const exitCode = await runLint(config, {
      fix: true,
      cache: true,
      eslintArguments: ['--no-warn-ignored', '--', ...batch],
    })
    if (exitCode !== 0) {
      return exitCode
    }
  }
  return 0
}

async function resolveGitTopLevel(cwd: string): Promise<string | undefined> {
  const result = await captureGit(['rev-parse', '--show-toplevel'], cwd)
  if (result.exitCode !== 0) {
    return undefined
  }
  const topLevel = result.stdout.toString('utf8').trim()
  return topLevel ? realpath(topLevel) : undefined
}

async function hasAnyStagedChangeInsideApp(
  gitTopLevel: string,
  appRootReal: string,
): Promise<boolean> {
  const result = await captureGit(['diff', '--cached', '--name-only', '-z'], gitTopLevel)
  if (result.exitCode !== 0) {
    throw new Error(`Failed to list staged changes: ${result.stderr}`.trim())
  }

  for (const gitRelativePath of splitNullSeparated(result.stdout)) {
    if (isInsideAppRoot(gitTopLevel, appRootReal, gitRelativePath)) {
      return true
    }
  }
  return false
}

function isInsideAppRoot(
  gitTopLevel: string,
  appRootReal: string,
  gitRelativePath: string,
): string | undefined {
  const absolutePath = path.resolve(gitTopLevel, gitRelativePath)
  const relativeToApp = path.relative(appRootReal, absolutePath)
  if (
    relativeToApp === '' ||
    relativeToApp.startsWith('..') ||
    path.isAbsolute(relativeToApp)
  ) {
    return undefined
  }
  return relativeToApp
}

async function collectStagedTargets(
  gitTopLevel: string,
  appRootReal: string,
): Promise<StagedFileTarget[]> {
  const result = await captureGit(
    ['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z'],
    gitTopLevel,
  )
  if (result.exitCode !== 0) {
    throw new Error(`Failed to list staged files: ${result.stderr}`.trim())
  }

  const targets: StagedFileTarget[] = []
  for (const gitRelativePath of splitNullSeparated(result.stdout)) {
    const relativeToApp = isInsideAppRoot(
      gitTopLevel,
      appRootReal,
      gitRelativePath,
    )
    if (relativeToApp === undefined) {
      continue
    }

    const appRelativePath = relativeToApp.split(path.sep).join('/')
    targets.push({
      gitRelativePath,
      appRelativePath,
      extension: path.extname(appRelativePath).toLowerCase(),
    })
  }

  return targets
}

async function findPartiallyStagedPaths(
  gitTopLevel: string,
  gitRelativePaths: readonly string[],
): Promise<string[]> {
  const partiallyStaged: string[] = []
  for (const batch of chunkArray(gitRelativePaths, GIT_ARGUMENT_BATCH_SIZE)) {
    const result = await captureGit(
      ['diff', '--name-only', '-z', '--', ...batch],
      gitTopLevel,
    )
    if (result.exitCode !== 0) {
      throw new Error(
        `Failed to inspect unstaged diffs: ${result.stderr}`.trim(),
      )
    }
    partiallyStaged.push(...splitNullSeparated(result.stdout))
  }
  return partiallyStaged
}

async function preparePartiallyStagedBackup(
  gitTopLevel: string,
  partiallyStagedPaths: readonly string[],
): Promise<PartiallyStagedBackup> {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), PARTIAL_STAGE_BACKUP_PREFIX),
  )
  const filesDirectory = path.join(directory, 'files')
  await mkdir(filesDirectory, { recursive: true })

  try {
    const entries: PartiallyStagedEntry[] = []
    const existingPartiallyStagedPaths: string[] = []
    for (const [index, gitRelativePath] of partiallyStagedPaths.entries()) {
      const workingTreePath = path.join(gitTopLevel, gitRelativePath)
      const backupPath = path.join(filesDirectory, String(index))
      const existed = existsSync(workingTreePath)
      if (existed) {
        const workingTreeBytes = await readFile(workingTreePath)
        await writeFile(backupPath, workingTreeBytes)
        existingPartiallyStagedPaths.push(gitRelativePath)
      }

      const { mode, blob } = await readStagedIndexEntry(
        gitTopLevel,
        gitRelativePath,
      )
      entries.push({
        gitRelativePath,
        backupPath,
        existed,
        indexMode: mode,
        indexBlob: blob,
      })
    }

    const patchChunks: Buffer[] = []
    for (const batch of chunkArray(
      existingPartiallyStagedPaths,
      GIT_ARGUMENT_BATCH_SIZE,
    )) {
      const diffResult = await captureGit(
        ['diff', '--binary', '--', ...batch],
        gitTopLevel,
      )
      if (diffResult.exitCode !== 0) {
        throw new Error(
          `Failed to capture unstaged diff: ${diffResult.stderr}`.trim(),
        )
      }
      if (diffResult.stdout.length > 0) {
        patchChunks.push(diffResult.stdout)
      }
    }

    const patchBuffer = Buffer.concat(patchChunks)
    const patchPath = path.join(directory, 'unstaged.patch')
    if (patchBuffer.length > 0) {
      await writeFile(patchPath, patchBuffer)
    }

    for (const batch of chunkArray(
      partiallyStagedPaths,
      GIT_ARGUMENT_BATCH_SIZE,
    )) {
      const checkoutResult = await captureGit(
        ['checkout', '--', ...batch],
        gitTopLevel,
      )
      if (checkoutResult.exitCode !== 0) {
        throw new Error(
          `Failed to check out staged contents: ${checkoutResult.stderr}`.trim(),
        )
      }
    }

    return {
      directory,
      entries,
      patchPath,
      hasPatch: patchBuffer.length > 0,
    }
  } catch (error) {
    await rm(directory, { force: true, recursive: true })
    throw error
  }
}

async function readStagedIndexEntry(
  gitTopLevel: string,
  gitRelativePath: string,
): Promise<{ readonly mode: string; readonly blob: string }> {
  const result = await captureGit(
    ['ls-files', '-s', '-z', '--', gitRelativePath],
    gitTopLevel,
  )
  if (result.exitCode !== 0) {
    throw new Error(`Failed to read index entry: ${result.stderr}`.trim())
  }

  const record = splitNullSeparated(result.stdout)[0]
  const tabIndex = record?.indexOf('\t') ?? -1
  if (!record || tabIndex === -1) {
    throw new Error(`Missing staged index entry for ${gitRelativePath}`)
  }

  const [mode, blob] = record.slice(0, tabIndex).trim().split(/\s+/u)
  if (!mode || !blob) {
    throw new Error(`Malformed index entry for ${gitRelativePath}`)
  }

  return { mode, blob }
}

async function stageGitPaths(
  gitTopLevel: string,
  gitRelativePaths: readonly string[],
): Promise<number> {
  for (const batch of chunkArray(gitRelativePaths, GIT_ARGUMENT_BATCH_SIZE)) {
    const result = await captureGit(['add', '-u', '--', ...batch], gitTopLevel)
    if (result.exitCode !== 0) {
      process.stderr.write(
        result.stderr || `TypeFerry pre-commit error: git add failed.\n`,
      )
      return result.exitCode
    }
  }
  return 0
}

async function restoreWorkingTreeCopies(
  gitTopLevel: string,
  entries: readonly PartiallyStagedEntry[],
): Promise<void> {
  for (const entry of entries) {
    const workingTreePath = path.join(gitTopLevel, entry.gitRelativePath)
    if (!entry.existed) {
      await rm(workingTreePath, { force: true })
      continue
    }
    const bytes = await readFile(entry.backupPath)
    await writeFile(workingTreePath, bytes)
  }
}

async function restoreUnstagedPatch(
  gitTopLevel: string,
  backup: PartiallyStagedBackup,
): Promise<boolean> {
  if (backup.hasPatch) {
    const directApply = await captureGit(
      ['apply', '--whitespace=nowarn', '--', backup.patchPath],
      gitTopLevel,
    )
    if (directApply.exitCode !== 0) {
      const threeWayApply = await captureGit(
        ['apply', '--3way', '--whitespace=nowarn', '--', backup.patchPath],
        gitTopLevel,
      )
      if (threeWayApply.exitCode !== 0) {
        await rollbackPartiallyStagedEntries(gitTopLevel, backup.entries)
        process.stderr.write(
          [
            'TypeFerry pre-commit error: could not reapply unstaged changes after formatting/linting staged hunks.',
            'Rolled back index and working-tree changes for partially staged files so no unstaged edits were lost.',
            threeWayApply.stderr.trim(),
          ]
            .filter(Boolean)
            .join('\n') + '\n',
        )
        return false
      }
    }
  }

  for (const entry of backup.entries) {
    if (!entry.existed) {
      await rm(path.join(gitTopLevel, entry.gitRelativePath), { force: true })
    }
  }
  return true
}

async function rollbackPartiallyStagedEntries(
  gitTopLevel: string,
  entries: readonly PartiallyStagedEntry[],
): Promise<void> {
  for (const entry of entries) {
    await captureGit(
      ['update-index', '--force-remove', '--', entry.gitRelativePath],
      gitTopLevel,
    )
    await captureGit(
      [
        'update-index',
        '--add',
        '--cacheinfo',
        `${entry.indexMode},${entry.indexBlob},${entry.gitRelativePath}`,
      ],
      gitTopLevel,
    )
  }
  await restoreWorkingTreeCopies(gitTopLevel, entries)
}

async function runPreCommitTypecheck(
  config: ResolvedApplicationConfig,
  gitTopLevel: string,
  typecheckConfig: Exclude<ResolvedPreCommitTypecheckSetting, false>,
): Promise<number> {
  if (typeof typecheckConfig === 'string' || Array.isArray(typecheckConfig)) {
    return runHookCommand(typecheckConfig, config.root, [])
  }

  if (typecheckConfig !== true) {
    const typecheckOptions = typecheckConfig as ResolvedPreCommitTypecheckConfig
    return runTypecheck(config, {
      staged: typecheckOptions.mode === 'staged',
      ...(typecheckOptions.group !== undefined
        ? { groups: [typecheckOptions.group] }
        : {}),
      tscArguments: [],
    })
  }

  const manifestPath = path.join(config.root, 'package.json')
  if (existsSync(manifestPath)) {
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
      readonly scripts?: Readonly<Record<string, unknown>>
    }
    const typecheckScript = manifest.scripts?.['typecheck']
    if (typeof typecheckScript === 'string' && typecheckScript.trim() !== '') {
      const npmCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm'
      return spawnInherited(npmCommand, ['run', 'typecheck'], config.root)
    }
  }

  if (!existsSync(path.join(config.root, 'tsconfig.json'))) {
    return 0
  }

  const tscBinary = findTscBinary(config.root, gitTopLevel)
  if (tscBinary === undefined) {
    process.stderr.write(
      'TypeFerry pre-commit error: found tsconfig.json, but could not locate TypeScript compiler (tsc).\n',
    )
    return 1
  }

  return spawnInherited(tscBinary, ['--noEmit'], config.root)
}

function findTscBinary(startDir: string, stopDir: string): string | undefined {
  const binaryName = process.platform === 'win32' ? 'tsc.cmd' : 'tsc'
  let current = path.resolve(startDir)
  const resolvedStop = path.resolve(stopDir)

  while (true) {
    const candidate = path.join(current, 'node_modules', '.bin', binaryName)
    if (existsSync(candidate)) {
      return candidate
    }
    if (current === resolvedStop) {
      break
    }
    const parent = path.dirname(current)
    if (parent === current) {
      break
    }
    current = parent
  }

  return undefined
}

function splitNullSeparated(buffer: Buffer): string[] {
  const entries = buffer.toString('utf8').split('\0')
  if (entries[entries.length - 1] === '') {
    entries.pop()
  }
  return entries.filter(entry => entry.length > 0)
}

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = []
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size))
  }
  return chunks
}

async function captureGit(
  arguments_: readonly string[],
  cwd: string,
): Promise<SpawnCaptureResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', arguments_, {
      cwd,
      env: process.env,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk))
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      resolve({
        exitCode: signal ? 1 : (code ?? 0),
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      })
    })
  })
}

async function spawnInherited(
  executable: string,
  arguments_: readonly string[],
  cwd: string,
): Promise<number> {
  const invocation = createSafeSpawnInvocation(executable, arguments_)
  return new Promise(resolve => {
    const child = spawn(invocation.file, invocation.args, {
      cwd,
      env: process.env,
      shell: invocation.shell,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      stdio: 'inherit',
    })

    child.once('error', error => {
      process.stderr.write(
        `TypeFerry hook error: failed to launch ${executable}: ${error.message}\n`,
      )
      resolve(1)
    })
    child.once('exit', (code, signal) => {
      if (signal) {
        resolve(1)
        return
      }
      resolve(code ?? 0)
    })
  })
}
