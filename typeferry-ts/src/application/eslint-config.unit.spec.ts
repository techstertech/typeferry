import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { ESLint } from 'eslint'
import { describe, expect, it } from 'vitest'

import {
  DEFAULT_ESLINT_IGNORES,
  defaultEslintConfig,
  defineEslintConfig,
  hasLocalEslintConfig,
} from './eslint-config'
import { buildLintArguments } from './lint'

describe('application ESLint configuration', () => {
  it('exposes default ignores, globals, and flat config presets', () => {
    expect(DEFAULT_ESLINT_IGNORES).toContain('dist/**')
    expect(DEFAULT_ESLINT_IGNORES).toContain('node_modules/**')
    expect(DEFAULT_ESLINT_IGNORES).toContain('ios/SourcePackages/**')
    expect(Array.isArray(defaultEslintConfig)).toBe(true)
    expect(defaultEslintConfig.length).toBeGreaterThan(3)
    const hasTypeFerryGlobal = defaultEslintConfig.some(
      item =>
        (item.languageOptions?.globals as Record<string, unknown> | undefined)?.[
          'TypeFerry'
        ] === 'readonly',
    )
    expect(hasTypeFerryGlobal).toBe(true)
  })

  it('detects local ESLint flat config files in the application root', async () => {
    const tempDir = await mkdtemp(
      path.join(os.tmpdir(), 'typeferry-eslint-detect-'),
    )
    try {
      await writeFile(
        path.join(tempDir, 'package.json'),
        JSON.stringify({ name: 'app', private: true }),
      )
      expect(hasLocalEslintConfig(tempDir)).toBe(false)

      for (const fileName of [
        'eslint.config.js',
        'eslint.config.mjs',
        'eslint.config.cjs',
        'eslint.config.ts',
        'eslint.config.mts',
        'eslint.config.cts',
      ]) {
        const subDir = path.join(tempDir, fileName.replace(/\./gu, '_'))
        await mkdir(subDir, { recursive: true })
        await writeFile(
          path.join(subDir, 'package.json'),
          JSON.stringify({ name: 'sub', private: true }),
        )
        await writeFile(path.join(subDir, fileName), 'export default []\n')
        expect(hasLocalEslintConfig(subDir)).toBe(true)
      }
    } finally {
      await rm(tempDir, { force: true, recursive: true })
    }
  })

  it('builds ESLint CLI arguments cleanly for zero-config, local-config, and targeted runs', () => {
    expect(
      buildLintArguments({
        cache: false,
        defaultConfigPath: '/tmp/default-eslint.js',
        eslintArguments: [],
        fix: false,
        useLocalConfig: false,
      }),
    ).toEqual([
      '--config',
      '/tmp/default-eslint.js',
      '--max-warnings',
      '0',
      '.',
    ])

    expect(
      buildLintArguments({
        cache: true,
        defaultConfigPath: '/tmp/default-eslint.js',
        eslintArguments: ['--format', 'json', 'client/app.tsx'],
        fix: true,
        useLocalConfig: true,
      }),
    ).toEqual([
      '--fix',
      '--cache',
      '--max-warnings',
      '0',
      '--format',
      'json',
      'client/app.tsx',
    ])

    expect(
      buildLintArguments({
        cache: false,
        defaultConfigPath: '/tmp/default-eslint.js',
        eslintArguments: ['--max-warnings', '5', '--format', 'stylish'],
        fix: false,
        useLocalConfig: false,
      }),
    ).toEqual([
      '--config',
      '/tmp/default-eslint.js',
      '--max-warnings',
      '5',
      '--format',
      'stylish',
      '.',
    ])

    expect(
      buildLintArguments({
        cache: false,
        defaultConfigPath: '/tmp/default-eslint.js',
        eslintArguments: ['--print-config', 'client/app.tsx'],
        fix: false,
        useLocalConfig: true,
      }),
    ).toEqual(['--print-config', 'client/app.tsx'])

    expect(
      buildLintArguments({
        cache: false,
        defaultConfigPath: '/tmp/default-eslint.js',
        eslintArguments: ['--version'],
        fix: false,
        useLocalConfig: true,
      }),
    ).toEqual(['--version'])
  })

  it('enforces TypeFerry baseline rules and allows overrides via defineEslintConfig', async () => {
    const tempDir = await mkdtemp(
      path.join(os.tmpdir(), 'typeferry-eslint-rules-'),
    )
    try {
      await mkdir(path.join(tempDir, 'client'), { recursive: true })
      await mkdir(path.join(tempDir, 'common'), { recursive: true })
      await mkdir(path.join(tempDir, 'server'), { recursive: true })
      await writeFile(
        path.join(tempDir, 'package.json'),
        JSON.stringify({ name: 'eslint-fixture', private: true, type: 'module' }),
      )
      await writeFile(
        path.join(tempDir, 'server/secret.ts'),
        'export const serverSecret = 42\nexport type ServerDto = { readonly ok: boolean }\n',
      )

      const eslint = new ESLint({
        cwd: tempDir,
        overrideConfig: defineEslintConfig({ root: tempDir }),
        overrideConfigFile: true,
      })

      const cleanResult = await eslint.lintText(
        "import type { ServerDto } from '@/server/secret'\n\nexport function renderBadge(dto: ServerDto): string {\n  return dto.ok ? 'ok' : 'no'\n}\n",
        { filePath: path.join(tempDir, 'client/clean.ts') },
      )
      expect(cleanResult[0]?.messages).toEqual([])

      const cleanComponentResult = await eslint.lintText(
        [
          "import type { ReactNode } from 'react'",
          '',
          'export function Badge({ label }: { readonly label: string }): ReactNode {',
          "  return <span className='flex items-center p-2'>{label}</span>",
          '}',
          '',
        ].join('\n'),
        { filePath: path.join(tempDir, 'client/badge.tsx') },
      )
      expect(cleanComponentResult[0]?.messages).toEqual([])

      const missingKeyResult = await eslint.lintText(
        [
          "import type { ReactNode } from 'react'",
          '',
          'export function List({ items }: { readonly items: string[] }): ReactNode {',
          '  return (',
          '    <ul>',
          '      {items.map(item => (',
          '        <li>{item}</li>',
          '      ))}',
          '    </ul>',
          '  )',
          '}',
          '',
        ].join('\n'),
        { filePath: path.join(tempDir, 'client/list.tsx') },
      )
      expect(missingKeyResult[0]?.messages.map(m => m.ruleId)).toContain(
        '@eslint-react/no-missing-key',
      )

      const unsortedResult = await eslint.lintText(
        "import { z } from './b'\nimport { a } from './a'\n\nexport const sum = a + z\n",
        { filePath: path.join(tempDir, 'common/unsorted.ts') },
      )
      expect(unsortedResult[0]?.messages.map(m => m.ruleId)).toContain(
        'simple-import-sort/imports',
      )

      const complexResult = await eslint.lintText(
        `export function classify(n: number): number {
  if (n === 1) return 1
  if (n === 2) return 2
  if (n === 3) return 3
  if (n === 4) return 4
  if (n === 5) return 5
  if (n === 6) return 6
  if (n === 7) return 7
  if (n === 8) return 8
  if (n === 9) return 9
  if (n === 10) return 10
  return 0
}
`,
        { filePath: path.join(tempDir, 'common/complex.ts') },
      )
      expect(complexResult[0]?.messages.map(m => m.ruleId)).toContain(
        'complexity',
      )

      const relaxedEslint = new ESLint({
        cwd: tempDir,
        overrideConfig: defineEslintConfig({
          overrides: [{ rules: { complexity: 'off' } }],
          root: tempDir,
        }),
        overrideConfigFile: true,
      })
      const relaxedResult = await relaxedEslint.lintText(
        `export function classify(n: number): number {
  if (n === 1) return 1
  if (n === 2) return 2
  if (n === 3) return 3
  if (n === 4) return 4
  if (n === 5) return 5
  if (n === 6) return 6
  if (n === 7) return 7
  if (n === 8) return 8
  if (n === 9) return 9
  if (n === 10) return 10
  return 0
}
`,
        { filePath: path.join(tempDir, 'common/complex.ts') },
      )
      expect(relaxedResult[0]?.messages).toEqual([])

      const anyResult = await eslint.lintText(
        'export function identity(value: any): unknown {\n  return value\n}\n',
        { filePath: path.join(tempDir, 'common/any-check.ts') },
      )
      expect(anyResult[0]?.messages.map(m => m.ruleId)).toContain(
        '@typescript-eslint/no-explicit-any',
      )

      const aliasBoundaryResult = await eslint.lintText(
        "import { serverSecret } from '@/server/secret'\n\nexport const leaked = serverSecret\n",
        { filePath: path.join(tempDir, 'client/alias-leak.ts') },
      )
      expect(aliasBoundaryResult[0]?.messages.map(m => m.ruleId)).toContain(
        '@typescript-eslint/no-restricted-imports',
      )

      const relativeBoundaryResult = await eslint.lintText(
        "import { serverSecret } from '../server/secret'\n\nexport const leaked = serverSecret\n",
        { filePath: path.join(tempDir, 'common/relative-leak.ts') },
      )
      expect(relativeBoundaryResult[0]?.messages.map(m => m.ruleId)).toContain(
        'import/no-restricted-paths',
      )

      const formattingResult = await eslint.lintText(
        'export const semi = 1;\n',
        { filePath: path.join(tempDir, 'common/format-check.ts') },
      )
      expect(formattingResult[0]?.messages.map(m => m.ruleId)).toContain(
        'prettier/prettier',
      )

      // When a local Prettier config exists, defineEslintConfig defers to it.
      await writeFile(
        path.join(tempDir, 'prettier.config.mjs'),
        'export default { semi: true }\n',
      )
      const localPrettierEslint = new ESLint({
        cwd: tempDir,
        overrideConfig: defineEslintConfig({ root: tempDir }),
        overrideConfigFile: true,
      })
      const localPrettierResult = await localPrettierEslint.lintText(
        'export const semi = 1;\n',
        { filePath: path.join(tempDir, 'common/format-check.ts') },
      )
      expect(localPrettierResult[0]?.messages).toEqual([])
    } finally {
      await rm(tempDir, { force: true, recursive: true })
    }
  })
})
