import type { ManagedHookName, TypecheckEngine } from './config'

export type TestProjectName = 'unit' | 'integration' | 'browser'

/**
 * Native actions carry only the options supported by their command.
 */
export type NativeCliArguments =
  | { readonly command: 'native'; readonly action: 'add' | 'sync' | 'open'; readonly target: 'ios' }
  | { readonly command: 'native'; readonly action: 'devices'; readonly target: 'ios'; readonly json: boolean }
  | { readonly command: 'native'; readonly action: 'doctor'; readonly target: 'ios'; readonly json: boolean; readonly device?: string }
  | { readonly command: 'native'; readonly action: 'run'; readonly target: 'ios'; readonly device?: string; readonly headless: boolean }
  | { readonly command: 'native'; readonly action: 'logs'; readonly target: 'ios'; readonly device?: string }
  | { readonly command: 'native'; readonly action: 'screenshot'; readonly target: 'ios'; readonly device?: string; readonly output?: string }
  | { readonly command: 'native'; readonly action: 'verify-bridge'; readonly target: 'ios' }
  | {
      readonly command: 'native';
      readonly action: 'prepare-release';
      readonly target: 'ios';
      readonly buildNumber?: string;
      readonly outputDir?: string;
      readonly skipBuild: boolean;
    }
  | {
      readonly command: 'native';
      readonly action: 'release';
      readonly target: 'ios';
      readonly buildNumber?: string;
      readonly outputDir?: string;
      readonly skipBuild: boolean;
      readonly xcodebuildArguments: readonly string[];
    }
  | {
      readonly command: 'native';
      readonly action: 'upload';
      readonly target: 'ios';
      readonly releaseDir?: string;
      readonly outputDir?: string;
      readonly force: boolean;
      readonly xcodebuildArguments: readonly string[];
    }
  | {
      readonly command: 'native';
      readonly action: 'clean-releases';
      readonly target: 'ios';
      readonly keep: number;
      readonly outputDir?: string;
      readonly dryRun: boolean;
    }

export type CliArguments =
  | { readonly command: 'help' }
  | { readonly command: 'build'; readonly target?: 'ios' }
  | { readonly command: 'clean'; readonly cacheOnly: boolean }
  | {
      readonly command: 'typecheck'
      readonly groups: readonly string[]
      readonly files: readonly string[]
      readonly changed: boolean
      readonly staged: boolean
      readonly failFast: boolean
      readonly base?: string
      readonly concurrency?: number
      readonly engine?: TypecheckEngine
      readonly cache?: boolean
      readonly tscArguments: readonly string[]
    }
  | {
      readonly command: 'audit'
      readonly skipNode: boolean
      readonly skipPackages: boolean
      readonly maxAttempts?: number
    }
  | {
      readonly command: 'package-runtime'
      readonly source?: string
      readonly output: string
      readonly rootsFile?: string
      readonly roots: readonly string[]
    }
  | {
      readonly command: 'smoke'
      readonly target: 'client'
      readonly dir?: string
      readonly settleMs?: number
      readonly fatalHeading?: string
    }
  | NativeCliArguments
  | { readonly command: 'develop'; readonly serverArguments: readonly string[] }
  | {
      readonly command: 'migrate'
      readonly action: 'create'
      readonly name: string
      readonly dir?: string
      readonly importPath?: string
      readonly symbol?: string
    }
  | {
      readonly command: 'lint'
      readonly fix: boolean
      readonly cache: boolean
      readonly eslintArguments: readonly string[]
    }
  | {
      readonly command: 'format'
      readonly check: boolean
      readonly prettierArguments: readonly string[]
    }
  | {
      readonly command: 'hooks'
      readonly action: 'install'
      readonly force: boolean
    }
  | {
      readonly command: 'hooks'
      readonly action: 'uninstall'
    }
  | {
      readonly command: 'hooks'
      readonly action: 'run'
      readonly hook: ManagedHookName
      readonly format: boolean
      readonly lint: boolean
      readonly typecheck: boolean
      readonly hookArguments: readonly string[]
    }
  | {
      readonly command: 'pre-commit'
      readonly format: boolean
      readonly lint: boolean
      readonly typecheck: boolean
      readonly hookArguments: readonly string[]
    }
  | {
      readonly command: 'test'
      readonly project?: TestProjectName
      readonly testArguments: readonly string[]
      readonly watch: boolean
    }

