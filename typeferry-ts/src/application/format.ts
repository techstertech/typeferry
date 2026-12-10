import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import type { ResolvedApplicationConfig } from './config'
import {
  DEFAULT_PRETTIER_IGNORES,
  defaultPrettierConfig,
  findLocalGitIgnorePath,
  findLocalPrettierIgnorePath,
  hasLocalPrettierConfig,
} from './prettier-config'
import {
  hasCliFlag,
  hasPositionalArgument,
  resolvePackageBinary,
  resolveSiblingModule,
  runNodeScript,
} from './tool-process'

export interface BuildFormatArgumentsInput {
  readonly check: boolean
  readonly prettierArguments: readonly string[]
  readonly defaultConfigPath: string
  readonly useLocalConfig: boolean
  readonly ignorePath: string | undefined
  readonly gitIgnorePath?: string | undefined
  readonly localIgnorePath?: string | undefined
}

const PRETTIER_VALUE_FLAGS = new Set([
  '--config',
  '--config-precedence',
  '--ignore-path',
  '--plugin',
  '--parser',
  '--print-width',
  '--tab-width',
  '--trailing-comma',
  '--arrow-parens',
  '--end-of-line',
  '--prose-wrap',
  '--quote-props',
  '--html-whitespace-sensitivity',
  '--embedded-language-formatting',
  '--experimental-operator-position',
  '--object-wrap',
  '--stdin-filepath',
  '--cache-location',
  '--cache-strategy',
  '--cursor-offset',
  '--range-start',
  '--range-end',
  '--find-config-path',
  '--file-info',
  '--log-level',
])

const PRETTIER_ACTION_FLAGS = [
  '--check',
  '-c',
  '--write',
  '-w',
  '--list-different',
  '-l',
]

const PRETTIER_INFO_FLAGS = [
  '--version',
  '-v',
  '--help',
  '-h',
  '--support-info',
  '--find-config-path',
  '--file-info',
]

/**
 * Constructs the Prettier CLI argument list while respecting local configs,
 * ignore files, and explicit positional targets passed after `--`.
 */
export function buildFormatArguments(
  input: BuildFormatArgumentsInput,
): string[] {
  const arguments_: string[] = []
  const hasExplicitConfig = hasCliFlag(input.prettierArguments, [
    '--config',
    '--no-config',
  ])
  const hasExplicitIgnore = hasCliFlag(input.prettierArguments, [
    '--ignore-path',
    '--no-ignore-path',
  ])

  const isInfoOnly = hasCliFlag(input.prettierArguments, PRETTIER_INFO_FLAGS)

  if (!input.useLocalConfig && !hasExplicitConfig) {
    arguments_.push('--config', input.defaultConfigPath)
  }

  if (!hasExplicitIgnore) {
    if (input.ignorePath !== undefined) {
      arguments_.push('--ignore-path', input.ignorePath)
    }
    if (input.gitIgnorePath !== undefined) {
      arguments_.push('--ignore-path', input.gitIgnorePath)
    }
    if (input.localIgnorePath !== undefined) {
      arguments_.push('--ignore-path', input.localIgnorePath)
    }
  }

  if (!isInfoOnly && !hasCliFlag(input.prettierArguments, PRETTIER_ACTION_FLAGS)) {
    arguments_.push(input.check ? '--check' : '--write')
  }

  arguments_.push(...input.prettierArguments)

  if (
    !isInfoOnly &&
    !hasPositionalArgument(input.prettierArguments, PRETTIER_VALUE_FLAGS)
  ) {
    arguments_.push('.')
  }

  return arguments_
}

/**
 * Runs Prettier against the resolved application root and returns its exit code.
 */
export async function runFormat(
  config: ResolvedApplicationConfig,
  options: {
    readonly check: boolean
    readonly prettierArguments: readonly string[]
  },
): Promise<number> {
  const prettierBinary = resolvePackageBinary('prettier', 'bin/prettier.cjs')
  const useLocalConfig = hasLocalPrettierConfig(config.root)
  const needsTempIgnore = !hasCliFlag(options.prettierArguments, [
    '--ignore-path',
    '--no-ignore-path',
  ])
  const localIgnorePath = needsTempIgnore
    ? findLocalPrettierIgnorePath(config.root)
    : undefined
  const gitIgnorePath = needsTempIgnore
    ? findLocalGitIgnorePath(config.root)
    : undefined
  const needsTempConfig =
    !useLocalConfig &&
    !hasCliFlag(options.prettierArguments, ['--config', '--no-config']) &&
    path.extname(import.meta.filename) === '.ts'

  let defaultConfigPath = resolveSiblingModule(
    'default-prettier-config',
    import.meta.dirname,
    import.meta.filename,
  )
  let temporaryDirectory: string | undefined
  let ignorePath: string | undefined

  try {
    if (needsTempIgnore || needsTempConfig) {
      temporaryDirectory = await mkdtemp(
        path.join(os.tmpdir(), 'typeferry-prettier-'),
      )
    }

    if (needsTempIgnore && temporaryDirectory !== undefined) {
      ignorePath = path.join(temporaryDirectory, '.prettierignore')
      const normalizedDefaults = DEFAULT_PRETTIER_IGNORES.map(entry =>
        entry.includes('/') && !entry.startsWith('**/')
          ? `**/${entry}`
          : entry,
      )
      await writeFile(ignorePath, `${normalizedDefaults.join('\n')}\n`, 'utf8')
    }

    if (needsTempConfig && temporaryDirectory !== undefined) {
      defaultConfigPath = path.join(temporaryDirectory, '.prettierrc.json')
      await writeFile(
        defaultConfigPath,
        `${JSON.stringify(defaultPrettierConfig)}\n`,
        'utf8',
      )
    }

    const arguments_ = buildFormatArguments({
      check: options.check,
      defaultConfigPath,
      ignorePath,
      ...(gitIgnorePath === undefined ? {} : { gitIgnorePath }),
      ...(localIgnorePath === undefined ? {} : { localIgnorePath }),
      prettierArguments: options.prettierArguments,
      useLocalConfig,
    })

    const canonicalRoot = await realpath(config.root).catch(() => config.root)
    return await runNodeScript(prettierBinary, arguments_, canonicalRoot)
  } finally {
    if (temporaryDirectory !== undefined) {
      await rm(temporaryDirectory, { force: true, recursive: true })
    }
  }
}
