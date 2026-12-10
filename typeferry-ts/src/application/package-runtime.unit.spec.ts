import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

import { resolveApplicationConfig } from './config'
import { extractRuntimeDependencies, runPackageRuntime } from './package-runtime'

async function writePackageFixture(
  rootDirectory: string,
  packageName: string,
  manifest: Record<string, unknown>,
): Promise<void> {
  const packageDirectory = path.join(rootDirectory, 'node_modules', packageName)
  await mkdir(packageDirectory, { recursive: true })
  await writeFile(
    path.join(packageDirectory, 'package.json'),
    JSON.stringify({ name: packageName, version: '1.0.0', ...manifest }),
  )
  await writeFile(path.join(packageDirectory, 'index.js'), 'module.exports = {}\n')
}

describe('extractRuntimeDependencies', () => {
  it('copies declared roots and transitive runtime closure into a synthetic manifest', async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'typeferry-runtime-'))
    try {
      await writePackageFixture(workspace, 'root-pkg', {
        version: '2.1.0',
        dependencies: { '@scope/child': '^1.0.0' },
        optionalDependencies: { 'missing-optional': '^1.0.0' },
      })
      await writePackageFixture(workspace, '@scope/child', {
        version: '1.4.0',
        dependencies: { 'grand-child': '^1.0.0' },
      })
      await writePackageFixture(workspace, 'grand-child', {
        version: '1.2.3',
      })
      await writePackageFixture(workspace, 'dev-only-pkg', {
        version: '9.9.9',
      })

      const nestedDirectory = path.join(
        workspace,
        'node_modules',
        'root-pkg',
        'node_modules',
        'nested-dep',
      )
      await mkdir(nestedDirectory, { recursive: true })
      await writeFile(
        path.join(nestedDirectory, 'package.json'),
        JSON.stringify({ name: 'nested-dep', version: '0.5.0' }),
      )
      await writePackageFixture(workspace, 'nested-root', {
        version: '1.0.0',
        dependencies: { 'nested-dep': '^0.5.0' },
      })

      // Nested inside root-pkg should not be copied under root-pkg/node_modules;
      // resolveInstalledPackage handles ancestor hoisting cleanly.
      const outputRoot = path.join(workspace, 'runtime')
      const result = await extractRuntimeDependencies({
        sourceModules: path.join(workspace, 'node_modules'),
        outputRoot,
        rootPackages: ['root-pkg'],
      })

      expect(result).toEqual({
        packageCount: 3,
        rootVersions: { 'root-pkg': '2.1.0' },
      })

      const runtimeManifest = JSON.parse(
        await readFile(path.join(outputRoot, 'package.json'), 'utf8'),
      ) as { private: boolean; dependencies: Record<string, string> }
      expect(runtimeManifest).toEqual({
        private: true,
        dependencies: { 'root-pkg': '2.1.0' },
      })

      await expect(
        stat(path.join(outputRoot, 'node_modules', 'grand-child', 'index.js')),
      ).resolves.toBeDefined()
      await expect(
        stat(path.join(outputRoot, 'node_modules', 'dev-only-pkg')),
      ).rejects.toThrow()
      await expect(
        stat(path.join(outputRoot, 'node_modules', 'root-pkg', 'node_modules')),
      ).rejects.toThrow()
    } finally {
      await rm(workspace, { force: true, recursive: true })
    }
  })

  it('rejects invalid package names to prevent path traversal', async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'typeferry-runtime-'))
    try {
      await mkdir(path.join(workspace, 'node_modules'), { recursive: true })
      await expect(
        extractRuntimeDependencies({
          sourceModules: path.join(workspace, 'node_modules'),
          outputRoot: path.join(workspace, 'runtime'),
          rootPackages: ['../escape'],
        }),
      ).rejects.toThrow('Invalid package name: ../escape')
    } finally {
      await rm(workspace, { force: true, recursive: true })
    }
  })
})

describe('runPackageRuntime', () => {
  it('defaults to build.server.external excluding vite when no roots flags are passed', async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'typeferry-runtime-'))
    try {
      await writePackageFixture(workspace, 'sharp', { version: '0.33.0' })
      await writePackageFixture(workspace, 'vite', { version: '7.0.0' })

      const config = resolveApplicationConfig(workspace, {
        build: { server: { external: ['vite', 'sharp'] } },
      })

      const result = await runPackageRuntime(config, { output: 'runtime' })
      expect(result).toEqual({
        packageCount: 1,
        rootVersions: { sharp: '0.33.0' },
      })
    } finally {
      await rm(workspace, { force: true, recursive: true })
    }
  })

  it('reads roots from --roots-file and fails when no roots remain', async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'typeferry-runtime-'))
    try {
      await writePackageFixture(workspace, 'bson', { version: '6.0.0' })
      await writeFile(
        path.join(workspace, 'roots.json'),
        JSON.stringify(['bson']),
      )
      const config = resolveApplicationConfig(workspace)

      const result = await runPackageRuntime(config, {
        output: 'runtime',
        rootsFile: 'roots.json',
      })
      expect(result.rootVersions).toEqual({ bson: '6.0.0' })

      await expect(
        runPackageRuntime(config, { output: 'runtime-empty' }),
      ).rejects.toThrow('No runtime root packages were specified')
    } finally {
      await rm(workspace, { force: true, recursive: true })
    }
  })
})
