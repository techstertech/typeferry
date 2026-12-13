import { existsSync } from 'node:fs'
import path from 'node:path'

import type { ResolvedApplicationConfig, TypecheckEngine } from './config'
import {
  hasCliFlag,
  resolvePackageBinaryFromRoot,
  runNodeScript,
} from './tool-process'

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
  readonly tscArguments: readonly string[]
}

/**
 * Executes strict non-emitting TypeScript verification across application,
 * config, and configured extra `tsconfig` projects.
 */
export async function runTypecheck(
  config: ResolvedApplicationConfig,
  options: RunTypecheckOptions,
): Promise<number> {
  const tscBinary = resolvePackageBinaryFromRoot(
    config.root,
    'typescript',
    'bin/tsc',
  )
  const projects = resolveTypecheckProjects(config)
  const invocations = buildTypecheckInvocations(projects, options.tscArguments)
  const environment = buildTypecheckEnvironment(
    process.env,
    config.typecheck.maxOldSpaceSizeMb,
  )

  for (const arguments_ of invocations) {
    const exitCode = await runNodeScript(
      tscBinary,
      arguments_,
      config.root,
      environment,
    )
    if (exitCode !== 0) return exitCode
  }

  return 0
}
