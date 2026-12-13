import { spawn } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

import type ts from 'typescript'

import type {
  ResolvedApplicationConfig,
  TypecheckEngine,
  TypecheckProjectConfig,
  TypecheckProjectMode,
} from './config'

const DEFAULT_PROJECT_FILES = ['tsconfig.json', 'tsconfig.develop.json'] as const
const CODE_FILE_EXTENSION_PATTERN = /\.(?:[cm]?[jt]sx?)$/iu

export interface ResolvedTypecheckProject {
  readonly path: string
  readonly name: string
  readonly groups: readonly string[]
  readonly mode: TypecheckProjectMode
  readonly engine: TypecheckEngine
  readonly incremental: boolean
  readonly maxOldSpaceSizeMb?: number
}

export interface ResolveTypecheckProjectsOverrides {
  readonly groups?: readonly string[] | undefined
  readonly engine?: TypecheckEngine | undefined
  readonly cache?: boolean | undefined
}

interface InspectedTsconfigProject {
  readonly projectPath: string
  readonly canonicalConfigPath: string
  readonly configFiles: ReadonlySet<string>
  readonly ownedFiles: ReadonlySet<string>
  readonly referencedConfigPaths: ReadonlySet<string>
  readonly parseFailed: boolean
}

/**
 * Normalizes a relative `tsconfig` path to POSIX form without leading `./`.
 */
