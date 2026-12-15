import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  computeNextBuildNumber,
  executeHostCommand,
  formatHashManifest,
  hashDirectoryFiles,
  type HostCommandRunner,
  type IosReleasePlan,
  parseCodesignInfo,
  parseEntitlementsXml,
  RELEASE_PLAN_DIRNAME,
  resolveRepoRootFromPlanPath,
  runHostArchive,
  runHostClean,
  resolvePathInsideRoot,
  runHostUpload,
  summarizeBundleHashes,
} from './native-release-host'

const tempDirectories: string[] = []

afterEach(async () => {
  await Promise.all(
    tempDirectories.splice(0).map(dir => rm(dir, { recursive: true, force: true })),
  )
})

async function createTempRepo(): Promise<{
  readonly repoRoot: string
  readonly plan: IosReleasePlan
}> {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), 'typeferry-release-host-'))
  tempDirectories.push(repoRoot)

  const publicDir = path.join(repoRoot, 'ios/App/App/public')
  await mkdir(path.join(publicDir, 'assets'), { recursive: true })
  await writeFile(path.join(publicDir, 'index.html'), '<html><body>app</body></html>')
  await writeFile(path.join(publicDir, 'assets/index.js'), 'console.log("ok")')

  await mkdir(path.join(repoRoot, 'ios/App/App.xcodeproj'), { recursive: true })
  await writeFile(path.join(repoRoot, 'ios/export-options.plist'), '<plist/>')
  await writeFile(path.join(repoRoot, 'ios/upload-options.plist'), '<plist/>')

  const hashes = await hashDirectoryFiles(publicDir)
  const plan: IosReleasePlan = {
    schemaVersion: 1,
    appId: 'com.example.app',
    appName: 'Example',
    buildNumber: '2026121001',
    xcode: {
      containerKind: 'project',
      containerPath: 'ios/App/App.xcodeproj',
      scheme: 'App',
      configuration: 'Release',
    },
    outputDir: 'ios/App/output',
    exportOptionsPlist: 'ios/export-options.plist',
    uploadOptionsPlist: 'ios/upload-options.plist',
    teamId: 'ABCDE12345',
    nonExemptEncryption: false,
    entitlements: {
      getTaskAllow: false,
      betaReportsActive: true,
      associatedDomains: ['webcredentials:example.com'],
    },
    publicAssetDir: 'ios/App/App/public',
    assetCount: hashes.length,
    webBundleSha256: summarizeBundleHashes(hashes),
    gitCommit: '0123456789abcdef',
    preparedAt: '2026-12-10T10:00:00.000Z',
  }

  return { repoRoot, plan }
}

describe('native release host zero-dependency contract', () => {
  it('imports only Node built-in modules', async () => {
    const source = await readFile(
      path.join(import.meta.dirname, 'native-release-host.ts'),
      'utf8',
    )
    const imports = [...source.matchAll(/^\s*import\s+[\s\S]*?\s+from\s+['"]([^'"]+)['"]/gmu)]
      .map(match => match[1])
      .filter((specifier): specifier is string => specifier !== undefined)

    expect(imports.length).toBeGreaterThan(0)
    expect(imports.every(specifier => specifier.startsWith('node:'))).toBe(true)
  })
})