const TEST_PROJECTS = new Set<TestProjectName>([
  'unit',
  'integration',
  'browser',
])

const MANAGED_HOOKS = new Set<ManagedHookName>([
  'pre-commit',
  'post-commit',
  'pre-push',
])

const DEFAULT_CLEAN_RELEASES_KEEP = 5
const POSITIVE_INTEGER_PATTERN = /^[1-9][0-9]*$/u

export const CLI_USAGE =
  'Usage: typeferry <help|--help|-h|develop [-- server-args...]|build [--target ios]|clean [--cache]|typecheck [--group name]... [--concurrency N] [--files path...]... [--changed [--base ref]] [--staged] [--engine tsc|tsgo] [--no-cache|--incremental] [--fail-fast] [-- tsc-args...]|audit [--skip-node] [--skip-packages] [--max-attempts N]|package-runtime [--source dir] --output dir [--roots-file json] [--root pkg]|smoke client [--dir dir] [--settle-ms ms] [--fatal-heading text]|migrate create <name> [--dir dir] [--import-path spec] [--symbol name]|native <add|sync|open|devices|doctor|run|logs|screenshot|verify-bridge|prepare-release|release|upload|clean-releases> ios [options] [-- xcodebuild-args...]|lint [--fix] [--cache] [-- eslint-args...]|format [--check] [-- prettier-args...]|hooks <install [--force]|uninstall|run <pre-commit|post-commit|pre-push>> [-- hook-args...]|pre-commit [--no-format] [--no-lint] [--no-typecheck]|test [unit|integration|browser] [--watch] [-- vitest-args...]>'

export function parseCliArguments(arguments_: readonly string[]): CliArguments {
  const [command, ...rest] = arguments_

  if (command === '--help' || command === '-h' || command === 'help') {
    if (rest.length > 0) {
      throw new Error(`Unexpected help arguments. ${CLI_USAGE}`)
    }
    return { command: 'help' }
  }

  if (command === 'native') return parseNativeArguments(rest)
  if (command === 'clean') return parseCleanArguments(rest)
  if (command === 'typecheck') return parseTypecheckArguments(rest)
  if (command === 'audit') return parseAuditArguments(rest)
  if (command === 'package-runtime') return parsePackageRuntimeArguments(rest)
  if (command === 'smoke') return parseSmokeArguments(rest)
  if (command === 'migrate') return parseMigrateArguments(rest)
  if (command === 'build') {
    if (rest.length === 2 && rest[0] === '--target' && rest[1] === 'ios') return { command, target: 'ios' }
    if (rest.length > 0) throw new Error(`Unexpected build arguments. ${CLI_USAGE}`)
    return { command }
  }

  if (command === 'develop') {
    if (rest.length === 0) return { command, serverArguments: [] }
    if (rest[0] !== '--') {
      throw new Error(`Server arguments must follow --. ${CLI_USAGE}`)
    }
    return { command, serverArguments: rest.slice(1) }
  }

  if (command === 'lint') return parseLintArguments(rest)
  if (command === 'format') return parseFormatArguments(rest)
  if (command === 'hooks') return parseHooksArguments(rest)
  if (command === 'pre-commit') return parseStandalonePreCommitArguments(rest)
  if (command === 'test') return parseTestArguments(rest)

  throw new Error(`Unknown command: ${command ?? '(missing)'}. ${CLI_USAGE}`)
}

function parseCleanArguments(arguments_: readonly string[]): CliArguments {
  let cacheOnly = false

  for (const argument of arguments_) {
    if (argument === '--cache') {
      if (cacheOnly) {
        throw new Error(`Duplicate clean option: --cache. ${CLI_USAGE}`)
      }
      cacheOnly = true
      continue
    }

    throw new Error(`Unknown clean argument: ${argument}. ${CLI_USAGE}`)
  }

  return { command: 'clean', cacheOnly }
}

