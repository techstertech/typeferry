import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import { chmod, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'

import { IOS_NATIVE_TEMPLATES } from '../native/templates/index'
import { runBuild } from './build'
import type { ResolvedApplicationConfig } from './config'
import { executeNativeCommand } from './native-command'
import {
  computeNextBuildNumber,
  DEFAULT_IOS_RELEASE_OUTPUT_DIR,
  type FileHashEntry,
  HOST_RUNNER_FILENAME,
  hashDirectoryFiles,
  type HostCommandRunner,
  type IosReleasePlan,
  type IosReleaseReceipt,
  RELEASE_PLAN_DIRNAME,
  RELEASE_PLAN_FILENAME,
  resolvePathInsideRoot,
  runHostArchive,
  runHostClean,
  runHostUpload,
  summarizeBundleHashes,
  validateReleasePlan,
} from './native-release-host'

const execute = promisify(execFile)
const CAPACITOR_PUBLIC_STUBS = new Set(['cordova.js', 'cordova_plugins.js'])
const DEFAULT_IOS_PUBLIC_DIR = 'ios/App/App/public'

export interface VerifyNativeBridgeOptions {
  readonly expectedTemplateContents?: string
}

export interface VerifyNativeBridgeResult {
  readonly bridgePath: string
  readonly bytes: number
}

/**
 * Verifies that `ios/App/App/TypeFerryNative.swift` matches the installed
 * TypeFerry native bridge templates byte-for-byte.
 */
export async function verifyNativeBridge(
  config: ResolvedApplicationConfig,
  options: VerifyNativeBridgeOptions = {},
): Promise<VerifyNativeBridgeResult> {
  if (!config.application || !config.client.targets.ios) {
    throw new Error('Configure application identity and client.targets.ios first')
  }

  const bridgePath = path.join(config.root, 'ios/App/App/TypeFerryNative.swift')
  let actual: string
  try {
    actual = await readFile(bridgePath, 'utf8')
  } catch {
    throw new Error(
      'Missing ios/App/App/TypeFerryNative.swift. Run "typeferry native add ios" or "typeferry native sync ios" first.',
    )
  }

  const expected =
    options.expectedTemplateContents ??
    Object.values(IOS_NATIVE_TEMPLATES).join('\n')

  if (actual !== expected) {
    throw new Error(
      'ios/App/App/TypeFerryNative.swift differs from the installed TypeFerry templates. Run "typeferry native sync ios" on macOS to reconcile.',
    )
  }

  return { bridgePath, bytes: Buffer.byteLength(actual, 'utf8') }
}

export interface PrepareIosReleaseOptions {
  readonly buildNumber?: string | undefined
  readonly outputDir?: string | undefined
  readonly skipBuild?: boolean | undefined
}

export interface PrepareIosReleaseDependencies {
  readonly build?: (config: ResolvedApplicationConfig) => Promise<void>
  readonly copyIos?: (config: ResolvedApplicationConfig) => Promise<void>
  readonly now?: () => Date
  readonly readGitCommit?: (root: string) => Promise<string | undefined>
  readonly hostRunnerSource?: () => Promise<string>
  readonly write?: (message: string) => void
}

export interface PrepareIosReleaseResult {
  readonly planPath: string
  readonly hostRunnerPath: string
  readonly plan: IosReleasePlan
}

/**
 * Builds and copies the iOS web bundle inside the configured workspace, verifies
 * native bridge and web asset parity, selects a monotonic build number, and writes
 * a portable repo-relative release plan alongside a zero-dependency macOS runner.
 */
export async function prepareIosRelease(
  config: ResolvedApplicationConfig,
  options: PrepareIosReleaseOptions = {},
  dependencies: PrepareIosReleaseDependencies = {},
): Promise<PrepareIosReleaseResult> {
  const ios = config.client.targets.ios
  const identity = config.application
  if (!ios || !identity) {
    throw new Error('Configure application identity and client.targets.ios first')
  }

  const write =
    dependencies.write ?? ((message: string) => process.stdout.write(`${message}\n`))
  await verifyNativeBridge(config)

  if (!options.skipBuild) {
    if (dependencies.build) {
      await dependencies.build(config)
    } else {
      await runBuild(config, 'ios')
    }
    if (dependencies.copyIos) {
      await dependencies.copyIos(config)
    } else {
      await runCapacitorCopyIos(config.root)
    }
  }

  const builtDir = path.join(config.root, config.paths.output, 'ios-web')
  const publicDir = path.join(config.root, DEFAULT_IOS_PUBLIC_DIR)
  await assertPublicAssetsMatchBuiltWeb(builtDir, publicDir)

  const publicHashes = await hashDirectoryFiles(publicDir)
  const webBundleSha256 = summarizeBundleHashes(publicHashes)

  const outputDir = options.outputDir ?? ios.release?.outputDir ?? DEFAULT_IOS_RELEASE_OUTPUT_DIR
  const resolvedOutputDir = resolvePathInsideRoot(config.root, outputDir, 'outputDir')
  await mkdir(resolvedOutputDir, { recursive: true })
  const existingEntries = await readdir(resolvedOutputDir)
  const buildNumber =
    options.buildNumber ??
    computeNextBuildNumber(existingEntries, dependencies.now?.())

  const xcode = ios.xcode
  const containerKind: 'project' | 'workspace' = xcode?.workspace ? 'workspace' : 'project'
  const containerPath = toPosixRelativePath(
    config.root,
    resolvePathInsideRoot(
      config.root,
      xcode?.workspace ?? xcode?.project ?? 'ios/App/App.xcodeproj',
      containerKind === 'workspace' ? 'xcode.workspace' : 'xcode.project',
    ),
  )

  const release = ios.release
  const validateRelative = (value: string | undefined, label: string): string | undefined => {
    if (value === undefined) return undefined
    return toPosixRelativePath(
      config.root,
      resolvePathInsideRoot(config.root, value, label),
    )
  }

  const sourcePackagesDir = validateRelative(release?.sourcePackagesDir, 'release.sourcePackagesDir')
  const exportOptionsPlist = validateRelative(release?.exportOptionsPlist, 'release.exportOptionsPlist')
  const uploadOptionsPlist = validateRelative(release?.uploadOptionsPlist, 'release.uploadOptionsPlist')
  const gitCommit = dependencies.readGitCommit
    ? await dependencies.readGitCommit(config.root)
    : await readHeadGitCommit(config.root)

  const plan: IosReleasePlan = {
    schemaVersion: 1,
    appId: identity.id,
    appName: identity.name,
    buildNumber,
    xcode: {
      containerKind,
      containerPath,
      scheme: xcode?.scheme ?? 'App',
      configuration: release?.configuration ?? 'Release',
    },
    outputDir: toPosixRelativePath(config.root, resolvedOutputDir),
    ...(sourcePackagesDir ? { sourcePackagesDir } : {}),
    ...(exportOptionsPlist ? { exportOptionsPlist } : {}),
    ...(uploadOptionsPlist ? { uploadOptionsPlist } : {}),
    ...(release?.teamId ? { teamId: release.teamId } : {}),
    ...(release?.nonExemptEncryption !== undefined
      ? { nonExemptEncryption: release.nonExemptEncryption }
      : {}),
    ...(release?.entitlements ? { entitlements: release.entitlements } : {}),
    publicAssetDir: DEFAULT_IOS_PUBLIC_DIR,
    assetCount: publicHashes.length,
    webBundleSha256,
    ...(gitCommit ? { gitCommit } : {}),
    preparedAt: (dependencies.now?.() ?? new Date()).toISOString(),
  }

  const metadataDir = path.join(resolvedOutputDir, RELEASE_PLAN_DIRNAME)
  await mkdir(metadataDir, { recursive: true })
  const planPath = path.join(metadataDir, RELEASE_PLAN_FILENAME)
  const hostRunnerPath = path.join(metadataDir, HOST_RUNNER_FILENAME)

  const hostRunnerContents = dependencies.hostRunnerSource
    ? await dependencies.hostRunnerSource()
    : await loadStandaloneHostRunnerSource()

  await writeFile(planPath, `${JSON.stringify(plan, null, 2)}\n`, 'utf8')
  await writeFile(hostRunnerPath, hostRunnerContents, 'utf8')
  await chmod(hostRunnerPath, 0o755)

  write(
    `Prepared iOS release ${identity.id} build ${buildNumber} (${publicHashes.length} assets).`,
  )
  write(`Run on macOS: node ${toPosixRelativePath(config.root, hostRunnerPath)} archive`)
  return { planPath, hostRunnerPath, plan }
}

export interface RunIosReleaseOptions extends PrepareIosReleaseOptions {
  readonly xcodebuildArguments?: readonly string[] | undefined
  readonly hostRun?: HostCommandRunner | undefined
  readonly platform?: NodeJS.Platform | undefined
}

/**
 * Prepares and executes the signed macOS archive and IPA verification pipeline
 * when running directly on macOS. Never uploads to TestFlight.
 */
export async function runIosRelease(
  config: ResolvedApplicationConfig,
  options: RunIosReleaseOptions = {},
  dependencies: PrepareIosReleaseDependencies = {},
): Promise<{ readonly releaseDir: string; readonly receipt: IosReleaseReceipt }> {
  const prepared = await prepareIosRelease(config, options, dependencies)
  return runHostArchive({
    plan: prepared.plan,
    repoRoot: config.root,
    xcodebuildArguments: options.xcodebuildArguments,
    run: options.hostRun,
    platform: options.platform,
    write: dependencies.write,
  })
}

export interface RunIosUploadOptions {
  readonly releaseDir?: string | undefined
  readonly outputDir?: string | undefined
  readonly force?: boolean | undefined
  readonly xcodebuildArguments?: readonly string[] | undefined
  readonly hostRun?: HostCommandRunner | undefined
  readonly platform?: NodeJS.Platform | undefined
  readonly write?: ((message: string) => void) | undefined
}

/**
 * Explicitly uploads an archived iOS release using the saved `release-plan.json`.
 */
export async function runIosUpload(
  config: ResolvedApplicationConfig,
  options: RunIosUploadOptions = {},
): Promise<IosReleaseReceipt> {
  const ios = config.client.targets.ios
  if (!ios || !config.application) {
    throw new Error('Configure application identity and client.targets.ios first')
  }
  const outputDir = options.outputDir ?? ios.release?.outputDir ?? DEFAULT_IOS_RELEASE_OUTPUT_DIR
  const resolvedOutputDir = resolvePathInsideRoot(config.root, outputDir, 'outputDir')
  const planPath = path.join(resolvedOutputDir, RELEASE_PLAN_DIRNAME, RELEASE_PLAN_FILENAME)

  let rawPlan: unknown
  try {
    rawPlan = JSON.parse(await readFile(planPath, 'utf8'))
  } catch {
    throw new Error(
      `Missing ${toPosixRelativePath(config.root, planPath)}. Run "typeferry native prepare-release ios" first.`,
    )
  }
  const plan = validateReleasePlan(rawPlan)

  return runHostUpload({
    plan,
    repoRoot: config.root,
    releaseDir: options.releaseDir,
    force: options.force,
    xcodebuildArguments: options.xcodebuildArguments,
    run: options.hostRun,
    platform: options.platform,
    write: options.write,
  })
}

export interface RunIosCleanReleasesOptions {
  readonly keep: number
  readonly outputDir?: string | undefined
  readonly dryRun?: boolean | undefined
  readonly write?: ((message: string) => void) | undefined
}

/**
 * Prunes heavy archive/export/upload directories older than `--keep N` while
 * preserving receipts, logs, and hash manifests.
 */
export async function runIosCleanReleases(
  config: ResolvedApplicationConfig,
  options: RunIosCleanReleasesOptions,
) {
  const ios = config.client.targets.ios
  if (!ios) {
    throw new Error('Configure client.targets.ios first')
  }
  const outputDir = options.outputDir ?? ios.release?.outputDir ?? DEFAULT_IOS_RELEASE_OUTPUT_DIR
  const resolvedOutputDir = resolvePathInsideRoot(config.root, outputDir, 'outputDir')
  return runHostClean({
    outputDir: resolvedOutputDir,
    keep: options.keep,
    dryRun: options.dryRun,
    write: options.write,
  })
}

async function runCapacitorCopyIos(root: string): Promise<void> {
  const require = createRequire(path.join(root, 'package.json'))
  let cli: string
  try {
    cli = require.resolve('@capacitor/cli/bin/capacitor')
  } catch {
    throw new Error('Install @capacitor/cli in the application before running prepare-release ios')
  }
  await executeNativeCommand(process.execPath, [cli, 'copy', 'ios'], {
    cwd: root,
    stream: true,
  })
}

async function assertPublicAssetsMatchBuiltWeb(
  builtDir: string,
  publicDir: string,
): Promise<void> {
  const builtIndex = path.join(builtDir, 'index.html')
  const publicIndex = path.join(publicDir, 'index.html')
  try {
    await readFile(builtIndex)
    await readFile(publicIndex)
  } catch {
    throw new Error(
      'Missing dist/ios-web/index.html or ios/App/App/public/index.html after iOS build and copy.',
    )
  }

  const builtEntries = await hashDirectoryFiles(builtDir)
  const publicEntries = await hashDirectoryFiles(publicDir, {
    ignoreTopLevel: CAPACITOR_PUBLIC_STUBS,
  })

  const serialize = (entries: readonly FileHashEntry[]): string =>
    entries.map(entry => `${entry.sha256}  ${entry.path}`).join('\n')

  if (serialize(builtEntries) !== serialize(publicEntries)) {
    throw new Error(
      'ios/App/App/public does not match dist/ios-web. Run "typeferry native prepare-release ios" without --skip-build.',
    )
  }
}

async function readHeadGitCommit(root: string): Promise<string | undefined> {
  try {
    const result = await execute('git', ['rev-parse', 'HEAD'], { cwd: root })
    const commit = result.stdout.trim()
    return commit.length > 0 ? commit : undefined
  } catch {
    return undefined
  }
}

async function loadStandaloneHostRunnerSource(): Promise<string> {
  const isSourceModule = path.extname(import.meta.filename) === '.ts'
  let body: string
  if (isSourceModule) {
    const tsPath = path.join(import.meta.dirname, 'native-release-host.ts')
    const tsSource = await readFile(tsPath, 'utf8')
    const { transform } = await import('esbuild')
    const transformed = await transform(tsSource, {
      loader: 'ts',
      format: 'esm',
    })
    body = transformed.code
  } else {
    const jsPath = path.join(import.meta.dirname, 'native-release-host.js')
    body = await readFile(jsPath, 'utf8')
  }
  return body.startsWith('#!') ? body : `#!/usr/bin/env node\n${body}`
}

function toPosixRelativePath(from: string, to: string): string {
  return path.relative(from, to).split(path.sep).join('/')
}