describe('iOS release host helpers', () => {
  it('computes monotonically increasing YYYYMMDDNN build numbers', () => {
    const fixedDate = new Date(2026, 11, 10, 9, 0, 0)
    expect(computeNextBuildNumber([], fixedDate)).toBe('2026121001')
    expect(
      computeNextBuildNumber(
        ['Release-1.0-2026121001', 'App-1.0-22.xcarchive', 'random-dir'],
        fixedDate,
      ),
    ).toBe('2026121002')
    expect(
      computeNextBuildNumber(['Release-1.0-2026121099'], fixedDate),
    ).toBe('2026121100')
  })

  it('parses codesign identifiers and XML entitlements cleanly', () => {
    const info = parseCodesignInfo(
      'Identifier=com.example.app\nFormat=app bundle\nTeamIdentifier=ABCDE12345\n',
    )
    expect(info).toEqual({
      identifier: 'com.example.app',
      teamIdentifier: 'ABCDE12345',
    })

    const entitlements = parseEntitlementsXml(`<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>aps-environment</key><string>production</string>
  <key>com.apple.developer.kernel.extended-virtual-addressing</key><integer>1</integer>
  <key>empty-array</key><array/>
  <key>empty-dict</key><dict/>
  <key>binary-blob</key><data>AAAA</data>
  <key>application-identifier</key><string>ABCDE12345.com.example.app</string>
  <key>beta-reports-active</key><true/>
  <key>com.apple.developer.associated-domains</key><array><string>webcredentials:example.com</string></array>
  <key>com.apple.developer.team-identifier</key><string>ABCDE12345</string>
  <key>get-task-allow</key><false/>
</dict></plist>`)
    expect(entitlements).toEqual({
      applicationIdentifier: 'ABCDE12345.com.example.app',
      teamIdentifier: 'ABCDE12345',
      getTaskAllow: false,
      betaReportsActive: true,
      associatedDomains: ['webcredentials:example.com'],
    })
  })

  it('streams executeHostCommand logs directly to disk', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'typeferry-log-stream-'))
    tempDirectories.push(dir)
    const logFilePath = path.join(dir, 'nested/command.log')

    const result = await executeHostCommand(
      process.execPath,
      ['-e', 'process.stdout.write("hello-out\\n"); process.stderr.write("hello-err\\n")'],
      { logFilePath },
    )

    expect(result.stdout).toBe('hello-out\n')
    expect(result.stderr).toBe('hello-err\n')
    const saved = await readFile(logFilePath, 'utf8')
    expect(saved).toContain('hello-out\n')
    expect(saved).toContain('hello-err\n')
  })

  it('resolves repo root from outputDir plan paths portably', () => {
    const root = resolveRepoRootFromPlanPath(
      '/Users/tester/app/ios/App/output/.typeferry-release/release-plan.json',
      'ios/App/output',
    )
    expect(root).toBe('/Users/tester/app')
  })
})

describe('runHostArchive', () => {
  it('archives, verifies plist/codesign/assets/entitlements, writes receipt, and cleans DerivedData', async () => {
    const { repoRoot, plan } = await createTempRepo()
    const calls: { executable: string; args: readonly string[] }[] = []
    let observedDerivedDataPath: string | undefined

    const run = createMockHostRunner({
      repoRoot,
      onCall: (executable, args) => {
        calls.push({ executable, args })
        const derivedIdx = args.indexOf('-derivedDataPath')
        if (derivedIdx !== -1) observedDerivedDataPath = args[derivedIdx + 1]
      },
    })

    const { releaseDir, receipt } = await runHostArchive({
      plan,
      repoRoot,
      run,
      platform: 'darwin',
      xcodebuildArguments: ['-authenticationKeyID', 'KEY123'],
      write: () => undefined,
    })

    expect(path.basename(releaseDir)).toBe('Release-1.0-2026121001')
    expect(receipt.marketingVersion).toBe('1.0')
    expect(receipt.buildNumber).toBe('2026121001')
    expect(receipt.teamId).toBe('ABCDE12345')
    expect(receipt.assetCount).toBe(2)
    expect(receipt.ipaPath).toBe(
      'ios/App/output/Release-1.0-2026121001/Export/Example.ipa',
    )
    expect(receipt.entitlements).toEqual({
      applicationIdentifier: 'ABCDE12345.com.example.app',
      teamIdentifier: 'ABCDE12345',
      getTaskAllow: false,
      betaReportsActive: true,
      associatedDomains: ['webcredentials:example.com'],
    })

    expect(observedDerivedDataPath).toBeTruthy()
    await expect(stat(observedDerivedDataPath!)).rejects.toThrow()

    const archiveCall = calls.find(
      call => call.executable === 'xcodebuild' && call.args.includes('archive'),
    )
    expect(archiveCall?.args).toContain('-authenticationKeyID')
    expect(archiveCall?.args).toContain('CURRENT_PROJECT_VERSION=2026121001')

    const savedReceipt = JSON.parse(
      await readFile(path.join(releaseDir, 'receipt.json'), 'utf8'),
    ) as typeof receipt
    expect(savedReceipt.ipaSha256).toBe(receipt.ipaSha256)
  })

  it('rejects non-macOS hosts and Team ID mismatches while cleaning DerivedData', async () => {
    const { repoRoot, plan } = await createTempRepo()

    await expect(
      runHostArchive({ plan, repoRoot, platform: 'linux', write: () => undefined }),
    ).rejects.toThrow(/requires macOS/u)

    let derivedDataPath: string | undefined
    const run = createMockHostRunner({
      repoRoot,
      teamId: 'WRONGT1234',
      onCall: (_executable, args) => {
        const idx = args.indexOf('-derivedDataPath')
        if (idx !== -1) derivedDataPath = args[idx + 1]
      },
    })

    await expect(
      runHostArchive({ plan, repoRoot, run, platform: 'darwin', write: () => undefined }),
    ).rejects.toThrow(/TeamIdentifier mismatch/u)

    expect(derivedDataPath).toBeTruthy()
    await expect(stat(derivedDataPath!)).rejects.toThrow()
    // Failed archive removes incomplete releaseDir and saves logs to last-failure.
    await expect(
      stat(path.join(repoRoot, plan.outputDir, 'Release-1.0-2026121001')),
    ).rejects.toThrow()
    await expect(
      readFile(
        path.join(repoRoot, plan.outputDir, RELEASE_PLAN_DIRNAME, 'last-failure/archive.log'),
        'utf8',
      ),
    ).resolves.toContain('ARCHIVE SUCCEEDED')
  })

  it('preserves explicit plan buildNumber when uncontested and increments only on conflict', async () => {
    const { repoRoot, plan } = await createTempRepo()
    await mkdir(path.join(repoRoot, plan.outputDir, 'Release-1.0-2026129905'), {
      recursive: true,
    })

    const run = createMockHostRunner({ repoRoot })
    const first = await runHostArchive({
      plan: { ...plan, buildNumber: '2026121003' },
      repoRoot,
      run,
      platform: 'darwin',
      write: () => undefined,
    })
    expect(first.receipt.buildNumber).toBe('2026121003')

    const second = await runHostArchive({
      plan: { ...plan, buildNumber: '2026121003' },
      repoRoot,
      run,
      platform: 'darwin',
      write: () => undefined,
    })
    expect(second.receipt.buildNumber).toBe('2026129906')
  })

  it('rejects missing associated domain entitlements in exported IPA', async () => {
    const { repoRoot, plan } = await createTempRepo()
    const run = createMockHostRunner({
      repoRoot,
      associatedDomains: ['webcredentials:other.example'],
    })

    await expect(
      runHostArchive({ plan, repoRoot, run, platform: 'darwin', write: () => undefined }),
    ).rejects.toThrow(/associated domain/u)
  })
})