export function normalizeRelativeTsconfigPath(rawPath: string): string {
  const posixPath = rawPath.trim().replaceAll('\\', '/')
  return path.posix.normalize(posixPath).replace(/^\.\//u, '')
}

/**
 * Resolves candidate `tsconfig` projects with per-project metadata, applies
 * CLI/default group selection, and preserves deterministic project order.
 */
export function resolveTypecheckProjectSpecs(
  config: ResolvedApplicationConfig,
  overrides: ResolveTypecheckProjectsOverrides = {},
): ResolvedTypecheckProject[] {
  const configuredByPath = new Map<string, TypecheckProjectConfig>()
  for (const entry of config.typecheck.projects) {
    const normalizedEntry: TypecheckProjectConfig =
      typeof entry === 'string'
        ? { path: normalizeRelativeTsconfigPath(entry) }
        : { ...entry, path: normalizeRelativeTsconfigPath(entry.path) }
    configuredByPath.set(normalizedEntry.path, normalizedEntry)
  }

  const allProjects: ResolvedTypecheckProject[] = []
  const byPath = new Map<string, ResolvedTypecheckProject>()
  const byName = new Map<string, ResolvedTypecheckProject>()

  const registerProject = (entry: TypecheckProjectConfig): ResolvedTypecheckProject => {
    const existing = byPath.get(entry.path)
    if (existing !== undefined) {
      return existing
    }

    const effectiveHeap =
      entry.maxOldSpaceSizeMb ?? config.typecheck.maxOldSpaceSizeMb
    const resolved: ResolvedTypecheckProject = {
      path: entry.path,
      name: entry.name ?? entry.path,
      groups: entry.groups ?? [],
      mode: entry.mode ?? 'noEmit',
      engine: overrides.engine ?? entry.engine ?? config.typecheck.engine,
      incremental:
        overrides.cache ?? entry.incremental ?? config.typecheck.incremental,
      ...(effectiveHeap !== undefined ? { maxOldSpaceSizeMb: effectiveHeap } : {}),
    }

    allProjects.push(resolved)
    byPath.set(resolved.path, resolved)
    if (entry.name !== undefined) {
      byName.set(entry.name, resolved)
    }
    return resolved
  }

  for (const defaultProject of DEFAULT_PROJECT_FILES) {
    if (!existsSync(path.join(config.root, defaultProject))) continue
    registerProject(
      configuredByPath.get(defaultProject) ?? { path: defaultProject },
    )
  }

  for (const entry of configuredByPath.values()) {
    registerProject(entry)
  }

  const groupsMap = buildGroupMembershipMap(
    config.typecheck.groups,
    allProjects,
    byPath,
    byName,
    registerProject,
  )

  const activeGroups =
    overrides.groups && overrides.groups.length > 0
      ? overrides.groups
      : config.typecheck.defaultGroup !== undefined
        ? [config.typecheck.defaultGroup]
        : []

  if (activeGroups.length === 0) {
    return allProjects
  }

  const selectedPaths = new Set<string>()
  const availableGroups = [...groupsMap.keys()].sort().join(', ') || '(none)'

  for (const group of activeGroups) {
    const members = groupsMap.get(group)
    if (members === undefined) {
      throw new Error(
        `Unknown typecheck group "${group}". Available groups: ${availableGroups}.`,
      )
    }
    for (const memberPath of members) {
      selectedPaths.add(memberPath)
    }
  }

  return allProjects.filter(project => selectedPaths.has(project.path))
}

function buildGroupMembershipMap(
  configuredGroups: Readonly<Record<string, readonly string[]>>,
  allProjects: readonly ResolvedTypecheckProject[],
  byPath: ReadonlyMap<string, ResolvedTypecheckProject>,
  byName: ReadonlyMap<string, ResolvedTypecheckProject>,
  registerProject: (entry: TypecheckProjectConfig) => ResolvedTypecheckProject,
): Map<string, Set<string>> {
  const groupsMap = new Map<string, Set<string>>()

  const addMember = (groupName: string, projectPath: string): void => {
    let members = groupsMap.get(groupName)
    if (members === undefined) {
      members = new Set<string>()
      groupsMap.set(groupName, members)
    }
    members.add(projectPath)
  }

  for (const project of allProjects) {
    for (const groupName of project.groups) {
      addMember(groupName, project.path)
    }
  }

  for (const [groupName, memberIdentifiers] of Object.entries(configuredGroups)) {
    if (!groupsMap.has(groupName)) {
      groupsMap.set(groupName, new Set<string>())
    }
    for (const identifier of memberIdentifiers) {
      const normalized = normalizeRelativeTsconfigPath(identifier)
      const matched = byName.get(identifier) ?? byPath.get(normalized)
      if (matched !== undefined) {
        addMember(groupName, matched.path)
        continue
      }

      if (normalized.endsWith('.json')) {
        const standalone = registerProject({ path: normalized })
        addMember(groupName, standalone.path)
        continue
      }

      throw new Error(
        `Typecheck group "${groupName}" references unknown project "${identifier}".`,
      )
    }
  }

  return groupsMap
}

/**
 * Loads the TypeScript compiler API dynamically from the application root first
 * and falls back to TypeFerry's resolution context so `typescript` stays
 * outside runtime exports.
 */
export function loadTypeScriptModule(root: string): typeof ts {
  try {
    const appRequire = createRequire(path.join(root, 'package.json'))
    return appRequire('typescript') as typeof ts
  } catch {
    const localRequire = createRequire(import.meta.url)
    return localRequire('typescript') as typeof ts
  }
}

/**
 * Filters candidate `tsconfig` projects down to those owning `targetFilePaths`,
 * including `extends` config chains and downstream project-reference
 * dependents.
 */
export function filterProjectsByFiles(
  configRoot: string,
  projects: readonly ResolvedTypecheckProject[],
  targetFilePaths: readonly string[],
): ResolvedTypecheckProject[] {
  if (projects.length === 0 || targetFilePaths.length === 0) {
    return []
  }

  const canonicalRoot = canonicalizePath(configRoot)
  const packageManifestPath = path.join(canonicalRoot, 'package.json')
  const canonicalTargets: string[] = []

  for (const rawTarget of targetFilePaths) {
    const resolvedTarget = path.isAbsolute(rawTarget)
      ? rawTarget
      : path.resolve(configRoot, rawTarget)
    const canonicalTarget = canonicalizePath(resolvedTarget)

    if (
      canonicalTarget === packageManifestPath ||
      (!existsSync(canonicalTarget) &&
        CODE_FILE_EXTENSION_PATTERN.test(canonicalTarget))
    ) {
      return [...projects]
    }

    canonicalTargets.push(canonicalTarget)
  }

  const typescript = loadTypeScriptModule(configRoot)
  const inspected = projects.map(project =>
    inspectTsconfigProject(typescript, configRoot, project.path),
  )

  const directMatchConfigPaths = new Set<string>()
  for (const entry of inspected) {
    if (entry.parseFailed) {
      directMatchConfigPaths.add(entry.canonicalConfigPath)
      continue
    }

    const matched = canonicalTargets.some(
      target =>
        entry.configFiles.has(target) || entry.ownedFiles.has(target),
    )
    if (matched) {
      directMatchConfigPaths.add(entry.canonicalConfigPath)
    }
  }

  const allMatchedConfigPaths = expandDependentProjects(
    inspected,
    directMatchConfigPaths,
  )

  const matchedProjectPaths = new Set<string>()
  for (const entry of inspected) {
    if (allMatchedConfigPaths.has(entry.canonicalConfigPath)) {
      matchedProjectPaths.add(entry.projectPath)
    }
  }

  return projects.filter(project => matchedProjectPaths.has(project.path))
}

function inspectTsconfigProject(
  typescript: typeof ts,
  configRoot: string,
  projectPath: string,
): InspectedTsconfigProject {
  const absoluteConfigPath = path.resolve(configRoot, projectPath)
  const canonicalConfigPath = canonicalizePath(absoluteConfigPath)
  const configFiles = new Set<string>([canonicalConfigPath])
  const ownedFiles = new Set<string>()
  const referencedConfigPaths = new Set<string>()

  if (!existsSync(absoluteConfigPath)) {
    return {
      projectPath,
      canonicalConfigPath,
      configFiles,
      ownedFiles,
      referencedConfigPaths,
      parseFailed: true,
    }
  }

  const readConfigResult = typescript.readConfigFile(
    absoluteConfigPath,
    typescript.sys.readFile,
  )
  if (readConfigResult.error !== undefined) {
    return {
      projectPath,
      canonicalConfigPath,
      configFiles,
      ownedFiles,
      referencedConfigPaths,
      parseFailed: true,
    }
  }

  const parseHost: ts.ParseConfigHost = {
    useCaseSensitiveFileNames: typescript.sys.useCaseSensitiveFileNames,
    readDirectory: typescript.sys.readDirectory,
    fileExists: typescript.sys.fileExists,
    readFile: (fileName: string): string | undefined => {
      if (fileName.endsWith('.json')) {
        configFiles.add(canonicalizePath(fileName))
      }
      return typescript.sys.readFile(fileName)
    },
  }

  const parsed = typescript.parseJsonConfigFileContent(
    readConfigResult.config,
    parseHost,
    path.dirname(absoluteConfigPath),
    undefined,
    absoluteConfigPath,
  )

  for (const fileName of parsed.fileNames) {
    ownedFiles.add(canonicalizePath(fileName))
  }

  for (const reference of parsed.projectReferences ?? []) {
    const resolvedReference = typescript.resolveProjectReferencePath(reference)
    referencedConfigPaths.add(canonicalizePath(resolvedReference))
  }

  return {
    projectPath,
    canonicalConfigPath,
    configFiles,
    ownedFiles,
    referencedConfigPaths,
    parseFailed: false,
  }
}

function expandDependentProjects(
  inspected: readonly InspectedTsconfigProject[],
  initialMatched: ReadonlySet<string>,
): Set<string> {
  const matched = new Set<string>(initialMatched)
  let changed = true

  while (changed) {
    changed = false
    for (const entry of inspected) {
      if (matched.has(entry.canonicalConfigPath)) continue

      for (const referencedPath of entry.referencedConfigPaths) {
        if (matched.has(referencedPath)) {
          matched.add(entry.canonicalConfigPath)
          changed = true
          break
        }
      }
    }
  }

  return matched
}

/**
 * Collects changed or staged files belonging to `configRoot` from Git.
 */
export async function collectChangedFilesForTypecheck(
  configRoot: string,
  options: { readonly staged: boolean; readonly base?: string | undefined },
): Promise<string[]> {
  const gitTopLevel = await resolveGitTopLevel(configRoot)
  if (gitTopLevel === undefined) {
    throw new Error(
      `TypeFerry typecheck error: ${configRoot} is not inside a Git repository.`,
    )
  }

  const appRootReal = canonicalizePath(configRoot)
  const relativeGitPaths = new Set<string>()

  if (options.staged) {
    await collectNullSeparatedGitPaths(
      ['diff', '--cached', '--name-only', '-z'],
      gitTopLevel,
      relativeGitPaths,
    )
  } else {
    await collectWorkingTreeChangedPaths(
      gitTopLevel,
      options.base,
      relativeGitPaths,
    )
  }

  const resolvedPaths: string[] = []
  for (const gitRelativePath of relativeGitPaths) {
    const absolutePath = path.resolve(gitTopLevel, gitRelativePath)
    const relativeToApp = path.relative(appRootReal, absolutePath)
    if (
      relativeToApp === '' ||
      relativeToApp.startsWith('..') ||
      path.isAbsolute(relativeToApp)
    ) {
      continue
    }

    resolvedPaths.push(canonicalizePath(absolutePath))
  }

  return resolvedPaths
}

async function collectWorkingTreeChangedPaths(
  gitTopLevel: string,
  base: string | undefined,
  output: Set<string>,
): Promise<void> {
  const headCheck = await captureGit(
    ['rev-parse', '--verify', '--quiet', 'HEAD'],
    gitTopLevel,
  )
  const hasHead = headCheck.exitCode === 0

  if (base !== undefined) {
    if (!hasHead) {
      throw new Error(
        `TypeFerry typecheck error: --base "${base}" requires at least one commit on HEAD.`,
      )
    }

    const mergeBase = await captureGit(
      ['merge-base', base, 'HEAD'],
      gitTopLevel,
    )
    const comparisonTarget =
      mergeBase.exitCode === 0
        ? mergeBase.stdout.toString('utf8').trim()
        : base

    await collectNullSeparatedGitPaths(
      ['diff', '--name-only', '-z', comparisonTarget, 'HEAD'],
      gitTopLevel,
      output,
    )
  }

  if (hasHead) {
    await collectNullSeparatedGitPaths(
      ['diff', '--name-only', '-z', 'HEAD'],
      gitTopLevel,
      output,
    )
  } else {
    await collectNullSeparatedGitPaths(
      ['diff', '--cached', '--name-only', '-z'],
      gitTopLevel,
      output,
    )
    await collectNullSeparatedGitPaths(
      ['diff', '--name-only', '-z'],
      gitTopLevel,
      output,
    )
  }

  await collectNullSeparatedGitPaths(
    ['ls-files', '--others', '--exclude-standard', '-z'],
    gitTopLevel,
    output,
  )
}

async function resolveGitTopLevel(cwd: string): Promise<string | undefined> {
  const result = await captureGit(['rev-parse', '--show-toplevel'], cwd)
  if (result.exitCode !== 0) {
    return undefined
  }
  const topLevel = result.stdout.toString('utf8').trim()
  return topLevel ? canonicalizePath(topLevel) : undefined
}

async function collectNullSeparatedGitPaths(
  arguments_: readonly string[],
  cwd: string,
  output: Set<string>,
): Promise<void> {
  const result = await captureGit(arguments_, cwd)
  if (result.exitCode !== 0) {
    throw new Error(
      `Git command failed (git ${arguments_.join(' ')}): ${result.stderr}`.trim(),
    )
  }

  const entries = result.stdout.toString('utf8').split('\0')
  for (const entry of entries) {
    if (entry.length > 0) {
      output.add(entry)
    }
  }
}

function canonicalizePath(targetPath: string): string {
  const resolved = path.resolve(targetPath)
  try {
    return realpathSync(resolved)
  } catch {
    return resolved
  }
}

async function captureGit(
  arguments_: readonly string[],
  cwd: string,
): Promise<{
  readonly exitCode: number
  readonly stdout: Buffer
  readonly stderr: string
}> {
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
    child.once('close', (code, signal) => {
      resolve({
        exitCode: signal ? 1 : (code ?? 0),
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      })
    })
  })
}