function parseTypecheckArguments(arguments_: readonly string[]): CliArguments {
  const { ownArguments, forwardedArguments } =
    splitForwardedArguments(arguments_)
  const groups: string[] = []
  const seenGroups = new Set<string>()
  const files: string[] = []
  let changed = false
  let staged = false
  let failFast = false
  let base: string | undefined
  let concurrency: number | undefined
  let engine: TypecheckEngine | undefined
  let cache: boolean | undefined

  for (let index = 0; index < ownArguments.length; index += 1) {
    const argument = ownArguments[index]
    if (argument === undefined) continue

    if (argument === '--group') {
      const group = readOptionValue(argument, ownArguments[index + 1])
      if (!seenGroups.has(group)) {
        seenGroups.add(group)
        groups.push(group)
      }
      index += 1
      continue
    }

    if (argument === '--concurrency') {
      if (concurrency !== undefined) {
        throw new Error(`Duplicate typecheck option: --concurrency. ${CLI_USAGE}`)
      }
      const value = readOptionValue(argument, ownArguments[index + 1])
      if (!POSITIVE_INTEGER_PATTERN.test(value)) {
        throw new Error(`Expected a positive integer for --concurrency. ${CLI_USAGE}`)
      }
      const parsed = Number.parseInt(value, 10)
      if (!Number.isSafeInteger(parsed) || parsed < 1) {
        throw new Error(`Expected a safe positive integer for --concurrency. ${CLI_USAGE}`)
      }
      concurrency = parsed
      index += 1
      continue
    }

    if (argument === '--files') {
      const initialCount = files.length
      while (index + 1 < ownArguments.length) {
        const nextToken = ownArguments[index + 1]
        if (nextToken === undefined || nextToken.startsWith('-')) {
          break
        }
        const trimmed = nextToken.trim()
        if (!trimmed || trimmed.includes('\0')) {
          throw new Error(`Expected valid file path(s) for --files. ${CLI_USAGE}`)
        }
        files.push(trimmed)
        index += 1
      }
      if (files.length === initialCount) {
        throw new Error(`Expected at least one path for --files. ${CLI_USAGE}`)
      }
      continue
    }

    if (argument === '--changed') {
      if (changed) {
        throw new Error(`Duplicate typecheck option: --changed. ${CLI_USAGE}`)
      }
      changed = true
      continue
    }

    if (argument === '--staged') {
      if (staged) {
        throw new Error(`Duplicate typecheck option: --staged. ${CLI_USAGE}`)
      }
      staged = true
      continue
    }

    if (argument === '--base') {
      if (base !== undefined) {
        throw new Error(`Duplicate typecheck option: --base. ${CLI_USAGE}`)
      }
      base = readOptionValue(argument, ownArguments[index + 1])
      index += 1
      continue
    }

    if (argument === '--engine') {
      if (engine !== undefined) {
        throw new Error(`Duplicate typecheck option: --engine. ${CLI_USAGE}`)
      }
      const value = readOptionValue(argument, ownArguments[index + 1])
      if (value !== 'tsc' && value !== 'tsgo') {
        throw new Error(`Expected "tsc" or "tsgo" for --engine. ${CLI_USAGE}`)
      }
      engine = value
      index += 1
      continue
    }

    if (argument === '--no-cache' || argument === '--incremental') {
      if (cache !== undefined) {
        throw new Error(
          `Conflicting or duplicate cache option: ${argument}. ${CLI_USAGE}`,
        )
      }
      cache = argument === '--incremental'
      continue
    }

    if (argument === '--fail-fast') {
      if (failFast) {
        throw new Error(`Duplicate typecheck option: --fail-fast. ${CLI_USAGE}`)
      }
      failFast = true
      continue
    }

    throw new Error(
      `Unknown typecheck argument: ${argument}. Place TypeScript flags after --. ${CLI_USAGE}`,
    )
  }

  if (base !== undefined && !changed) {
    throw new Error(`Option --base requires --changed. ${CLI_USAGE}`)
  }

  if (staged && changed) {
    throw new Error(`Cannot combine --staged with --changed. ${CLI_USAGE}`)
  }

  if (staged && files.length > 0) {
    throw new Error(`Cannot combine --staged with --files. ${CLI_USAGE}`)
  }

  return {
    command: 'typecheck',
    groups,
    files,
    changed,
    staged,
    failFast,
    ...(base !== undefined ? { base } : {}),
    ...(concurrency !== undefined ? { concurrency } : {}),
    ...(engine !== undefined ? { engine } : {}),
    ...(cache !== undefined ? { cache } : {}),
    tscArguments: forwardedArguments,
  }
}