describe('runHostUpload and runHostClean', () => {
  it('uploads explicitly, verifies post-upload hash parity, and refuses duplicate upload without --force', async () => {
    const { repoRoot, plan } = await createTempRepo()
    const run = createMockHostRunner({ repoRoot })

    const { releaseDir } = await runHostArchive({
      plan,
      repoRoot,
      run,
      platform: 'darwin',
      write: () => undefined,
    })

    const uploaded = await runHostUpload({
      plan,
      repoRoot,
      run,
      platform: 'darwin',
      xcodebuildArguments: ['-authenticationKeyID', 'KEY123'],
      write: () => undefined,
    })

    expect(uploaded.upload?.succeeded).toBe(true)
    expect(uploaded.upload?.processingReported).toBe(true)

    await expect(
      runHostUpload({
        plan,
        repoRoot,
        releaseDir: `ios/App/output/${path.basename(releaseDir)}`,
        run,
        platform: 'darwin',
        write: () => undefined,
      }),
    ).rejects.toThrow(/already uploaded/u)

    const forced = await runHostUpload({
      plan,
      repoRoot,
      force: true,
      run,
      platform: 'darwin',
      write: () => undefined,
    })
    expect(forced.upload?.succeeded).toBe(true)

    const releaseRelative = `ios/App/output/${path.basename(releaseDir)}`
    await writeFile(
      path.join(releaseDir, 'receipt.json'),
      JSON.stringify({
        schemaVersion: 1,
        appId: 'com.example.app',
        marketingVersion: '1.0',
        buildNumber: '2026121001',
        preparedAt: '2026-12-10T10:00:00.000Z',
        archivedAt: '2026-12-10T10:01:00.000Z',
        archivePath: `${releaseRelative}/App.xcarchive`,
        appBundleName: '../Evil.app',
        assetCount: 2,
        webBundleSha256: plan.webBundleSha256,
      }),
    )
    await expect(
      runHostUpload({
        plan,
        repoRoot,
        releaseDir: releaseRelative,
        run,
        platform: 'darwin',
        write: () => undefined,
      }),
    ).rejects.toThrow(/Invalid receipt appBundleName/u)
  })

  it('prunes heavy subdirectories from older releases while ignoring broken symlinks and keeping receipts', async () => {
    const { repoRoot, plan } = await createTempRepo()
    const outputDir = path.join(repoRoot, plan.outputDir)

    for (const build of ['2026121001', '2026121002', '2026121003']) {
      const dir = path.join(outputDir, `Release-1.0-${build}`)
      await mkdir(path.join(dir, 'App.xcarchive/Products'), { recursive: true })
      await mkdir(path.join(dir, 'Export'), { recursive: true })
      await writeFile(path.join(dir, 'App.xcarchive/Products/bin'), 'x'.repeat(2048))
      await writeFile(path.join(dir, 'Export/Example.ipa'), 'y'.repeat(1024))
      await writeFile(path.join(dir, 'receipt.json'), '{"ok":true}\n')
      await writeFile(path.join(dir, 'archive.log'), 'log\n')
    }
    await symlink(
      '/nonexistent/framework-target',
      path.join(outputDir, 'Release-1.0-2026121001/App.xcarchive/BrokenLink'),
    )

    const dryRunResult = await runHostClean({
      outputDir,
      keep: 1,
      dryRun: true,
      write: () => undefined,
    })
    expect(dryRunResult.kept).toEqual(['Release-1.0-2026121003'])
    expect(dryRunResult.pruned).toEqual([
      'Release-1.0-2026121002',
      'Release-1.0-2026121001',
    ])
    expect(dryRunResult.reclaimedBytes).toBe(2 * (2048 + 1024))
    await expect(
      stat(path.join(outputDir, 'Release-1.0-2026121001/App.xcarchive')),
    ).resolves.toBeDefined()

    const actualClean = await runHostClean({
      outputDir,
      keep: 2,
      dryRun: false,
      write: () => undefined,
    })
    expect(actualClean.kept).toEqual([
      'Release-1.0-2026121003',
      'Release-1.0-2026121002',
    ])
    expect(actualClean.pruned).toEqual(['Release-1.0-2026121001'])
    await expect(
      stat(path.join(outputDir, 'Release-1.0-2026121001/App.xcarchive')),
    ).rejects.toThrow()
    await expect(
      stat(path.join(outputDir, 'Release-1.0-2026121001/receipt.json')),
    ).resolves.toBeDefined()
    await expect(
      stat(path.join(outputDir, 'Release-1.0-2026121001/archive.log')),
    ).resolves.toBeDefined()
  })

  it('rejects null bytes in resolvePathInsideRoot and symlinked heavy subdirectories in runHostClean', async () => {
    const { repoRoot } = await createTempRepo()
    expect(() => resolvePathInsideRoot(repoRoot, 'bad\0path', 'outputDir')).toThrow(
      'null byte',
    )

    const outputDir = path.join(repoRoot, 'ios/App/output')
    const outsideDir = path.join(repoRoot, 'outside-secret')
    await mkdir(outsideDir, { recursive: true })
    await writeFile(path.join(outsideDir, 'keep.txt'), 'secret')

    await mkdir(path.join(outputDir, 'Release-1.0-100/App.xcarchive'), {
      recursive: true,
    })
    await mkdir(path.join(outputDir, 'Release-1.0-101'), { recursive: true })
    await symlink(
      outsideDir,
      path.join(outputDir, 'Release-1.0-100/Export'),
      'dir',
    )

    await expect(runHostClean({ outputDir, keep: 1 })).rejects.toThrow(
      'symbolic link',
    )
    await expect(readFile(path.join(outsideDir, 'keep.txt'), 'utf8')).resolves.toBe(
      'secret',
    )
  })
})

