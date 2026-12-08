import type { ManagedHookName } from './config'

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

export type CliArguments =
  | { readonly command: 'help' }
  | { readonly command: 'build'; readonly target?: 'ios' }
  | NativeCliArguments
  | { readonly command: 'develop'; readonly serverArguments: readonly string[] }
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

export const CLI_USAGE =
  'Usage: typeferry <help|--help|-h|develop [-- server-args...]|build [--target ios]|native <add|sync|open|devices|doctor|run|logs|screenshot> ios [--device name-or-UDID] [--json] [--output path] [--headless]|lint [--fix] [--cache] [-- eslint-args...]|format [--check] [-- prettier-args...]|hooks <install [--force]|uninstall|run <pre-commit|post-commit|pre-push>> [-- hook-args...]|pre-commit [--no-format] [--no-lint] [--no-typecheck]|test [unit|integration|browser] [--watch] [-- vitest-args...]>'

export function parseCliArguments(arguments_: readonly string[]): CliArguments {
  const [command, ...rest] = arguments_

  if (command === '--help' || command === '-h' || command === 'help') {
    if (rest.length > 0) {
      throw new Error(`Unexpected help arguments. ${CLI_USAGE}`)
    }
    return { command: 'help' }
  }

  if (command === 'native') return parseNativeArguments(rest)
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
  const [action, target, ...options] = arguments_
  const command = 'native'

  if (target !== 'ios') throw new Error(CLI_USAGE)
  if (action === 'add' || action === 'sync' || action === 'open') {
    if (options.length > 0) throw new Error(CLI_USAGE)
    return { command, action, target }
  }
  if (action !== 'devices' && action !== 'doctor' && action !== 'run' && action !== 'logs' && action !== 'screenshot') throw new Error(CLI_USAGE)

  let json = false
  let headless = false
  let device: string | undefined
  let output: string | undefined
  const seen = new Set<string>()

  for (let index = 0; index < options.length; index += 1) {
    const option = options[index]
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
      const value = options[index + 1]?.trim()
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