function readOptionValue(option: string, raw: string | undefined): string {
  const value = raw?.trim()
  if (!value || value.startsWith('--') || value.includes('\0')) {
    throw new Error(`Expected a value for ${option}. ${CLI_USAGE}`)
  }
  return value
}

function parseAuditArguments(arguments_: readonly string[]): CliArguments {
  let skipNode = false
  let skipPackages = false
  let maxAttempts: number | undefined

  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index]
    if (argument === '--skip-node') {
      if (skipNode) throw new Error(`Duplicate audit option: --skip-node. ${CLI_USAGE}`)
      skipNode = true
      continue
    }
    if (argument === '--skip-packages') {
      if (skipPackages) throw new Error(`Duplicate audit option: --skip-packages. ${CLI_USAGE}`)
      skipPackages = true
      continue
    }
    if (argument === '--max-attempts') {
      if (maxAttempts !== undefined) {
        throw new Error(`Duplicate audit option: --max-attempts. ${CLI_USAGE}`)
      }
      const value = readOptionValue(argument, arguments_[index + 1])
      if (!POSITIVE_INTEGER_PATTERN.test(value)) {
        throw new Error(`Expected a positive integer for --max-attempts. ${CLI_USAGE}`)
      }
      const parsed = Number.parseInt(value, 10)
      if (!Number.isSafeInteger(parsed) || parsed < 1) {
        throw new Error(`Expected a safe positive integer for --max-attempts. ${CLI_USAGE}`)
      }
      maxAttempts = parsed
      index += 1
      continue
    }
    throw new Error(`Unknown audit argument: ${argument}. ${CLI_USAGE}`)
  }

  return {
    command: 'audit',
    skipNode,
    skipPackages,
    ...(maxAttempts === undefined ? {} : { maxAttempts }),
  }
}

function parsePackageRuntimeArguments(
  arguments_: readonly string[],
): CliArguments {
  let source: string | undefined
  let output: string | undefined
  let rootsFile: string | undefined
  const roots: string[] = []

  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index]
    if (argument === '--source') {
      if (source !== undefined) {
        throw new Error(`Duplicate package-runtime option: --source. ${CLI_USAGE}`)
      }
      source = readOptionValue(argument, arguments_[index + 1])
      index += 1
      continue
    }
    if (argument === '--output') {
      if (output !== undefined) {
        throw new Error(`Duplicate package-runtime option: --output. ${CLI_USAGE}`)
      }
      output = readOptionValue(argument, arguments_[index + 1])
      index += 1
      continue
    }
    if (argument === '--roots-file') {
      if (rootsFile !== undefined) {
        throw new Error(`Duplicate package-runtime option: --roots-file. ${CLI_USAGE}`)
      }
      rootsFile = readOptionValue(argument, arguments_[index + 1])
      index += 1
      continue
    }
    if (argument === '--root') {
      roots.push(readOptionValue(argument, arguments_[index + 1]))
      index += 1
      continue
    }
    throw new Error(`Unknown package-runtime argument: ${argument}. ${CLI_USAGE}`)
  }

  if (output === undefined) {
    throw new Error(`Missing required --output option for package-runtime. ${CLI_USAGE}`)
  }

  return {
    command: 'package-runtime',
    output,
    roots,
    ...(source === undefined ? {} : { source }),
    ...(rootsFile === undefined ? {} : { rootsFile }),
  }
}

