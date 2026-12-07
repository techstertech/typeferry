import { existsSync } from 'node:fs'
import path from 'node:path'

import js from '@eslint/js'
import type { ESLint, Linter } from 'eslint'
import prettierConfig from 'eslint-config-prettier'
import importXPlugin from 'eslint-plugin-import-x'
import prettierPlugin from 'eslint-plugin-prettier'
import reactPlugin from 'eslint-plugin-react'
import reactHooksPlugin from 'eslint-plugin-react-hooks'
import securityPlugin from 'eslint-plugin-security'
import simpleImportSortPlugin from 'eslint-plugin-simple-import-sort'
import globals from 'globals'
import tseslint from 'typescript-eslint'

import { walkApplicationDirectory } from './paths'
import {
  defaultPrettierConfig,
  definePrettierConfig,
  hasLocalPrettierConfig,
  type TypeFerryPrettierConfig,
} from './prettier-config'

/**
 * Single ESLint flat-config item accepted and returned by `typeferry/eslint`.
 */
export type EslintConfigItem = Linter.Config

/**
 * High-level options accepted by `defineEslintConfig` when customizing
 * TypeFerry's ESLint flat configuration.
 */
export interface TypeFerryEslintOptions {
  readonly ignores?: readonly string[] | undefined
  readonly globals?: Readonly<Linter.Globals> | undefined
  readonly prettier?: TypeFerryPrettierConfig | false | undefined
  readonly overrides?: readonly EslintConfigItem[] | undefined
  readonly root?: string | undefined
}

/**
 * Default paths excluded from ESLint checks in TypeFerry applications.
 */
export const DEFAULT_ESLINT_IGNORES: readonly string[] = [
  'node_modules/**',
  '.tmp/**',
  '.DS_Store',
  'dist/**',
  'dist-ssr/**',
  'lib/**',
  'ios/App/App/public/**',
  'ios/**/build/**',
  'ios/**/output/**',
  'ios/DerivedData/**',
  '*.local',
  '.eslintcache',
  '.babelrc',
]

const LOCAL_ESLINT_CONFIG_FILES: readonly string[] = [
  'eslint.config.js',
  'eslint.config.mjs',
  'eslint.config.cjs',
  'eslint.config.ts',
  'eslint.config.mts',
  'eslint.config.cts',
]

const JAVASCRIPT_AND_TYPESCRIPT_FILES = ['**/*.{js,cjs,mjs,jsx,ts,tsx}']
const TYPESCRIPT_FILES = ['**/*.{ts,tsx,mts,cts}']
const CLIENT_AND_COMMON_FILES = ['client/**/*.{ts,tsx}', 'common/**/*.{ts,tsx}']
const TEST_FILES = [
  '**/*.test.{ts,tsx,js,cjs,mjs,jsx}',
  '**/*.spec.{ts,tsx,js,cjs,mjs,jsx}',
]
const TYPESCRIPT_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']

const DEFAULT_CYCLOMATIC_COMPLEXITY_LIMIT = 10

const BASE_GLOBALS: Linter.Globals = {
  ...globals.browser,
  ...globals.node,
  ...globals.es2023,
  ...globals.vitest,
  NodeJS: 'readonly',
  JSX: 'readonly',
  React: 'readonly',
  EventListener: 'readonly',
}

/**
 * Resolves the `prettier/prettier` rule entry for `defineEslintConfig`.
 *
 * `eslint-plugin-prettier` lets inline rule options win over `.prettierrc` /
 * `prettier.config.*`, so we attach `defaultPrettierConfig` only when the
 * application has no local Prettier config (unless overridden via options).
 */
function resolvePrettierRules(
  options: TypeFerryEslintOptions,
): Linter.RulesRecord {
  if (options.prettier === false) return {}

  if (options.prettier !== undefined) {
    return {
      'prettier/prettier': [
        'error',
        definePrettierConfig(options.prettier),
        { usePrettierrc: false },
      ],
    }
  }

  const root = options.root ?? process.cwd()
  if (hasLocalPrettierConfig(root)) {
    return { 'prettier/prettier': 'error' }
  }

  return { 'prettier/prettier': ['error', defaultPrettierConfig] }
}

/**
 * Extracts merged rule records from a plugin preset config item or array.
 */
function extractRules(
  config: Linter.Config | readonly Linter.Config[],
): Linter.RulesRecord {
  const items = Array.isArray(config) ? config : [config]
  const merged: Linter.RulesRecord = {}

  for (const item of items) {
    Object.assign(merged, item.rules ?? {})
  }

  return merged
}

/**
 * Builds the TypeFerry ESLint flat configuration array, merging optional
 * ignores, globals, Prettier settings, and trailing flat-config overrides.
 */
