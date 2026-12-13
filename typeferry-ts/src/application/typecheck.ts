import { existsSync } from 'node:fs'
import path from 'node:path'

import type { ResolvedApplicationConfig, TypecheckEngine } from './config'
import { hasCliFlag } from './tool-process'
import {
  collectChangedFilesForTypecheck,
  filterProjectsByFiles,
  resolveTypecheckProjectSpecs,
} from './typecheck-projects'
import {
  buildTypecheckEnvironment,
  executeTypecheckProjects,
  resolveTypecheckBinary,
  runInheritedTypecheckCommand,
} from './typecheck-runner'

export { buildTypecheckEnvironment }

const TSC_EXPLICIT_PROJECT_FLAGS = [
  '-p',
  '--project',
  '-b',
  '--build',
  '-v',
  '--version',
  '-h',
  '--help',
  '--showConfig',
  '--init',
] as const

const TSC_SKIP_NO_EMIT_FLAGS = [
  '-b',
  '--build',
  '-v',
  '--version',
  '-h',
  '--help',
  '--showConfig',
  '--init',
] as const

export interface RunTypecheckOptions {
  readonly groups?: readonly string[] | undefined
  readonly files?: readonly string[] | undefined
  readonly changed?: boolean | undefined
  readonly staged?: boolean | undefined
  readonly failFast?: boolean | undefined
  readonly base?: string | undefined
  readonly concurrency?: number | undefined
  readonly engine?: TypecheckEngine | undefined
  readonly cache?: boolean | undefined
  readonly cwd?: string | undefined
  readonly stdout?: NodeJS.WritableStream | undefined
  readonly stderr?: NodeJS.WritableStream | undefined
  readonly tscArguments: readonly string[]
}

/**
 * Resolves the ordered list of TypeScript project config files checked by
 * `typeferry typecheck`.
 */
export function resolveTypecheckProjects(
  config: ResolvedApplicationConfig,
): string[] {
  const projects: string[] = []
  const seen = new Set<string>()

  const addIfMissing = (relativeProject: string): void => {
    if (seen.has(relativeProject)) return
    seen.add(relativeProject)
    projects.push(relativeProject)
  }

  for (const defaultProject of ['tsconfig.json', 'tsconfig.develop.json']) {
    if (existsSync(path.join(config.root, defaultProject))) {
      addIfMissing(defaultProject)
    }
  }

  for (const configuredProject of config.typecheck.projects) {
    const relativeProject =
      typeof configuredProject === 'string'
        ? configuredProject
        : configuredProject.path
    addIfMissing(relativeProject)
  }

  return projects
}

/**
 * Builds the ordered argument lists passed to `tsc` for a typecheck run.
 */
export function buildTypecheckInvocations(
  projects: readonly string[],
  tscArguments: readonly string[],
): string[][] {
  if (hasCliFlag(tscArguments, TSC_EXPLICIT_PROJECT_FLAGS)) {
    const needsNoEmit =
      !hasCliFlag(tscArguments, ['--noEmit']) &&
      !hasCliFlag(tscArguments, TSC_SKIP_NO_EMIT_FLAGS)

    return [needsNoEmit ? ['--noEmit', ...tscArguments] : [...tscArguments]]
  }

  if (projects.length === 0) {
    return [
      hasCliFlag(tscArguments, ['--noEmit'])
        ? [...tscArguments]
        : ['--noEmit', ...tscArguments],
    ]
  }

  const hasExplicitNoEmit = hasCliFlag(tscArguments, ['--noEmit'])
  return projects.map(project =>
    hasExplicitNoEmit
      ? ['-p', project, ...tscArguments]
      : ['--noEmit', '-p', project, ...tscArguments],
  )
}

/**
 * Executes strict TypeScript verification across discovered and configured
 * `tsconfig` projects with group selection, file ownership routing, managed
 * incremental caching, `tsc -b`, optional `tsgo`, and timing summaries.
 */
export async function runTypecheck(
  config: ResolvedApplicationConfig,
  options: RunTypecheckOptions,
): Promise<number> {
  const stdout = options.stdout ?? process.stdout
  const stderr = options.stderr ?? process.stderr

  if (hasCliFlag(options.tscArguments, TSC_EXPLICIT_PROJECT_FLAGS)) {
    if (
      (options.groups?.length ?? 0) > 0 ||
      (options.files?.length ?? 0) > 0 ||
      options.changed ||
      options.staged
    ) {
      throw new Error(
        'Cannot combine --group, --files, --changed, or --staged with explicit tsc project or info flags (-p, -b, --version, --help, --showConfig, --init).',
      )
    }

    const engine = options.engine ?? config.typecheck.engine
    const binary = resolveTypecheckBinary(config.root, engine)
    const environment =
      engine === 'tsgo'
        ? process.env
        : buildTypecheckEnvironment(process.env, config.typecheck.maxOldSpaceSizeMb)
    const [invocation] = buildTypecheckInvocations([], options.tscArguments)

    return runInheritedTypecheckCommand(
      binary.command,
      [...binary.prefixArguments, ...(invocation ?? options.tscArguments)],
      config.root,
      environment,
    )
  }

  const candidateProjects = resolveTypecheckProjectSpecs(config, {
    groups: options.groups,
    engine: options.engine,
    cache: options.cache,
  })

  const hasFileScope =
    Boolean(options.changed) ||
    Boolean(options.staged) ||
    (options.files?.length ?? 0) > 0

  let selectedProjects = candidateProjects

  if (hasFileScope) {
    const targetFiles = await collectTargetFilesForTypecheck(config, options)
    if (targetFiles.length === 0) {
      stdout.write('Typecheck: no changed files matched (skipped)\n')
      return 0
    }

    selectedProjects = filterProjectsByFiles(
      config.root,
      candidateProjects,
      targetFiles,
    )

    if (selectedProjects.length === 0) {
      stdout.write(
        `Typecheck: 0 matching projects for ${targetFiles.length} file(s) (skipped)\n`,
      )
      return 0
    }
  } else if (selectedProjects.length === 0) {
    const engine = options.engine ?? config.typecheck.engine
    const binary = resolveTypecheckBinary(config.root, engine)
    const environment =
      engine === 'tsgo'
        ? process.env
        : buildTypecheckEnvironment(process.env, config.typecheck.maxOldSpaceSizeMb)
    const [invocation] = buildTypecheckInvocations([], options.tscArguments)

    return runInheritedTypecheckCommand(
      binary.command,
      [...binary.prefixArguments, ...(invocation ?? ['--noEmit'])],
      config.root,
      environment,
    )
  }

  return executeTypecheckProjects(config, selectedProjects, {
    tscArguments: options.tscArguments,
    concurrency: options.concurrency,
    failFast: options.failFast,
    explicitNoCache: options.cache === false,
    stdout,
    stderr,
  })
}

async function collectTargetFilesForTypecheck(
  config: ResolvedApplicationConfig,
  options: RunTypecheckOptions,
): Promise<string[]> {
  const files: string[] = []
  const fileBaseDir = options.cwd ?? config.root

  if (options.changed || options.staged) {
    const changedFiles = await collectChangedFilesForTypecheck(config.root, {
      staged: Boolean(options.staged),
      base: options.base,
    })
    files.push(...changedFiles)
  }

  for (const rawFile of options.files ?? []) {
    files.push(path.resolve(fileBaseDir, rawFile))
  }

  return files
}