function parseSmokeArguments(arguments_: readonly string[]): CliArguments {
  const [target, ...rest] = arguments_
  if (target !== 'client') {
    throw new Error(`Unknown smoke target: ${target ?? '(missing)'}. ${CLI_USAGE}`)
  }

  let dir: string | undefined
  let settleMs: number | undefined
  let fatalHeading: string | undefined

  for (let index = 0; index < rest.length; index += 1) {
    const argument = rest[index]
    if (argument === '--dir') {
      if (dir !== undefined) throw new Error(`Duplicate smoke option: --dir. ${CLI_USAGE}`)
      dir = readOptionValue(argument, rest[index + 1])
      index += 1
      continue
    }
    if (argument === '--settle-ms') {
      if (settleMs !== undefined) {
        throw new Error(`Duplicate smoke option: --settle-ms. ${CLI_USAGE}`)
      }
      const value = readOptionValue(argument, rest[index + 1])
      if (!/^[0-9]+$/u.test(value)) {
        throw new Error(`Expected a non-negative integer for --settle-ms. ${CLI_USAGE}`)
      }
      settleMs = Number.parseInt(value, 10)
      index += 1
      continue
    }
    if (argument === '--fatal-heading') {
      if (fatalHeading !== undefined) {
        throw new Error(`Duplicate smoke option: --fatal-heading. ${CLI_USAGE}`)
      }
      const value = rest[index + 1]
      if (value === undefined || value.startsWith('--') || value.includes('\0')) {
        throw new Error(`Expected a value for --fatal-heading. ${CLI_USAGE}`)
      }
      fatalHeading = value
      index += 1
      continue
    }
    throw new Error(`Unknown smoke argument: ${argument}. ${CLI_USAGE}`)
  }

  return {
    command: 'smoke',
    target: 'client',
    ...(dir === undefined ? {} : { dir }),
    ...(settleMs === undefined ? {} : { settleMs }),
    ...(fatalHeading === undefined ? {} : { fatalHeading }),
  }
}

function splitForwardedArguments(arguments_: readonly string[]): {
  readonly ownArguments: readonly string[]
  readonly forwardedArguments: readonly string[]
} {
  const separatorIndex = arguments_.indexOf('--')
  return {
    ownArguments:
      separatorIndex === -1 ? arguments_ : arguments_.slice(0, separatorIndex),
    forwardedArguments:
      separatorIndex === -1 ? [] : arguments_.slice(separatorIndex + 1),
  }
}

function parseLintArguments(arguments_: readonly string[]): CliArguments {
  const { ownArguments, forwardedArguments } =
    splitForwardedArguments(arguments_)
  let fix = false
  let cache = false

  for (const argument of ownArguments) {
    if (argument === '--fix') {
      if (fix) throw new Error(`Duplicate lint option: --fix. ${CLI_USAGE}`)
      fix = true
      continue
    }

    if (argument === '--cache') {
      if (cache) throw new Error(`Duplicate lint option: --cache. ${CLI_USAGE}`)
      cache = true
      continue
    }

    throw new Error(
      `Unknown lint argument: ${argument}. Place ESLint flags or targets after --. ${CLI_USAGE}`,
    )
  }

  return {
    command: 'lint',
    fix,
    cache,
    eslintArguments: forwardedArguments,
  }
}

function parseFormatArguments(arguments_: readonly string[]): CliArguments {
  const { ownArguments, forwardedArguments } =
    splitForwardedArguments(arguments_)
  let check = false

  for (const argument of ownArguments) {
    if (argument === '--check') {
      if (check) throw new Error(`Duplicate format option: --check. ${CLI_USAGE}`)
      check = true
      continue
    }

    throw new Error(
      `Unknown format argument: ${argument}. Place Prettier flags or targets after --. ${CLI_USAGE}`,
    )
  }

  return {
    command: 'format',
    check,
    prettierArguments: forwardedArguments,
  }
}

