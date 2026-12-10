import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import prettier from 'prettier'
import { describe, expect, it } from 'vitest'

import { buildFormatArguments } from './format'
import {
  DEFAULT_PRETTIER_IGNORES,
  DEFAULT_PRETTIER_OPTIONS,
  defaultPrettierConfig,
  definePrettierConfig,
  findLocalGitIgnorePath,
  findLocalPrettierIgnorePath,
  hasLocalPrettierConfig,
  hasLocalPrettierIgnore,
} from './prettier-config'

describe('application Prettier configuration', () => {
  it('exposes the TypeFerry Prettier defaults and resolved Tailwind plugin', () => {
    expect(DEFAULT_PRETTIER_OPTIONS).toEqual({
      arrowParens: 'avoid',
      bracketSpacing: true,
      jsxSingleQuote: true,
      printWidth: 80,
      semi: false,
      singleQuote: true,
      tabWidth: 2,
      trailingComma: 'all',
    })
    expect(DEFAULT_PRETTIER_IGNORES).toContain('node_modules')
    expect(DEFAULT_PRETTIER_IGNORES).toContain('dist')
    expect(DEFAULT_PRETTIER_IGNORES).toContain('ios/**/output')
    expect(DEFAULT_PRETTIER_IGNORES).toContain('ios/SourcePackages')
    expect(DEFAULT_PRETTIER_IGNORES).toContain('ios/App/App/capacitor.config.json')

    const plugins = defaultPrettierConfig.plugins
    expect(Array.isArray(plugins)).toBe(true)
    const tailwindPluginPath = plugins?.[0]
    expect(typeof tailwindPluginPath).toBe('string')
    expect(tailwindPluginPath).toContain('prettier-plugin-tailwindcss')
    expect(existsSync(tailwindPluginPath as string)).toBe(true)
  })

  it('merges user overrides while preserving defaults and Tailwind plugin', () => {
    const custom = definePrettierConfig({ printWidth: 100, semi: true })

    expect(custom.printWidth).toBe(100)
    expect(custom.semi).toBe(true)
    expect(custom.jsxSingleQuote).toBe(true)
    expect(custom.singleQuote).toBe(true)
    expect(custom.plugins).toEqual(defaultPrettierConfig.plugins)
  })

  it('formats TSX with jsxSingleQuote, no semicolons, and sorted Tailwind classes', async () => {
    const input =
      '<div className="p-4 flex text-sm items-center" onClick={(x) => { return x; }}>{"hello"}</div>;\n'
    const formatted = await prettier.format(input, {
      ...defaultPrettierConfig,
      filepath: 'component.tsx',
    })

    expect(formatted).toContain("className='flex items-center p-4 text-sm'")
    expect(formatted).toContain('onClick={x =>')
    expect(formatted.trimEnd().endsWith(';')).toBe(false)
  })

  it('detects local Prettier configs and ignore files within the application root', async () => {
    const tempDir = await mkdtemp(
      path.join(os.tmpdir(), 'typeferry-prettier-detect-'),
    )
    try {
      await writeFile(
        path.join(tempDir, 'package.json'),
        JSON.stringify({ name: 'app', private: true }),
      )
      expect(hasLocalPrettierConfig(tempDir)).toBe(false)
      expect(hasLocalPrettierIgnore(tempDir)).toBe(false)

      const configFiles = [
        '.prettierrc',
        '.prettierrc.json',
        '.prettierrc.cjs',
        'prettier.config.mjs',
        'prettier.config.ts',
      ]

      for (const fileName of configFiles) {
        const subDir = path.join(tempDir, fileName.replace(/\./gu, '_'))
        await mkdir(subDir, { recursive: true })
        await writeFile(
          path.join(subDir, 'package.json'),
          JSON.stringify({ name: 'sub', private: true }),
        )
        await writeFile(path.join(subDir, fileName), '{}')
        expect(hasLocalPrettierConfig(subDir)).toBe(true)
      }

      const pkgConfigDir = path.join(tempDir, 'pkg-prop')
      await mkdir(pkgConfigDir, { recursive: true })
      await writeFile(
        path.join(pkgConfigDir, 'package.json'),
        JSON.stringify({ name: 'pkg-prop', prettier: { semi: true } }),
      )
      expect(hasLocalPrettierConfig(pkgConfigDir)).toBe(true)

      await writeFile(path.join(tempDir, '.gitignore'), 'data/\n')
      expect(findLocalGitIgnorePath(tempDir)).toBe(
        path.join(tempDir, '.gitignore'),
      )
      await writeFile(path.join(tempDir, '.prettierignore'), 'dist\n')
      expect(hasLocalPrettierIgnore(tempDir)).toBe(true)
      expect(findLocalPrettierIgnorePath(tempDir)).toBe(
        path.join(tempDir, '.prettierignore'),
      )
    } finally {
      await rm(tempDir, { force: true, recursive: true })
    }
  })

  it('builds CLI arguments cleanly for zero-config, local-config, and targeted runs', () => {
    expect(
      buildFormatArguments({
        check: false,
        defaultConfigPath: '/tmp/default-prettier.js',
        ignorePath: '/tmp/default-ignore',
        prettierArguments: [],
        useLocalConfig: false,
      }),
    ).toEqual([
      '--config',
      '/tmp/default-prettier.js',
      '--ignore-path',
      '/tmp/default-ignore',
      '--write',
      '.',
    ])

    expect(
      buildFormatArguments({
        check: true,
        defaultConfigPath: '/tmp/default-prettier.js',
        ignorePath: undefined,
        prettierArguments: ['--log-level', 'warn', 'server/index.ts'],
        useLocalConfig: true,
      }),
    ).toEqual(['--check', '--log-level', 'warn', 'server/index.ts'])

    expect(
      buildFormatArguments({
        check: false,
        defaultConfigPath: '/tmp/default-prettier.js',
        ignorePath: undefined,
        prettierArguments: ['--write', '--config', 'custom.js'],
        useLocalConfig: false,
      }),
    ).toEqual(['--write', '--config', 'custom.js', '.'])

    expect(
      buildFormatArguments({
        check: false,
        defaultConfigPath: '/tmp/default-prettier.js',
        ignorePath: '/tmp/default-ignore',
        prettierArguments: ['--find-config-path', 'client/app.tsx'],
        useLocalConfig: true,
      }),
    ).toEqual([
      '--ignore-path',
      '/tmp/default-ignore',
      '--find-config-path',
      'client/app.tsx',
    ])

    expect(
      buildFormatArguments({
        check: true,
        defaultConfigPath: '/tmp/default-prettier.js',
        ignorePath: undefined,
        prettierArguments: ['--version'],
        useLocalConfig: true,
      }),
    ).toEqual(['--version'])

    expect(
      buildFormatArguments({
        check: true,
        defaultConfigPath: '/tmp/default-prettier.js',
        ignorePath: '/tmp/default-ignore',
        gitIgnorePath: '/app/.gitignore',
        localIgnorePath: '/app/.prettierignore',
        prettierArguments: [],
        useLocalConfig: true,
      }),
    ).toEqual([
      '--ignore-path',
      '/tmp/default-ignore',
      '--ignore-path',
      '/app/.gitignore',
      '--ignore-path',
      '/app/.prettierignore',
      '--check',
      '.',
    ])
  })
})