export function defineEslintConfig(
  optionsOrOverrides:
    | TypeFerryEslintOptions
    | readonly EslintConfigItem[] = {},
): EslintConfigItem[] {
  const options: TypeFerryEslintOptions = Array.isArray(optionsOrOverrides)
    ? { overrides: optionsOrOverrides }
    : (optionsOrOverrides as TypeFerryEslintOptions)

  const ignores = [...DEFAULT_ESLINT_IGNORES, ...(options.ignores ?? [])]
  const overrides = options.overrides ?? []

  // Upstream plugin types lag ESLint 9's flat-config plugin interface slightly
  // even though their runtime objects implement the exact flat plugin shape.
  const typescriptPlugin = tseslint.plugin as unknown as ESLint.Plugin
  const reactHooksFlatPlugin = reactHooksPlugin as unknown as ESLint.Plugin
  const importFlatPlugin = importXPlugin as unknown as ESLint.Plugin
  const securityFlatPlugin = securityPlugin as unknown as ESLint.Plugin
  const prettierFlatPlugin = prettierPlugin as unknown as ESLint.Plugin
  const simpleImportSortFlatPlugin =
    simpleImportSortPlugin as unknown as ESLint.Plugin
  const reactFlatPlugin = reactPlugin as unknown as ESLint.Plugin

  const reactRecommendedRules = (reactPlugin.configs.recommended?.rules ??
    {}) as Linter.RulesRecord
  const reactJsxRuntimeRules = (reactPlugin.configs['jsx-runtime']?.rules ??
    {}) as Linter.RulesRecord
  const securityRecommendedRules = (securityPlugin.configs.recommended?.rules ??
    {}) as Linter.RulesRecord
  const tsEslintRecommendedRules = extractRules(
    tseslint.configs.eslintRecommended as Linter.Config,
  )
  const tsStrictRules = extractRules(
    tseslint.configs.strict as Linter.Config[],
  )

  return [
    { ignores },
    { linterOptions: { reportUnusedDisableDirectives: 'error' } },
    js.configs.recommended,
    {
      files: JAVASCRIPT_AND_TYPESCRIPT_FILES,
      languageOptions: {
        ecmaVersion: 'latest',
        sourceType: 'module',
        parser: tseslint.parser as Linter.Parser,
        parserOptions: {
          ecmaFeatures: { jsx: true },
        },
        globals: {
          ...BASE_GLOBALS,
          ...(options.globals ?? {}),
        },
      },
      plugins: {
        '@typescript-eslint': typescriptPlugin,
        prettier: prettierFlatPlugin,
        react: reactFlatPlugin,
        'react-hooks': reactHooksFlatPlugin,
        security: securityFlatPlugin,
        'simple-import-sort': simpleImportSortFlatPlugin,
      },
      settings: {
        react: { version: 'detect' },
      },
      rules: {
        ...reactRecommendedRules,
        ...reactJsxRuntimeRules,
        ...securityRecommendedRules,
        ...resolvePrettierRules(options),
        complexity: ['error', DEFAULT_CYCLOMATIC_COMPLEXITY_LIMIT],
        'no-console': 'off',
        'no-inner-declarations': 'off',
        'react/display-name': 'off',
        'react/jsx-curly-spacing': 'off',
        'react/no-unescaped-entities': 'off',
        'react/prop-types': 'off',
        'react/react-in-jsx-scope': 'off',
        'react-hooks/exhaustive-deps': 'off',
        'react-hooks/rules-of-hooks': 'error',
        'security/detect-object-injection': 'off',
      },
    },
    {
      files: TYPESCRIPT_FILES,
      plugins: {
        import: importFlatPlugin,
      },
      settings: {
        'import-x/extensions': TYPESCRIPT_EXTENSIONS,
        'import-x/resolver': {
          node: {
            extensions: TYPESCRIPT_EXTENSIONS,
          },
        },
      },
      rules: {
        ...tsEslintRecommendedRules,
        ...tsStrictRules,
        '@typescript-eslint/consistent-type-imports': [
          'error',
          { fixStyle: 'inline-type-imports', prefer: 'type-imports' },
        ],
        '@typescript-eslint/explicit-module-boundary-types': 'error',
        '@typescript-eslint/no-empty-function': 'error',
        '@typescript-eslint/no-empty-object-type': 'error',
        '@typescript-eslint/no-explicit-any': 'error',
        '@typescript-eslint/no-namespace': 'error',
        '@typescript-eslint/no-non-null-assertion': 'error',
        '@typescript-eslint/no-redeclare': 'error',
        '@typescript-eslint/no-require-imports': 'error',
        '@typescript-eslint/no-this-alias': 'error',
        '@typescript-eslint/no-unused-expressions': 'error',
        '@typescript-eslint/no-unused-vars': [
          'error',
          { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
        ],
        'import/no-restricted-paths': [
          'error',
          {
            ...(options.root !== undefined ? { basePath: options.root } : {}),
            zones: [
              {
                from: './server/**/*',
                message: 'Client code cannot import from server code.',
                target: './client/**/*',
              },
              {
                from: './server/**/*',
                message: 'Common code must remain runtime-portable.',
                target: './common/**/*',
              },
            ],
          },
        ],
        'no-redeclare': 'off',
        'security/detect-unsafe-regex': 'error',
        'simple-import-sort/exports': 'error',
        'simple-import-sort/imports': 'error',
      },
    },
    {
      files: CLIENT_AND_COMMON_FILES,
      rules: {
        '@typescript-eslint/no-restricted-imports': [
          'error',
          {
            patterns: [
              {
                allowTypeImports: true,
                group: ['@/server', '@/server/**'],
                message: 'Cannot import server code from client or common.',
              },
            ],
          },
        ],
      },
    },
    {
      files: TEST_FILES,
      rules: {
        'no-dupe-keys': 'off',
      },
    },
    prettierConfig,
    ...overrides,
  ]
}

/**
 * Default ESLint flat configuration exported by `typeferry/eslint`.
 */
export const defaultEslintConfig: EslintConfigItem[] = defineEslintConfig()

/**
 * Checks whether an application directory (walking up to its nearest
 * `package.json`) defines a local ESLint flat configuration file.
 */
export function hasLocalEslintConfig(directory: string): boolean {
  return walkApplicationDirectory(directory, candidate =>
    LOCAL_ESLINT_CONFIG_FILES.some(fileName =>
      existsSync(path.join(candidate, fileName)),
    ),
  )
}