function parseHooksArguments(arguments_: readonly string[]): CliArguments {
  const [action, ...rest] = arguments_

  if (action === 'install') {
    let force = false
    for (const argument of rest) {
      if (argument === '--force') {
        if (force) {
          throw new Error(`Duplicate hook option: --force. ${CLI_USAGE}`)
        }
        force = true
        continue
      }
      throw new Error(`Unexpected arguments for hooks install. ${CLI_USAGE}`)
    }
    return { command: 'hooks', action, force }
  }

  if (action === 'uninstall') {
    if (rest.length > 0) {
      throw new Error(`Unexpected arguments for hooks ${action}. ${CLI_USAGE}`)
    }
    return { command: 'hooks', action }
  }

  if (action === 'run') {
    const [hookName, ...hookRest] = rest
    if (!hookName || !MANAGED_HOOKS.has(hookName as ManagedHookName)) {
      throw new Error(
        `Unknown managed hook: ${hookName ?? '(missing)'}. ${CLI_USAGE}`,
      )
    }

    const hook = hookName as ManagedHookName
    const parsed = parsePreCommitFlags(hookRest, hook === 'pre-commit')
    return {
      command: 'hooks',
      action: 'run',
      hook,
      ...parsed,
    }
  }

  throw new Error(
    `Unknown hooks action: ${action ?? '(missing)'}. ${CLI_USAGE}`,
  )
}

function parseStandalonePreCommitArguments(
  arguments_: readonly string[],
): CliArguments {
  return {
    command: 'pre-commit',
    ...parsePreCommitFlags(arguments_, true),
  }
}

function parsePreCommitFlags(
  arguments_: readonly string[],
  allowSkipFlags: boolean,
): {
  readonly format: boolean
  readonly lint: boolean
  readonly typecheck: boolean
  readonly hookArguments: readonly string[]
} {
  const { ownArguments, forwardedArguments } =
    splitForwardedArguments(arguments_)
  let format = true
  let lint = true
  let typecheck = true

  for (const argument of ownArguments) {
    if (allowSkipFlags && argument === '--no-format') {
      if (!format) {
        throw new Error(`Duplicate hook option: --no-format. ${CLI_USAGE}`)
      }
      format = false
      continue
    }

    if (allowSkipFlags && argument === '--no-lint') {
      if (!lint) {
        throw new Error(`Duplicate hook option: --no-lint. ${CLI_USAGE}`)
      }
      lint = false
      continue
    }

    if (allowSkipFlags && argument === '--no-typecheck') {
      if (!typecheck) {
        throw new Error(`Duplicate hook option: --no-typecheck. ${CLI_USAGE}`)
      }
      typecheck = false
      continue
    }

    throw new Error(
      `Unknown hook argument: ${argument}. Place hook arguments after --. ${CLI_USAGE}`,
    )
  }

  return {
    format,
    lint,
    typecheck,
    hookArguments: forwardedArguments,
  }
}

function parseTestArguments(arguments_: readonly string[]): CliArguments {
  let project: TestProjectName | undefined
  let watch = false
  const separatorIndex = arguments_.indexOf('--')
  const typeFerryArguments =
    separatorIndex === -1 ? arguments_ : arguments_.slice(0, separatorIndex)
  const testArguments =
    separatorIndex === -1 ? [] : arguments_.slice(separatorIndex + 1)

  for (const argument of typeFerryArguments) {
    if (argument === '--watch') {
      watch = true
      continue
    }

    if (!TEST_PROJECTS.has(argument as TestProjectName)) {
      throw new Error(`Unknown test project: ${argument}. ${CLI_USAGE}`)
    }
    if (project !== undefined) {
      throw new Error(`Only one test project can be selected. ${CLI_USAGE}`)
    }
    project = argument as TestProjectName
  }

  return project === undefined
    ? { command: 'test', testArguments, watch }
    : { command: 'test', project, testArguments, watch }
}