function createMockHostRunner(options: {
  readonly repoRoot: string
  readonly teamId?: string
  readonly associatedDomains?: readonly string[]
  readonly onCall?: (executable: string, args: readonly string[]) => void
}): HostCommandRunner {
  const teamId = options.teamId ?? 'ABCDE12345'
  const associatedDomains = options.associatedDomains ?? ['webcredentials:example.com']
  let archivedBuildNumber = '2026121001'

  return vi.fn<HostCommandRunner>(async (executable, args, cmdOptions) => {
    options.onCall?.(executable, args)

    if (executable === 'xcodebuild' && args.includes('-showBuildSettings')) {
      return {
        stdout: JSON.stringify([
          {
            buildSettings: {
              PRODUCT_BUNDLE_IDENTIFIER: 'com.example.app',
              WRAPPER_EXTENSION: 'app',
              MARKETING_VERSION: '1.0',
            },
          },
        ]),
        stderr: '',
      }
    }

    if (executable === 'xcodebuild' && args.includes('archive')) {
      const buildArg = args.find(arg => arg.startsWith('CURRENT_PROJECT_VERSION='))
      if (buildArg) {
        archivedBuildNumber = buildArg.slice('CURRENT_PROJECT_VERSION='.length)
      }
      const archivePath = args[args.indexOf('-archivePath') + 1]!
      const derivedPath = args[args.indexOf('-derivedDataPath') + 1]!
      await mkdir(derivedPath, { recursive: true })
      const appPath = path.join(archivePath, 'Products', 'Applications', 'Example.app')
      await mkdir(path.join(appPath, 'public', 'assets'), { recursive: true })
      await writeFile(path.join(appPath, 'Info.plist'), '<plist/>')
      await writeFile(path.join(appPath, 'Example'), 'binary')
      await writeFile(path.join(appPath, 'public/index.html'), '<html><body>app</body></html>')
      await writeFile(path.join(appPath, 'public/assets/index.js'), 'console.log("ok")')
      if (cmdOptions?.logFilePath) {
        await writeFile(cmdOptions.logFilePath, '** ARCHIVE SUCCEEDED **\n')
      }
      return { stdout: '** ARCHIVE SUCCEEDED **\n', stderr: '' }
    }

    if (executable === 'xcodebuild' && args.includes('-exportArchive')) {
      const exportPath = args[args.indexOf('-exportPath') + 1]!
      const plistPath = args[args.indexOf('-exportOptionsPlist') + 1]!
      await mkdir(exportPath, { recursive: true })
      if (plistPath.endsWith('upload-options.plist')) {
        const log = 'Progress 100%: Uploaded package is processing.\nUpload succeeded.\n** EXPORT SUCCEEDED **\n'
        if (cmdOptions?.logFilePath) await writeFile(cmdOptions.logFilePath, log)
        return { stdout: log, stderr: '' }
      }
      const ipaBytes = Buffer.from(`mock-ipa:${createHash('sha256').update(exportPath).digest('hex')}`)
      await writeFile(path.join(exportPath, 'Example.ipa'), ipaBytes)
      if (cmdOptions?.logFilePath) {
        await writeFile(cmdOptions.logFilePath, '** EXPORT SUCCEEDED **\n')
      }
      return { stdout: '** EXPORT SUCCEEDED **\n', stderr: '' }
    }

    if (executable === '/usr/libexec/PlistBuddy') {
      const cmd = args[1] ?? ''
      if (cmd.includes('CFBundleIdentifier')) return { stdout: 'com.example.app\n', stderr: '' }
      if (cmd.includes('CFBundleShortVersionString')) return { stdout: '1.0\n', stderr: '' }
      if (cmd.includes('CFBundleVersion')) return { stdout: `${archivedBuildNumber}\n`, stderr: '' }
      if (cmd.includes('ITSAppUsesNonExemptEncryption')) return { stdout: 'false\n', stderr: '' }
    }

    if (executable === 'codesign' && args.includes('-dv')) {
      return {
        stdout: '',
        stderr: `Identifier=com.example.app\nTeamIdentifier=${teamId}\n`,
      }
    }

    if (executable === 'codesign' && args.includes('--verify')) {
      return { stdout: '', stderr: '' }
    }

    if (executable === 'codesign' && args.includes('--entitlements')) {
      const domainXml = associatedDomains.map(d => `<string>${d}</string>`).join('')
      return {
        stdout: `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>application-identifier</key><string>${teamId}.com.example.app</string><key>beta-reports-active</key><true/><key>com.apple.developer.associated-domains</key><array>${domainXml}</array><key>com.apple.developer.team-identifier</key><string>${teamId}</string><key>get-task-allow</key><false/></dict></plist>`,
        stderr: '',
      }
    }

    if (executable === 'unzip') {
      const dest = args[args.indexOf('-d') + 1]!
      const appPath = path.join(dest, 'Payload', 'Example.app')
      await mkdir(appPath, { recursive: true })
      await writeFile(path.join(appPath, 'Info.plist'), '<plist/>')
      return { stdout: '', stderr: '' }
    }

    return { stdout: '', stderr: '' }
  })
}

export { formatHashManifest }
