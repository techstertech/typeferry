import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import type { Options } from 'prettier'

import { walkApplicationDirectory } from './paths'

/**
 * Prettier configuration accepted by `definePrettierConfig` and `typeferry/prettier`.
 */
export type TypeFerryPrettierConfig = Options

/**
 * Default Prettier formatting options applied across TypeFerry applications.
 */
export const DEFAULT_PRETTIER_OPTIONS: Readonly<TypeFerryPrettierConfig> = {
  arrowParens: 'avoid',
  bracketSpacing: true,
  jsxSingleQuote: true,
  printWidth: 80,
  semi: false,
  singleQuote: true,
  tabWidth: 2,
  trailingComma: 'all',
}

/**
 * Default ignore entries used by `typeferry format` when the application has no
 * local `.prettierignore` file.
 */
export const DEFAULT_PRETTIER_IGNORES: readonly string[] = [
  'node_modules',
  '.DS_Store',
  'dist',
  'dist-ssr',
  '*.local',
  '.eslintcache',
  'package-lock.json',
  'ios/App/App/public',
  'ios/App/App/capacitor.config.json',
  'ios/**/build',
  'ios/**/output',
  'ios/DerivedData',
  'ios/SourcePackages',
]

const LOCAL_PRETTIER_CONFIG_FILES: readonly string[] = [
  '.prettierrc',
  '.prettierrc.json',
  '.prettierrc.yml',
  '.prettierrc.yaml',
  '.prettierrc.json5',
  '.prettierrc.toml',
  '.prettierrc.js',
  '.prettierrc.cjs',
  '.prettierrc.mjs',
  '.prettierrc.ts',
  '.prettierrc.mts',
  '.prettierrc.cts',
  'prettier.config.js',
  'prettier.config.cjs',
  'prettier.config.mjs',
  'prettier.config.ts',
  'prettier.config.mts',
  'prettier.config.cts',
]

const PRETTIER_IGNORE_FILENAME = '.prettierignore'
const GIT_IGNORE_FILENAME = '.gitignore'
const PACKAGE_MANIFEST_FILENAME = 'package.json'

/**
 * Resolves the Tailwind CSS Prettier plugin relative to the `typeferry` package so
 * applications do not need to install it directly.
 */
function resolveTailwindPluginPath(): string {
  return fileURLToPath(import.meta.resolve('prettier-plugin-tailwindcss'))
}

/**
 * Default Prettier configuration exported by `typeferry/prettier`.
 */
export const defaultPrettierConfig: TypeFerryPrettierConfig =
  definePrettierConfig()

/**
 * Creates a Prettier configuration anchored on TypeFerry's defaults while
 * preserving the packaged Tailwind CSS class-sorting plugin unless overridden.
 */
export function definePrettierConfig(
  overrides: TypeFerryPrettierConfig = {},
): TypeFerryPrettierConfig {
  return {
    ...DEFAULT_PRETTIER_OPTIONS,
    plugins: [resolveTailwindPluginPath()],
    ...overrides,
  }
}

/**
 * Checks whether an application directory (walking up to its nearest
 * `package.json`) defines a local Prettier configuration file or `"prettier"`
 * manifest field.
 */
export function hasLocalPrettierConfig(directory: string): boolean {
  return walkApplicationDirectory(directory, candidate => {
    for (const fileName of LOCAL_PRETTIER_CONFIG_FILES) {
      if (existsSync(path.join(candidate, fileName))) return true
    }

    return hasManifestPrettierField(
      path.join(candidate, PACKAGE_MANIFEST_FILENAME),
    )
  })
}

function findNearestApplicationFile(
  directory: string,
  fileName: string,
): string | undefined {
  let matchedPath: string | undefined

  walkApplicationDirectory(directory, candidate => {
    const candidatePath = path.join(candidate, fileName)
    if (!existsSync(candidatePath)) return false
    matchedPath = candidatePath
    return true
  })

  return matchedPath
}

/**
 * Resolves the nearest `.gitignore` file within the application root if present.
 */
export function findLocalGitIgnorePath(directory: string): string | undefined {
  return findNearestApplicationFile(directory, GIT_IGNORE_FILENAME)
}

/**
 * Resolves the nearest `.prettierignore` file within the application root if present.
 */
export function findLocalPrettierIgnorePath(directory: string): string | undefined {
  return findNearestApplicationFile(directory, PRETTIER_IGNORE_FILENAME)
}

/**
 * Checks whether an application directory (walking up to its nearest
 * `package.json`) provides a `.prettierignore` file.
 */
export function hasLocalPrettierIgnore(directory: string): boolean {
  return findLocalPrettierIgnorePath(directory) !== undefined
}

function hasManifestPrettierField(manifestPath: string): boolean {
  if (!existsSync(manifestPath)) return false

  try {
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown
    return (
      typeof parsed === 'object' &&
      parsed !== null &&
      Object.hasOwn(parsed, 'prettier') &&
      (parsed as { prettier?: unknown }).prettier !== undefined
    )
  } catch {
    return false
  }
}