function parseNativeArguments(arguments_: readonly string[]): NativeCliArguments {
  const [action, target, ...rawOptions] = arguments_
  const command = 'native'

  if (target !== 'ios') throw new Error(CLI_USAGE)
  if (action === 'add' || action === 'sync' || action === 'open' || action === 'verify-bridge') {
    if (rawOptions.length > 0) throw new Error(CLI_USAGE)
    return { command, action, target }
  }
  if (action === 'prepare-release' || action === 'release' || action === 'upload' || action === 'clean-releases') {
    return parseNativeReleaseArguments(action, target, rawOptions)
  }
  if (action !== 'devices' && action !== 'doctor' && action !== 'run' && action !== 'logs' && action !== 'screenshot') throw new Error(CLI_USAGE)

  let json = false
  let headless = false
  let device: string | undefined
  let output: string | undefined
  const seen = new Set<string>()

  for (let index = 0; index < rawOptions.length; index += 1) {
    const option = rawOptions[index]
    if (option === undefined || seen.has(option)) throw new Error(`Duplicate native option. ${CLI_USAGE}`)
    seen.add(option)
    if (option === '--headless' && action === 'run') {
      headless = true
      continue
    }
    if (option === '--json' && (action === 'devices' || action === 'doctor')) {
      json = true
      continue
    }
    if ((option === '--device' && action !== 'devices') || (option === '--output' && action === 'screenshot')) {
      const value = rawOptions[index + 1]?.trim()
      if (!value || value.startsWith('--') || value.includes('\0')) throw new Error(`Expected a value for ${option}. ${CLI_USAGE}`)
      if (option === '--device') device = value
      else output = value
      index += 1
      continue
    }
    throw new Error(`Unknown native option: ${option}. ${CLI_USAGE}`)
  }

  const selection = device === undefined ? {} : { device }
  if (action === 'run') return { command, action, target, headless, ...selection }
  if (action === 'devices') return { command, action, target, json }
  if (action === 'doctor') return { command, action, target, json, ...selection }
  if (action === 'screenshot') return { command, action, target, ...selection, ...(output === undefined ? {} : { output }) }
  return { command, action, target, ...selection }
}

function parseNativeReleaseArguments(
  action: 'prepare-release' | 'release' | 'upload' | 'clean-releases',
  target: 'ios',
  rawOptions: readonly string[],
): NativeCliArguments {
  const { ownArguments, forwardedArguments } = splitForwardedArguments(rawOptions)
  if (forwardedArguments.length > 0 && action !== 'release' && action !== 'upload') {
    throw new Error(`Forwarded arguments after -- are only supported for native release and upload. ${CLI_USAGE}`)
  }
  if (rawOptions.includes('--') && action !== 'release' && action !== 'upload') {
    throw new Error(`Unexpected -- separator for native ${action}. ${CLI_USAGE}`)
  }

  let buildNumber: string | undefined
  let outputDir: string | undefined
  let skipBuild = false
  let force = false
  let dryRun = false
  let keep = DEFAULT_CLEAN_RELEASES_KEEP
  let releaseDir: string | undefined
  const seen = new Set<string>()

  const readValue = (option: string, raw: string | undefined): string => {
    const value = raw?.trim()
    if (!value || value.startsWith('--') || value.includes('\0')) {
      throw new Error(`Expected a value for ${option}. ${CLI_USAGE}`)
    }
    return value
  }

  for (let index = 0; index < ownArguments.length; index += 1) {
    const option = ownArguments[index]
    if (option === undefined) continue

    if (!option.startsWith('-') && action === 'upload') {
      const value = option.trim()
      if (!value || value.includes('\0') || releaseDir !== undefined) {
        throw new Error(`Unexpected release directory argument: ${option}. ${CLI_USAGE}`)
      }
      releaseDir = value
      continue
    }

    if (seen.has(option)) throw new Error(`Duplicate native option: ${option}. ${CLI_USAGE}`)
    seen.add(option)

    if (option === '--output-dir') {
      outputDir = readValue(option, ownArguments[index + 1])
      index += 1
      continue
    }
    if (option === '--build' && (action === 'prepare-release' || action === 'release')) {
      const value = readValue(option, ownArguments[index + 1])
      if (!POSITIVE_INTEGER_PATTERN.test(value)) {
        throw new Error(`Expected a positive integer build number for --build. ${CLI_USAGE}`)
      }
      buildNumber = value
      index += 1
      continue
    }
    if (option === '--skip-build' && (action === 'prepare-release' || action === 'release')) {
      skipBuild = true
      continue
    }
    if (option === '--force' && action === 'upload') {
      force = true
      continue
    }
    if (option === '--dry-run' && action === 'clean-releases') {
      dryRun = true
      continue
    }
    if (option === '--keep' && action === 'clean-releases') {
      const value = readValue(option, ownArguments[index + 1])
      if (!POSITIVE_INTEGER_PATTERN.test(value)) {
        throw new Error(`Expected a positive integer for --keep. ${CLI_USAGE}`)
      }
      const parsedKeep = Number.parseInt(value, 10)
      if (!Number.isSafeInteger(parsedKeep) || parsedKeep < 1) {
        throw new Error(`Expected a safe positive integer for --keep. ${CLI_USAGE}`)
      }
      keep = parsedKeep
      index += 1
      continue
    }

    throw new Error(`Unknown native option: ${option}. ${CLI_USAGE}`)
  }

  const command = 'native' as const
  const optionalBuild = buildNumber === undefined ? {} : { buildNumber }
  const optionalOutputDir = outputDir === undefined ? {} : { outputDir }

  if (action === 'prepare-release') {
    return { command, action, target, skipBuild, ...optionalBuild, ...optionalOutputDir }
  }
  if (action === 'release') {
    return {
      command,
      action,
      target,
      skipBuild,
      xcodebuildArguments: forwardedArguments,
      ...optionalBuild,
      ...optionalOutputDir,
    }
  }
  if (action === 'upload') {
    return {
      command,
      action,
      target,
      force,
      xcodebuildArguments: forwardedArguments,
      ...(releaseDir === undefined ? {} : { releaseDir }),
      ...optionalOutputDir,
    }
  }
  return { command, action, target, keep, dryRun, ...optionalOutputDir }
}

