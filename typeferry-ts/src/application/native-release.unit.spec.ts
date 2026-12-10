import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { IOS_NATIVE_TEMPLATES } from '../native/templates/index'
import { defineConfig, resolveApplicationConfig } from './config'
import { prepareIosRelease, verifyNativeBridge } from './native-release'
import type { IosReleasePlan } from './native-release-host'

const tempDirectories: string[] = []

afterEach(async () => {
  await Promise.all(
    tempDirectories.splice(0).map(dir => rm(dir, { recursive: true, force: true })),
  )
})

async function createSampleIosWorkspace(options: {
  readonly withBridge?: boolean
  readonly bridgeContents?: string
} = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'typeferry-prepare-release-'))
  tempDirectories.push(root)

  const appDir = path.join(root, 'ios/App/App')
  await mkdir(path.join(appDir, 'public/assets'), { recursive: true })
  await mkdir(path.join(root, 'ios/App/App.xcodeproj'), { recursive: true })
  await mkdir(path.join(root, 'dist/ios-web/assets'), { recursive: true })
  await writeFile(path.join(root, 'ios/export-options-testflight.plist'), '<plist/>')
  await writeFile(path.join(root, 'ios/export-options-upload.plist'), '<plist/>')

  if (options.withBridge !== false) {
    await writeFile(
      path.join(appDir, 'TypeFerryNative.swift'),
      options.bridgeContents ?? Object.values(IOS_NATIVE_TEMPLATES).join('\n'),
    )
  }

  await writeFile(path.join(root, 'dist/ios-web/index.html'), '<html><body>built</body></html>')
  await writeFile(path.join(root, 'dist/ios-web/assets/app.js'), 'console.log("app")')

  await writeFile(path.join(appDir, 'public/index.html'), '<html><body>built</body></html>')
  await writeFile(path.join(appDir, 'public/assets/app.js'), 'console.log("app")')
  await writeFile(path.join(appDir, 'public/cordova.js'), '// capacitor stub')
  await writeFile(path.join(appDir, 'public/cordova_plugins.js'), '// capacitor plugins')

  const config = resolveApplicationConfig(
    root,
    defineConfig({
      application: { id: 'com.example.app', name: 'Example App' },
      client: {
        targets: {
          ios: {
            runtime: 'capacitor',
            backend: { origin: 'https://example.com' },
            xcode: {
              project: 'ios/App/App.xcodeproj',
              scheme: 'App',
              configuration: 'Release',
            },
            release: {
              outputDir: 'ios/App/output',
              sourcePackagesDir: 'ios/SourcePackages',
              exportOptionsPlist: 'ios/export-options-testflight.plist',
              uploadOptionsPlist: 'ios/export-options-upload.plist',
              teamId: 'ABCDE12345',
              nonExemptEncryption: false,
              entitlements: {
                getTaskAllow: false,
                betaReportsActive: true,
                associatedDomains: ['webcredentials:example.com'],
              },
            },
          },
        },
      },
    }),
  )

  return { root, config }
}

describe('verifyNativeBridge', () => {
  it('accepts an exact match with IOS_NATIVE_TEMPLATES and rejects missing or drifted bridges', async () => {
    const exact = await createSampleIosWorkspace({ withBridge: true })
    await expect(verifyNativeBridge(exact.config)).resolves.toMatchObject({
      bridgePath: path.join(exact.root, 'ios/App/App/TypeFerryNative.swift'),
    })

    const missing = await createSampleIosWorkspace({ withBridge: false })
    await expect(verifyNativeBridge(missing.config)).rejects.toThrow(/Missing/u)

    const drifted = await createSampleIosWorkspace({
      withBridge: true,
      bridgeContents: '// modified bridge\n',
    })
    await expect(verifyNativeBridge(drifted.config)).rejects.toThrow(/differs/u)
  })
})

