import type { ResolvedApplicationConfig } from './config'
import { hasLocalEslintConfig } from './eslint-config'
import {
  hasCliFlag,
  hasPositionalArgument,
  resolvePackageBinary,
  resolveSiblingModule,
  runNodeScript,
} from './tool-process'

export interface BuildLintArgumentsInput {
  readonly fix: boolean
  readonly cache: boolean
  readonly eslintArguments: readonly string[]
  readonly defaultConfigPath: string
  readonly useLocalConfig: boolean
}

const ESLINT_VALUE_FLAGS = new Set([
  '-c',
  '--config',
  '--env',
  '--ext',
  '--global',
  '--parser',
  '--parser-options',
  '--resolve-plugins-relative-to',
  '--rulesdir',
  '--plugin',
  '--rule',
  '--fix-type',
  '--ignore-path',
  '--ignore-pattern',
  '-o',
  '--output-file',
  '-f',
  '--format',
  '--max-warnings',
  '--cache-location',
  '--cache-strategy',
  '--flag',
  '--report-unused-disable-directives-severity',
  '--suppress-rules',
  '--suppressions-location',
  '--print-config',
])

const ESLINT_INFO_FLAGS = [
  '-v',
  '--version',
  '-h',
  '--help',
  '--print-config',
  '--inspect-config',
]

const DEFAULT_MAX_WARNINGS = '0'

/**
 * Constructs the ESLint CLI argument list while respecting local configs and
 * explicit positional targets passed after `--`.
 */
export function buildLintArguments(
  input: BuildLintArgumentsInput,
): string[] {
  const arguments_: string[] = []
  const hasExplicitConfig = hasCliFlag(input.eslintArguments, [
    '-c',
    '--config',
    '--no-config-lookup',
  ])

  const isInfoOnly = hasCliFlag(input.eslintArguments, ESLINT_INFO_FLAGS)

  if (!input.useLocalConfig && !hasExplicitConfig) {
    arguments_.push('--config', input.defaultConfigPath)
  }

  if (input.fix && !hasCliFlag(input.eslintArguments, ['--fix'])) {
    arguments_.push('--fix')
  }

  if (input.cache && !hasCliFlag(input.eslintArguments, ['--cache'])) {
    arguments_.push('--cache')
  }

  if (!isInfoOnly && !hasCliFlag(input.eslintArguments, ['--max-warnings'])) {
    arguments_.push('--max-warnings', DEFAULT_MAX_WARNINGS)
  }

  arguments_.push(...input.eslintArguments)

  if (
    !isInfoOnly &&
    !hasPositionalArgument(input.eslintArguments, ESLINT_VALUE_FLAGS)
  ) {
    arguments_.push('.')
  }

  return arguments_
}

/**
 * Runs ESLint against the resolved application root and returns its exit code.
 */
export async function runLint(
  config: ResolvedApplicationConfig,
  options: {
    readonly fix: boolean
    readonly cache: boolean
    readonly eslintArguments: readonly string[]
  },
): Promise<number> {
  const eslintBinary = resolvePackageBinary('eslint', 'bin/eslint.js')
  const defaultConfigPath = resolveSiblingModule(
    'default-eslint-config',
    import.meta.dirname,
    import.meta.filename,
  )
  const useLocalConfig = hasLocalEslintConfig(config.root)
  const arguments_ = buildLintArguments({
    cache: options.cache,
    defaultConfigPath,
    eslintArguments: options.eslintArguments,
    fix: options.fix,
    useLocalConfig,
  })

  return runNodeScript(eslintBinary, arguments_, config.root)
}