function parseMigrateArguments(arguments_: readonly string[]): CliArguments {
  const [action, ...rawOptions] = arguments_
  if (action !== 'create') {
    throw new Error(`Unknown migrate action: ${action ?? '(missing)'}. ${CLI_USAGE}`)
  }

  let name: string | undefined
  let dir: string | undefined
  let importPath: string | undefined
  let symbol: string | undefined
  const seenOptions = new Set<string>()

  const readOptionValue = (option: string, raw: string | undefined): string => {
    const value = raw?.trim()
    if (!value || value.startsWith('--') || value.includes('\0')) {
      throw new Error(`Expected a value for ${option}. ${CLI_USAGE}`)
    }
    return value
  }

  for (let index = 0; index < rawOptions.length; index += 1) {
    const token = rawOptions[index]
    if (token === undefined) continue

    if (!token.startsWith('-')) {
      const trimmed = token.trim()
      if (!trimmed || trimmed.includes('\0') || name !== undefined) {
        throw new Error(`Unexpected migrate argument: ${token}. ${CLI_USAGE}`)
      }
      name = trimmed
      continue
    }

    if (seenOptions.has(token)) {
      throw new Error(`Duplicate migrate option: ${token}. ${CLI_USAGE}`)
    }
    seenOptions.add(token)

    if (token === '--dir') {
      dir = readOptionValue(token, rawOptions[index + 1])
      index += 1
      continue
    }
    if (token === '--import-path') {
      importPath = readOptionValue(token, rawOptions[index + 1])
      index += 1
      continue
    }
    if (token === '--symbol') {
      symbol = readOptionValue(token, rawOptions[index + 1])
      index += 1
      continue
    }

    throw new Error(`Unknown migrate option: ${token}. ${CLI_USAGE}`)
  }

  if (!name) {
    throw new Error(`Expected migration name. ${CLI_USAGE}`)
  }

  return {
    command: 'migrate',
    action: 'create',
    name,
    ...(dir === undefined ? {} : { dir }),
    ...(importPath === undefined ? {} : { importPath }),
    ...(symbol === undefined ? {} : { symbol }),
  }
}