describe('prepareIosRelease', () => {
  it('writes repo-relative release-plan.json and an executable zero-dependency host runner', async () => {
    const { root, config } = await createSampleIosWorkspace()
    await mkdir(path.join(root, 'ios/App/output/Release-1.0-2026121004'), {
      recursive: true,
    })

    let buildCalled = false
    let copyCalled = false
    const messages: string[] = []

    const result = await prepareIosRelease(
      config,
      { skipBuild: false },
      {
        build: async () => {
          buildCalled = true
        },
        copyIos: async () => {
          copyCalled = true
        },
        now: () => new Date(2026, 11, 10, 12, 0, 0),
        readGitCommit: async () => 'deadbeefcafebabe',
        write: message => {
          messages.push(message)
        },
      },
    )

    expect(buildCalled).toBe(true)
    expect(copyCalled).toBe(true)
    expect(messages[0]).toContain('build 2026121005')

    const plan = JSON.parse(
      await readFile(result.planPath, 'utf8'),
    ) as IosReleasePlan
    expect(plan).toMatchObject({
      schemaVersion: 1,
      appId: 'com.example.app',
      appName: 'Example App',
      buildNumber: '2026121005',
      outputDir: 'ios/App/output',
      sourcePackagesDir: 'ios/SourcePackages',
      exportOptionsPlist: 'ios/export-options-testflight.plist',
      uploadOptionsPlist: 'ios/export-options-upload.plist',
      teamId: 'ABCDE12345',
      nonExemptEncryption: false,
      publicAssetDir: 'ios/App/App/public',
      assetCount: 4,
      gitCommit: 'deadbeefcafebabe',
    })
    expect(path.isAbsolute(plan.outputDir)).toBe(false)
    expect(path.isAbsolute(plan.xcode.containerPath)).toBe(false)

    // Verify the emitted host runner is valid standalone Node ESM with zero node_modules.
    execFileSync(process.execPath, ['--check', result.hostRunnerPath], {
      cwd: root,
    })
    const cleanDryOutput = execFileSync(
      process.execPath,
      [result.hostRunnerPath, 'clean', '--keep', '1', '--dry-run'],
      { cwd: root, encoding: 'utf8' },
    )
    expect(cleanDryOutput).toContain('Dry run: would prune')
  })

  it('defaults release build configuration to Release even when xcode.configuration is Debug', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'typeferry-release-cfg-'))
    tempDirectories.push(root)

    await mkdir(path.join(root, 'ios/App/App/public'), { recursive: true })
    await mkdir(path.join(root, 'dist/ios-web'), { recursive: true })
    await writeFile(path.join(root, 'dist/ios-web/index.html'), '<html></html>')
    await writeFile(path.join(root, 'ios/App/App/public/index.html'), '<html></html>')
    await writeFile(
      path.join(root, 'ios/App/App/TypeFerryNative.swift'),
      Object.values(IOS_NATIVE_TEMPLATES).join('\n'),
    )

    const debugSimulatorConfig = resolveApplicationConfig(
      root,
      defineConfig({
        application: { id: 'com.example.app', name: 'Example App' },
        client: {
          targets: {
            ios: {
              runtime: 'capacitor',
              backend: { origin: 'https://example.com' },
              xcode: { configuration: 'Debug' },
            },
          },
        },
      }),
    )

    const prepared = await prepareIosRelease(
      debugSimulatorConfig,
      { skipBuild: true },
      { write: () => undefined },
    )
    expect(prepared.plan.xcode.configuration).toBe('Release')
  })

  it('rejects prepare-release when public web assets drift from dist/ios-web', async () => {
    const { root, config } = await createSampleIosWorkspace()
    await writeFile(
      path.join(root, 'ios/App/App/public/index.html'),
      '<html><body>stale</body></html>',
    )

    await expect(
      prepareIosRelease(config, { skipBuild: true }, { write: () => undefined }),
    ).rejects.toThrow(/does not match dist\/ios-web/u)
  })
})
