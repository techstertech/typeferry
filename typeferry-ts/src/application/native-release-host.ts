import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createWriteStream, realpathSync } from 'node:fs'
import {
  access,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const IOS_RELEASE_PLAN_SCHEMA_VERSION = 1
export const DEFAULT_IOS_RELEASE_OUTPUT_DIR = 'ios/App/output'
export const DEFAULT_CLEAN_KEEP_COUNT = 5
export const RELEASE_PLAN_DIRNAME = '.typeferry-release'
export const RELEASE_PLAN_FILENAME = 'release-plan.json'
export const HOST_RUNNER_FILENAME = 'ios-release-host.mjs'
export const LATEST_RECEIPT_FILENAME = 'latest.json'

const CAPTURE_LIMIT_BYTES = 8 * 1024 * 1024
const DIAGNOSTIC_TAIL_BYTES = 16 * 1024
const DEFAULT_QUERY_TIMEOUT_MS = 120_000
const POSITIVE_INTEGER_PATTERN = /^[1-9][0-9]*$/u
const BUILD_DIR_PATTERN = /^(?:Release-.+-|App-.+-)(\d+)(?:\.xcarchive)?$/u
const HEAVY_RELEASE_SUBDIRECTORIES = ['App.xcarchive', 'Export', 'Upload'] as const

export interface HostCommandOptions {
  readonly cwd?: string
  readonly timeoutMs?: number
  readonly stream?: boolean
  readonly logFilePath?: string
  readonly signal?: AbortSignal
}

export interface HostCommandOutput {
  readonly stdout: string
  readonly stderr: string
}

export type HostCommandRunner = (
  executable: string,
  arguments_: readonly string[],
  options?: HostCommandOptions,
) => Promise<HostCommandOutput>

export interface IosReleasePlan {
  readonly schemaVersion: 1
  readonly appId: string
  readonly appName: string
  readonly buildNumber: string
  readonly xcode: {
    readonly containerKind: 'project' | 'workspace'
    readonly containerPath: string
    readonly scheme: string
    readonly configuration: string
  }
  readonly outputDir: string
  readonly sourcePackagesDir?: string
  readonly exportOptionsPlist?: string
  readonly uploadOptionsPlist?: string
  readonly teamId?: string
  readonly nonExemptEncryption?: boolean
  readonly entitlements?: {
    readonly getTaskAllow?: boolean | undefined
    readonly betaReportsActive?: boolean | undefined
    readonly associatedDomains?: readonly string[] | undefined
  } | undefined
  readonly publicAssetDir: string
  readonly assetCount: number
  readonly webBundleSha256: string
  readonly gitCommit?: string
  readonly preparedAt: string
}

export interface ParsedEntitlements {
  readonly applicationIdentifier?: string
  readonly teamIdentifier?: string
  readonly getTaskAllow?: boolean
  readonly betaReportsActive?: boolean
  readonly associatedDomains: readonly string[]
}

export interface IosReleaseReceipt {
  readonly schemaVersion: 1
  readonly appId: string
  readonly marketingVersion: string
  readonly buildNumber: string
  readonly gitCommit?: string
  readonly preparedAt: string
  readonly archivedAt: string
  readonly archivePath: string
  readonly appBundleName: string
  readonly teamId?: string
  readonly nonExemptEncryption?: boolean
  readonly assetCount: number
  readonly webBundleSha256: string
  readonly ipaPath?: string
  readonly ipaSha256?: string
  readonly entitlements?: ParsedEntitlements
  readonly upload?: {
    readonly uploadedAt: string
    readonly succeeded: boolean
    readonly processingReported: boolean
  }
}

export interface FileHashEntry {
  readonly path: string
  readonly sha256: string
}

export interface CleanReleasesResult {
  readonly kept: readonly string[]
  readonly pruned: readonly string[]
  readonly reclaimedBytes: number
}

/**
 * Executes an Apple CLI or archive command directly without a shell while
 * optionally persisting full output logs and retaining bounded diagnostics.
 */
export const executeHostCommand: HostCommandRunner = async (
  executable,
  arguments_,
  options = {},
) => {
  if (options.signal?.aborted) {
    throw new Error(`Command aborted: ${executable}`)
  }

  if (options.logFilePath) {
    await mkdir(path.dirname(options.logFilePath), { recursive: true })
  }

  return new Promise((resolve, reject) => {
    const child = spawn(executable, [...arguments_], {
      cwd: options.cwd,
      shell: false,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const logStream = options.logFilePath
      ? createWriteStream(options.logFilePath, { flags: 'w', encoding: 'utf8' })
      : undefined
    let stdout = ''
    let stderr = ''
    let totalBytes = 0
    let settled = false
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined
    let killHandle: ReturnType<typeof setTimeout> | undefined

    const sendSignal = (signal: NodeJS.Signals): void => {
      if (!child.pid) return
      try {
        if (process.platform === 'win32') child.kill(signal)
        else process.kill(-child.pid, signal)
      } catch {
        // Child may already have terminated.
      }
    }

    const closeLogStream = async (): Promise<void> => {
      if (!logStream) return
      await new Promise<void>(resolveStream => {
        logStream.end(() => resolveStream())
      })
    }

    const abortRun = (error: Error, signal: NodeJS.Signals = 'SIGTERM'): void => {
      if (settled) return
      settled = true
      sendSignal(signal)
      killHandle = setTimeout(() => sendSignal('SIGKILL'), 2_000)
      killHandle.unref()
      cleanupListeners()
      logStream?.destroy()
      reject(error)
    }

    const onInterrupt = (): void => {
      abortRun(new Error(`Interrupted: ${executable}`), 'SIGINT')
    }

    const cleanupListeners = (): void => {
      clearTimeout(timeoutHandle)
      clearTimeout(killHandle)
      process.removeListener('SIGINT', onInterrupt)
      process.removeListener('SIGTERM', onInterrupt)
      options.signal?.removeEventListener('abort', onInterrupt)
    }

    const consume = (channel: 'stdout' | 'stderr', chunk: string): void => {
      logStream?.write(chunk)
      if (options.stream) {
        if (channel === 'stdout') process.stdout.write(chunk)
        else process.stderr.write(chunk)
      } else {
        totalBytes += Buffer.byteLength(chunk)
        if (totalBytes > CAPTURE_LIMIT_BYTES) {
          abortRun(
            new Error(`${executable} output exceeded ${CAPTURE_LIMIT_BYTES} bytes`),
          )
          return
        }
      }
      const limit = options.stream ? DIAGNOSTIC_TAIL_BYTES : CAPTURE_LIMIT_BYTES
      if (channel === 'stdout') stdout = (stdout + chunk).slice(-limit)
      else stderr = (stderr + chunk).slice(-limit)
    }

    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => consume('stdout', chunk))
    child.stderr.on('data', (chunk: string) => consume('stderr', chunk))
    logStream?.on('error', error => {
      abortRun(new Error(`Unable to write log file: ${error.message}`))
    })

    process.on('SIGINT', onInterrupt)
    process.on('SIGTERM', onInterrupt)
    options.signal?.addEventListener('abort', onInterrupt, { once: true })

    const timeoutMs =
      options.timeoutMs ?? (options.stream ? undefined : DEFAULT_QUERY_TIMEOUT_MS)
    if (timeoutMs !== undefined) {
      timeoutHandle = setTimeout(() => {
        abortRun(new Error(`${executable} timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      timeoutHandle.unref()
    }

    child.once('error', error => {
      if (settled) return
      settled = true
      cleanupListeners()
      logStream?.destroy()
      reject(new Error(`Unable to execute ${executable}: ${error.message}`))
    })

    child.once('close', code => {
      if (settled) return
      settled = true
      cleanupListeners()
      closeLogStream().then(
        () => {
          if (code !== 0) {
            const tail = (stderr || stdout).slice(-DIAGNOSTIC_TAIL_BYTES).trim()
            reject(
              new Error(`${executable} failed with exit code ${code}:\n${tail}`),
            )
            return
          }
          resolve({ stdout, stderr })
        },
        writeError => reject(writeError),
      )
    })
  })
}

/**
 * Selects the next monotonic numeric build number using local YYYYMMDDNN format.
 */
export function computeNextBuildNumber(
  existingEntries: readonly string[],
  now: Date = new Date(),
): string {
  const year = String(now.getFullYear())
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  const todayBase = BigInt(`${year}${month}${day}01`)

  let highest = todayBase - 1n
  for (const entry of existingEntries) {
    const match = BUILD_DIR_PATTERN.exec(entry)
    if (!match?.[1]) continue
    const candidate = BigInt(match[1])
    if (candidate > highest) {
      highest = candidate
    }
  }

  return String(highest + 1n)
}

/**
 * Parses `codesign -dv --verbose=2` diagnostic output for bundle and team IDs.
 */
export function parseCodesignInfo(output: string): {
  readonly identifier?: string
  readonly teamIdentifier?: string
} {
  let identifier: string | undefined
  let teamIdentifier: string | undefined

  for (const rawLine of output.split('\n')) {
    const line = rawLine.trim()
    if (line.startsWith('Identifier=')) {
      identifier = line.slice('Identifier='.length).trim()
    } else if (line.startsWith('TeamIdentifier=')) {
      teamIdentifier = line.slice('TeamIdentifier='.length).trim()
    }
  }

  return {
    ...(identifier ? { identifier } : {}),
    ...(teamIdentifier ? { teamIdentifier } : {}),
  }
}

/**
 * Parses Apple plist XML emitted by `codesign -d --entitlements - --xml`.
 */
export function parseEntitlementsXml(xml: string): ParsedEntitlements {
  const dictStart = xml.indexOf('<dict>')
  const dictEnd = xml.lastIndexOf('</dict>')
  if (dictStart === -1 || dictEnd === -1 || dictEnd <= dictStart) {
    throw new Error('Entitlements XML did not contain a top-level dictionary')
  }

  const body = xml.slice(dictStart + '<dict>'.length, dictEnd)
  const entries = new Map<string, unknown>()
  const pairPattern =
    /<key>([^<]+)<\/key>\s*(?:<string>([^<]*)<\/string>|<(true|false)\/>|<array>([\s\S]*?)<\/array>|<array\/>|<dict>[\s\S]*?<\/dict>|<dict\/>|<integer>[^<]*<\/integer>|<real>[^<]*<\/real>|<data>[\s\S]*?<\/data>|<date>[^<]*<\/date>)/gu

  for (const match of body.matchAll(pairPattern)) {
    const key = match[1]?.trim()
    if (!key) continue
    if (match[2] !== undefined) {
      entries.set(key, decodeXmlEntities(match[2]))
    } else if (match[3] !== undefined) {
      entries.set(key, match[3] === 'true')
    } else if (match[4] !== undefined) {
      const items: string[] = []
      for (const item of match[4].matchAll(/<string>([^<]*)<\/string>/gu)) {
        if (item[1] !== undefined) items.push(decodeXmlEntities(item[1]))
      }
      entries.set(key, items)
    }
  }

  const applicationIdentifier = entries.get('application-identifier')
  const teamIdentifier = entries.get('com.apple.developer.team-identifier')
  const getTaskAllow = entries.get('get-task-allow')
  const betaReportsActive = entries.get('beta-reports-active')
  const associatedDomains = entries.get('com.apple.developer.associated-domains')

  return {
    ...(typeof applicationIdentifier === 'string' ? { applicationIdentifier } : {}),
    ...(typeof teamIdentifier === 'string' ? { teamIdentifier } : {}),
    ...(typeof getTaskAllow === 'boolean' ? { getTaskAllow } : {}),
    ...(typeof betaReportsActive === 'boolean' ? { betaReportsActive } : {}),
    associatedDomains: Array.isArray(associatedDomains)
      ? associatedDomains.filter((item): item is string => typeof item === 'string')
      : [],
  }
}

function decodeXmlEntities(value: string): string {
  return value
    .replaceAll('&amp;', '&')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
}

/**
 * Computes sorted SHA-256 digests for all files inside a directory tree.
 */
export async function hashDirectoryFiles(
  directory: string,
  options: { readonly ignoreTopLevel?: ReadonlySet<string> } = {},
): Promise<readonly FileHashEntry[]> {
  const files = await collectRelativeFiles(directory, '', options.ignoreTopLevel)
  files.sort()

  const canonicalRoot = await realpath(directory)
  const entries: FileHashEntry[] = []
  for (const relativePath of files) {
    const fullPath = path.join(directory, relativePath)
    const entryStat = await lstat(fullPath)
    if (entryStat.isSymbolicLink() || !entryStat.isFile()) {
      throw new Error(`Refusing symbolic link or non-file in bundle: ${relativePath}`)
    }
    const realFilePath = await realpath(fullPath)
    if (!realFilePath.startsWith(`${canonicalRoot}${path.sep}`)) {
      throw new Error(`Bundle entry escapes root directory: ${relativePath}`)
    }
    const content = await readFile(realFilePath)
    entries.push({
      path: relativePath,
      sha256: createHash('sha256').update(content).digest('hex'),
    })
  }
  return entries
}

export function formatHashManifest(entries: readonly FileHashEntry[]): string {
  return (
    entries.map(entry => `${entry.sha256}  ${entry.path}`).join('\n') +
    (entries.length > 0 ? '\n' : '')
  )
}

export function summarizeBundleHashes(entries: readonly FileHashEntry[]): string {
  const hash = createHash('sha256')
  for (const entry of entries) {
    hash.update(`${entry.path}\0${entry.sha256}\n`)
  }
  return hash.digest('hex')
}

async function collectRelativeFiles(
  root: string,
  prefix: string,
  ignoreTopLevel?: ReadonlySet<string>,
): Promise<string[]> {
  const current = prefix ? path.join(root, prefix) : root
  const dirEntries = await readdir(current, { withFileTypes: true })
  const collected: string[] = []

  for (const entry of dirEntries) {
    if (!prefix && ignoreTopLevel?.has(entry.name)) continue
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      collected.push(...(await collectRelativeFiles(root, rel)))
    } else if (entry.isFile()) {
      collected.push(rel)
    }
  }
  return collected
}

/**
 * Resolves the application root directory from `<outputDir>/.typeferry-release/release-plan.json`
 * regardless of whether the plan was generated inside a container mount.
 */
export function resolveRepoRootFromPlanPath(
  planPath: string,
  outputDirRelative: string,
): string {
  const releaseMetadataDir = path.dirname(path.resolve(planPath))
  const resolvedOutputDir =
    path.basename(releaseMetadataDir) === RELEASE_PLAN_DIRNAME
      ? path.dirname(releaseMetadataDir)
      : releaseMetadataDir
  const segments = outputDirRelative
    .split(/[/\\]+/u)
    .filter(segment => segment.length > 0 && segment !== '.')
  let root = resolvedOutputDir
  for (const segment of segments) {
    if (segment === '..') {
      throw new Error(`Invalid parent traversal in outputDir: ${outputDirRelative}`)
    }
    root = path.dirname(root)
  }
  return root
}

/**
 * Resolves a repo-relative path strictly inside `repoRoot`.
 */
export function resolvePathInsideRoot(
  repoRoot: string,
  relativePath: string,
  label: string,
): string {
  if (relativePath.includes('\0')) {
    throw new Error(`${label} contains null byte`)
  }
  if (path.isAbsolute(relativePath)) {
    throw new Error(`${label} must be relative to the application root: ${relativePath}`)
  }
  const normalizedRoot = path.resolve(repoRoot)
  const resolved = path.resolve(normalizedRoot, relativePath)
  const rel = path.relative(normalizedRoot, resolved)
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`${label} escapes application root: ${relativePath}`)
  }
  return resolved
}

async function assertRealChildPath(
  rootDir: string,
  candidatePath: string,
  label: string,
): Promise<string> {
  const canonicalRoot = await realpath(rootDir)
  const candidateStat = await lstat(candidatePath)
  if (candidateStat.isSymbolicLink()) {
    throw new Error(`${label} must not be a symbolic link: ${candidatePath}`)
  }
  const canonicalCandidate = await realpath(candidatePath)
  if (!canonicalCandidate.startsWith(`${canonicalRoot}${path.sep}`)) {
    throw new Error(`${label} escapes ${canonicalRoot}: ${canonicalCandidate}`)
  }
  return canonicalCandidate
}

export function validateReleasePlan(raw: unknown): IosReleasePlan {
  const record = expectRecord(raw, 'release-plan.json')
  const schemaVersion = record['schemaVersion']
  if (schemaVersion !== IOS_RELEASE_PLAN_SCHEMA_VERSION) {
    throw new Error(`Unsupported release plan schemaVersion: ${String(schemaVersion)}`)
  }
  const xcode = expectRecord(record['xcode'], 'release-plan.xcode')
  const containerKind = xcode['containerKind']
  if (containerKind !== 'project' && containerKind !== 'workspace') {
    throw new Error(`Invalid Xcode containerKind: ${String(containerKind)}`)
  }

  const rawEntitlements = record['entitlements']
  const entitlements =
    rawEntitlements === undefined
      ? undefined
      : validatePlanEntitlements(expectRecord(rawEntitlements, 'release-plan.entitlements'))

  return {
    schemaVersion: 1,
    appId: expectString(record['appId'], 'appId'),
    appName: expectString(record['appName'], 'appName'),
    buildNumber: expectString(record['buildNumber'], 'buildNumber'),
    xcode: {
      containerKind,
      containerPath: expectString(xcode['containerPath'], 'xcode.containerPath'),
      scheme: expectString(xcode['scheme'], 'xcode.scheme'),
      configuration: expectString(xcode['configuration'], 'xcode.configuration'),
    },
    outputDir: expectString(record['outputDir'], 'outputDir'),
    ...(record['sourcePackagesDir'] !== undefined
      ? { sourcePackagesDir: expectString(record['sourcePackagesDir'], 'sourcePackagesDir') }
      : {}),
    ...(record['exportOptionsPlist'] !== undefined
      ? { exportOptionsPlist: expectString(record['exportOptionsPlist'], 'exportOptionsPlist') }
      : {}),
    ...(record['uploadOptionsPlist'] !== undefined
      ? { uploadOptionsPlist: expectString(record['uploadOptionsPlist'], 'uploadOptionsPlist') }
      : {}),
    ...(record['teamId'] !== undefined
      ? { teamId: expectString(record['teamId'], 'teamId') }
      : {}),
    ...(record['nonExemptEncryption'] !== undefined
      ? { nonExemptEncryption: expectBoolean(record['nonExemptEncryption'], 'nonExemptEncryption') }
      : {}),
    ...(entitlements ? { entitlements } : {}),
    publicAssetDir: expectString(record['publicAssetDir'], 'publicAssetDir'),
    assetCount: expectNumber(record['assetCount'], 'assetCount'),
    webBundleSha256: expectString(record['webBundleSha256'], 'webBundleSha256'),
    ...(record['gitCommit'] !== undefined
      ? { gitCommit: expectString(record['gitCommit'], 'gitCommit') }
      : {}),
    preparedAt: expectString(record['preparedAt'], 'preparedAt'),
  }
}

function validatePlanEntitlements(
  record: Record<string, unknown>,
): NonNullable<IosReleasePlan['entitlements']> {
  const associatedDomainsRaw = record['associatedDomains']
  let associatedDomains: readonly string[] | undefined
  if (associatedDomainsRaw !== undefined) {
    if (!Array.isArray(associatedDomainsRaw) || associatedDomainsRaw.some(item => typeof item !== 'string')) {
      throw new Error('entitlements.associatedDomains must be a string array')
    }
    associatedDomains = associatedDomainsRaw
  }
  return {
    ...(record['getTaskAllow'] !== undefined
      ? { getTaskAllow: expectBoolean(record['getTaskAllow'], 'entitlements.getTaskAllow') }
      : {}),
    ...(record['betaReportsActive'] !== undefined
      ? { betaReportsActive: expectBoolean(record['betaReportsActive'], 'entitlements.betaReportsActive') }
      : {}),
    ...(associatedDomains ? { associatedDomains } : {}),
  }
}

function expectRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`Expected object for ${label}`)
  }
  return value as Record<string, unknown>
}

function expectString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Expected non-empty string for ${label}`)
  }
  return value
}

function expectBoolean(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') {
    throw new Error(`Expected boolean for ${label}`)
  }
  return value
}

function expectNumber(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`Expected finite number for ${label}`)
  }
  return value
}

export interface HostArchiveOptions {
  readonly plan: IosReleasePlan
  readonly repoRoot: string
  readonly buildNumberOverride?: string | undefined
  readonly xcodebuildArguments?: readonly string[] | undefined
  readonly run?: HostCommandRunner | undefined
  readonly platform?: NodeJS.Platform | undefined
  readonly write?: ((message: string) => void) | undefined
}

/**
 * Archives, exports (when configured), and strictly verifies an iOS release
 * on macOS without uploading or leaving temporary DerivedData behind.
 */
export async function runHostArchive(
  options: HostArchiveOptions,
): Promise<{ readonly releaseDir: string; readonly receipt: IosReleaseReceipt }> {
  const platform = options.platform ?? process.platform
  if (platform !== 'darwin') {
    throw new Error('iOS release archiving requires macOS')
  }

  const run = options.run ?? executeHostCommand
  const write = options.write ?? ((message: string) => process.stdout.write(`${message}\n`))
  const { plan, repoRoot } = options
  const outputDir = resolvePathInsideRoot(repoRoot, plan.outputDir, 'outputDir')
  await mkdir(outputDir, { recursive: true })

  const existingEntries = await readdir(outputDir)
  const hasBuildConflict = existingEntries.some(
    entry => BUILD_DIR_PATTERN.exec(entry)?.[1] === plan.buildNumber,
  )
  const buildNumber =
    options.buildNumberOverride ??
    (hasBuildConflict ? computeNextBuildNumber(existingEntries) : plan.buildNumber)

  if (!POSITIVE_INTEGER_PATTERN.test(buildNumber)) {
    throw new Error(`Invalid build number: ${buildNumber}`)
  }

  const containerPath = resolvePathInsideRoot(
    repoRoot,
    plan.xcode.containerPath,
    'xcode.containerPath',
  )
  const publicAssetDir = resolvePathInsideRoot(
    repoRoot,
    plan.publicAssetDir,
    'publicAssetDir',
  )
  const exportPlistPath = plan.exportOptionsPlist
    ? resolvePathInsideRoot(repoRoot, plan.exportOptionsPlist, 'exportOptionsPlist')
    : undefined
  const sourcePackagesDir = plan.sourcePackagesDir
    ? resolvePathInsideRoot(repoRoot, plan.sourcePackagesDir, 'sourcePackagesDir')
    : undefined

  // Re-verify prepared web bundle integrity before spending time archiving.
  const preparedHashes = await hashDirectoryFiles(publicAssetDir)
  if (
    preparedHashes.length !== plan.assetCount ||
    summarizeBundleHashes(preparedHashes) !== plan.webBundleSha256
  ) {
    throw new Error(
      `Prepared web assets in ${plan.publicAssetDir} changed since prepare-release; rerun prepare-release ios`,
    )
  }

  const marketingVersion = await queryMarketingVersion(
    run,
    repoRoot,
    plan,
    containerPath,
  )
  const releaseDirName = `Release-${marketingVersion}-${buildNumber}`
  const releaseDir = path.join(outputDir, releaseDirName)
  if (await pathExists(releaseDir)) {
    throw new Error(
      `Release directory already exists: ${releaseDir}. Pass a fresh --build number`,
    )
  }

  const temporaryDerivedData = await mkdtemp(
    path.join(os.tmpdir(), `typeferry-ios-derived-${buildNumber}-`),
  )
  await mkdir(releaseDir, { recursive: true })

  try {
    const archivePath = path.join(releaseDir, 'App.xcarchive')
    const archiveLogPath = path.join(releaseDir, 'archive.log')

    write(`Archiving ${plan.appId} ${marketingVersion} (${buildNumber})...`)
    await run(
      'xcodebuild',
      [
        `-${plan.xcode.containerKind}`,
        containerPath,
        '-scheme',
        plan.xcode.scheme,
        '-configuration',
        plan.xcode.configuration,
        '-destination',
        'generic/platform=iOS',
        '-archivePath',
        archivePath,
        '-derivedDataPath',
        temporaryDerivedData,
        ...(sourcePackagesDir
          ? ['-clonedSourcePackagesDirPath', sourcePackagesDir]
          : []),
        '-allowProvisioningUpdates',
        `CURRENT_PROJECT_VERSION=${buildNumber}`,
        ...(options.xcodebuildArguments ?? []),
        'archive',
      ],
      { cwd: repoRoot, stream: true, logFilePath: archiveLogPath },
    )

    const applicationsDir = path.join(archivePath, 'Products', 'Applications')
    const appPath = await findSingleBundle(applicationsDir, '.app')
    const appBundleName = path.basename(appPath)
    const infoPlistPath = path.join(appPath, 'Info.plist')

    const bundleId = await readPlistValue(run, infoPlistPath, 'CFBundleIdentifier')
    const actualVersion = await readPlistValue(
      run,
      infoPlistPath,
      'CFBundleShortVersionString',
    )
    const actualBuild = await readPlistValue(run, infoPlistPath, 'CFBundleVersion')

    if (bundleId !== plan.appId) {
      throw new Error(`Archive CFBundleIdentifier mismatch: expected ${plan.appId}, got ${bundleId}`)
    }
    if (actualBuild !== buildNumber) {
      throw new Error(`Archive CFBundleVersion mismatch: expected ${buildNumber}, got ${actualBuild}`)
    }
    if (plan.nonExemptEncryption !== undefined) {
      const encryptionValue = await readPlistValue(
        run,
        infoPlistPath,
        'ITSAppUsesNonExemptEncryption',
      )
      if (encryptionValue !== String(plan.nonExemptEncryption)) {
        throw new Error(
          `Archive ITSAppUsesNonExemptEncryption mismatch: expected ${plan.nonExemptEncryption}, got ${encryptionValue}`,
        )
      }
    }

    const codesignOutput = await run('codesign', ['-dv', '--verbose=2', appPath], {
      cwd: repoRoot,
    })
    const codesignInfo = parseCodesignInfo(
      `${codesignOutput.stdout}\n${codesignOutput.stderr}`,
    )
    if (codesignInfo.identifier !== plan.appId) {
      throw new Error(
        `Archive codesign identifier mismatch: expected ${plan.appId}, got ${codesignInfo.identifier ?? '(missing)'}`,
      )
    }
    if (plan.teamId && codesignInfo.teamIdentifier !== plan.teamId) {
      throw new Error(
        `Archive TeamIdentifier mismatch: expected ${plan.teamId}, got ${codesignInfo.teamIdentifier ?? '(missing)'}`,
      )
    }
    await run('codesign', ['--verify', '--deep', '--strict', appPath], {
      cwd: repoRoot,
    })

    const archivePublicDir = path.join(appPath, 'public')
    const archivePublicHashes = await hashDirectoryFiles(archivePublicDir)
    if (formatHashManifest(archivePublicHashes) !== formatHashManifest(preparedHashes)) {
      throw new Error('Embedded archive web assets do not match prepared public assets')
    }

    const appFileHashes = await hashDirectoryFiles(appPath)
    await writeFile(
      path.join(releaseDir, 'pre-upload-app-hashes.txt'),
      formatHashManifest(appFileHashes),
      'utf8',
    )

    let ipaPath: string | undefined
    let ipaSha256: string | undefined
    let entitlements: ParsedEntitlements | undefined

    if (exportPlistPath) {
      const exportDir = path.join(releaseDir, 'Export')
      const exportLogPath = path.join(releaseDir, 'export.log')
      write(`Exporting signed IPA to ${exportDir}...`)
      await run(
        'xcodebuild',
        [
          '-exportArchive',
          '-archivePath',
          archivePath,
          '-exportPath',
          exportDir,
          '-exportOptionsPlist',
          exportPlistPath,
          '-allowProvisioningUpdates',
          ...(options.xcodebuildArguments ?? []),
        ],
        { cwd: repoRoot, stream: true, logFilePath: exportLogPath },
      )

      const resolvedIpa = await findSingleBundle(exportDir, '.ipa')
      const ipaBytes = await readFile(resolvedIpa)
      ipaSha256 = createHash('sha256').update(ipaBytes).digest('hex')
      ipaPath = toPosixRelative(repoRoot, resolvedIpa)
      await writeFile(
        path.join(releaseDir, 'ipa-sha256.txt'),
        `${ipaSha256}  ${ipaPath}\n`,
        'utf8',
      )

      entitlements = await verifyExportedIpa(
        run,
        repoRoot,
        resolvedIpa,
        plan,
      )
    }

    const receipt: IosReleaseReceipt = {
      schemaVersion: 1,
      appId: plan.appId,
      marketingVersion: actualVersion,
      buildNumber,
      ...(plan.gitCommit ? { gitCommit: plan.gitCommit } : {}),
      preparedAt: plan.preparedAt,
      archivedAt: new Date().toISOString(),
      archivePath: toPosixRelative(repoRoot, archivePath),
      appBundleName,
      ...(codesignInfo.teamIdentifier ? { teamId: codesignInfo.teamIdentifier } : {}),
      ...(plan.nonExemptEncryption !== undefined
        ? { nonExemptEncryption: plan.nonExemptEncryption }
        : {}),
      assetCount: preparedHashes.length,
      webBundleSha256: plan.webBundleSha256,
      ...(ipaPath ? { ipaPath } : {}),
      ...(ipaSha256 ? { ipaSha256 } : {}),
      ...(entitlements ? { entitlements } : {}),
    }

    await writeFile(
      path.join(releaseDir, 'receipt.json'),
      `${JSON.stringify(receipt, null, 2)}\n`,
      'utf8',
    )
    const metadataDir = path.join(outputDir, RELEASE_PLAN_DIRNAME)
    await mkdir(metadataDir, { recursive: true })
    await writeFile(
      path.join(metadataDir, LATEST_RECEIPT_FILENAME),
      `${JSON.stringify({ releaseDir: toPosixRelative(repoRoot, releaseDir), buildNumber }, null, 2)}\n`,
      'utf8',
    )

    write(`Verified release ready: ${toPosixRelative(repoRoot, releaseDir)}`)
    return { releaseDir, receipt }
  } catch (error) {
    await preserveFailureLogs(releaseDir, outputDir)
    await rm(releaseDir, { recursive: true, force: true })
    throw error
  } finally {
    await rm(temporaryDerivedData, { recursive: true, force: true })
  }
}

async function queryMarketingVersion(
  run: HostCommandRunner,
  repoRoot: string,
  plan: IosReleasePlan,
  containerPath: string,
): Promise<string> {
  const result = await run(
    'xcodebuild',
    [
      `-${plan.xcode.containerKind}`,
      containerPath,
      '-scheme',
      plan.xcode.scheme,
      '-configuration',
      plan.xcode.configuration,
      '-sdk',
      'iphoneos',
      '-showBuildSettings',
      '-json',
    ],
    { cwd: repoRoot },
  )

  let parsed: unknown
  try {
    parsed = JSON.parse(result.stdout)
  } catch {
    throw new Error('xcodebuild -showBuildSettings did not return valid JSON')
  }

  if (!Array.isArray(parsed)) {
    throw new Error('Unexpected xcodebuild -showBuildSettings shape')
  }

  for (const targetEntry of parsed) {
    if (typeof targetEntry !== 'object' || targetEntry === null) continue
    const settings = (targetEntry as { buildSettings?: Record<string, unknown> })
      .buildSettings
    if (!settings) continue
    if (
      settings['PRODUCT_BUNDLE_IDENTIFIER'] === plan.appId &&
      settings['WRAPPER_EXTENSION'] === 'app'
    ) {
      const version = settings['MARKETING_VERSION']
      if (typeof version === 'string' && version.trim().length > 0) {
        return version.trim()
      }
    }
  }

  throw new Error(`Could not resolve MARKETING_VERSION for ${plan.appId}`)
}

async function verifyExportedIpa(
  run: HostCommandRunner,
  repoRoot: string,
  ipaPath: string,
  plan: IosReleasePlan,
): Promise<ParsedEntitlements> {
  const tempExtract = await mkdtemp(path.join(os.tmpdir(), 'typeferry-ipa-verify-'))
  try {
    await run('unzip', ['-q', ipaPath, '-d', tempExtract], { cwd: repoRoot })
    const payloadDir = path.join(tempExtract, 'Payload')
    const extractedApp = await findSingleBundle(payloadDir, '.app')
    await run('codesign', ['--verify', '--deep', '--strict', extractedApp], {
      cwd: repoRoot,
    })
    const entitlementResult = await run(
      'codesign',
      ['-d', '--entitlements', '-', '--xml', extractedApp],
      { cwd: repoRoot },
    )
    const xml = entitlementResult.stdout.includes('<plist')
      ? entitlementResult.stdout
      : entitlementResult.stderr
    const parsed = parseEntitlementsXml(xml)

    const expectedPrefix = plan.teamId ? `${plan.teamId}.${plan.appId}` : undefined
    if (expectedPrefix && parsed.applicationIdentifier !== expectedPrefix) {
      throw new Error(
        `IPA application-identifier mismatch: expected ${expectedPrefix}, got ${parsed.applicationIdentifier ?? '(missing)'}`,
      )
    }
    if (!expectedPrefix && !parsed.applicationIdentifier?.endsWith(`.${plan.appId}`)) {
      throw new Error(
        `IPA application-identifier ${parsed.applicationIdentifier ?? '(missing)'} does not end with .${plan.appId}`,
      )
    }
    if (plan.teamId && parsed.teamIdentifier !== plan.teamId) {
      throw new Error(
        `IPA team-identifier mismatch: expected ${plan.teamId}, got ${parsed.teamIdentifier ?? '(missing)'}`,
      )
    }
    if (
      plan.entitlements?.getTaskAllow !== undefined &&
      parsed.getTaskAllow !== plan.entitlements.getTaskAllow
    ) {
      throw new Error(
        `IPA get-task-allow mismatch: expected ${plan.entitlements.getTaskAllow}, got ${parsed.getTaskAllow}`,
      )
    }
    if (
      plan.entitlements?.betaReportsActive !== undefined &&
      parsed.betaReportsActive !== plan.entitlements.betaReportsActive
    ) {
      throw new Error(
        `IPA beta-reports-active mismatch: expected ${plan.entitlements.betaReportsActive}, got ${parsed.betaReportsActive}`,
      )
    }
    for (const domain of plan.entitlements?.associatedDomains ?? []) {
      if (!parsed.associatedDomains.includes(domain)) {
        throw new Error(`IPA missing expected associated domain: ${domain}`)
      }
    }

    return parsed
  } finally {
    await rm(tempExtract, { recursive: true, force: true })
  }
}

export interface HostUploadOptions {
  readonly plan: IosReleasePlan
  readonly repoRoot: string
  readonly releaseDir?: string | undefined
  readonly force?: boolean | undefined
  readonly xcodebuildArguments?: readonly string[] | undefined
  readonly run?: HostCommandRunner | undefined
  readonly platform?: NodeJS.Platform | undefined
  readonly write?: ((message: string) => void) | undefined
}

/**
 * Performs an explicit upload for a previously archived release directory.
 * Never invocable automatically by preparation or archiving steps.
 */
export async function runHostUpload(
  options: HostUploadOptions,
): Promise<IosReleaseReceipt> {
  const platform = options.platform ?? process.platform
  if (platform !== 'darwin') {
    throw new Error('iOS release upload requires macOS')
  }

  const run = options.run ?? executeHostCommand
  const write = options.write ?? ((message: string) => process.stdout.write(`${message}\n`))
  const { plan, repoRoot } = options

  if (!plan.uploadOptionsPlist) {
    throw new Error('Configure client.targets.ios.release.uploadOptionsPlist before uploading')
  }
  const uploadPlistPath = resolvePathInsideRoot(
    repoRoot,
    plan.uploadOptionsPlist,
    'uploadOptionsPlist',
  )
  const outputDir = resolvePathInsideRoot(repoRoot, plan.outputDir, 'outputDir')

  const targetReleaseDir = options.releaseDir
    ? resolvePathInsideRoot(repoRoot, options.releaseDir, 'releaseDir')
    : await resolveLatestReleaseDir(repoRoot, outputDir)

  const receiptPath = path.join(targetReleaseDir, 'receipt.json')
  const receipt = validateReleaseReceipt(
    JSON.parse(await readFile(receiptPath, 'utf8')),
  )

  if (receipt.upload?.succeeded && !options.force) {
    throw new Error(
      `Release ${receipt.marketingVersion} (${receipt.buildNumber}) was already uploaded at ${receipt.upload.uploadedAt}. Pass --force to re-upload explicitly.`,
    )
  }

  const archivePath = resolvePathInsideRoot(
    repoRoot,
    receipt.archivePath,
    'receipt.archivePath',
  )
  const preHashPath = path.join(targetReleaseDir, 'pre-upload-app-hashes.txt')
  const preHashes = await readFile(preHashPath, 'utf8')
  const uploadStageDir = path.join(targetReleaseDir, 'Upload')
  const uploadLogPath = path.join(targetReleaseDir, 'upload.log')

  write(`Uploading ${receipt.appId} ${receipt.marketingVersion} (${receipt.buildNumber})...`)
  await run(
    'xcodebuild',
    [
      '-exportArchive',
      '-archivePath',
      archivePath,
      '-exportPath',
      uploadStageDir,
      '-exportOptionsPlist',
      uploadPlistPath,
      '-allowProvisioningUpdates',
      ...(options.xcodebuildArguments ?? []),
    ],
    { cwd: repoRoot, stream: true, logFilePath: uploadLogPath },
  )

  const uploadLog = await readFile(uploadLogPath, 'utf8')
  const succeeded =
    uploadLog.includes('** EXPORT SUCCEEDED **') ||
    uploadLog.includes('Upload succeeded')
  if (!succeeded) {
    throw new Error(`Upload log did not confirm success: ${uploadLogPath}`)
  }

  const processingReported = uploadLog.includes('Uploaded package is processing.')
  const appPath = path.join(
    archivePath,
    'Products',
    'Applications',
    receipt.appBundleName,
  )
  const postHashes = formatHashManifest(await hashDirectoryFiles(appPath))
  await writeFile(
    path.join(targetReleaseDir, 'post-upload-app-hashes.txt'),
    postHashes,
    'utf8',
  )
  if (postHashes !== preHashes) {
    throw new Error('Archive application hashes changed during upload')
  }

  const updated: IosReleaseReceipt = {
    ...receipt,
    upload: {
      uploadedAt: new Date().toISOString(),
      succeeded: true,
      processingReported,
    },
  }
  await writeFile(receiptPath, `${JSON.stringify(updated, null, 2)}\n`, 'utf8')
  write(
    `Uploaded ${receipt.marketingVersion} (${receipt.buildNumber})` +
      (processingReported ? ' — Apple reported package is processing.' : '.'),
  )
  return updated
}

async function resolveLatestReleaseDir(
  repoRoot: string,
  outputDir: string,
): Promise<string> {
  const latestPath = path.join(
    outputDir,
    RELEASE_PLAN_DIRNAME,
    LATEST_RECEIPT_FILENAME,
  )
  const parsed = JSON.parse(await readFile(latestPath, 'utf8')) as {
    readonly releaseDir?: unknown
  }
  const relDir = expectString(parsed.releaseDir, 'latest.json releaseDir')
  return resolvePathInsideRoot(repoRoot, relDir, 'latest.json releaseDir')
}

export interface HostCleanOptions {
  readonly outputDir: string
  readonly keep: number
  readonly dryRun?: boolean | undefined
  readonly write?: ((message: string) => void) | undefined
}

/**
 * Prunes heavy archive, export, and upload bundles from older releases while
 * keeping `receipt.json`, logs, and hash manifests intact.
 */
export async function runHostClean(
  options: HostCleanOptions,
): Promise<CleanReleasesResult> {
  const write = options.write ?? ((message: string) => process.stdout.write(`${message}\n`))
  if (!Number.isSafeInteger(options.keep) || options.keep < 1) {
    throw new Error(`Expected positive integer keep count, received ${options.keep}`)
  }
  if (!(await pathExists(options.outputDir))) {
    return { kept: [], pruned: [], reclaimedBytes: 0 }
  }

  const entries = await readdir(options.outputDir, { withFileTypes: true })
  const numberedReleases: { readonly name: string; readonly build: bigint }[] = []

  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const match = /^Release-.+-(\d+)$/u.exec(entry.name)
    if (!match?.[1]) continue
    numberedReleases.push({ name: entry.name, build: BigInt(match[1]) })
  }

  numberedReleases.sort((a, b) => (b.build > a.build ? 1 : b.build < a.build ? -1 : 0))

  const kept = numberedReleases.slice(0, options.keep).map(item => item.name)
  const candidates = numberedReleases.slice(options.keep)
  const pruned: string[] = []
  let reclaimedBytes = 0

  for (const candidate of candidates) {
    const releasePath = await assertRealChildPath(
      options.outputDir,
      path.join(options.outputDir, candidate.name),
      'release directory',
    )
    let candidateReclaimed = 0
    for (const heavySubdir of HEAVY_RELEASE_SUBDIRECTORIES) {
      const target = path.join(releasePath, heavySubdir)
      if (!(await pathExists(target))) continue
      const safeTarget = await assertRealChildPath(
        releasePath,
        target,
        `prune target ${heavySubdir}`,
      )
      candidateReclaimed += await measureDirectoryBytes(safeTarget)
      if (!options.dryRun) {
        await rm(safeTarget, { recursive: true, force: true })
      }
    }
    if (candidateReclaimed > 0) {
      reclaimedBytes += candidateReclaimed
      pruned.push(candidate.name)
    }
  }

  const mb = (reclaimedBytes / (1024 * 1024)).toFixed(1)
  write(
    `${options.dryRun ? 'Dry run: would prune' : 'Pruned'} ${pruned.length} older release(s) (${mb} MB); kept latest ${kept.length}.`,
  )
  return { kept, pruned, reclaimedBytes }
}

async function preserveFailureLogs(
  releaseDir: string,
  outputDir: string,
): Promise<void> {
  const failureDir = path.join(outputDir, RELEASE_PLAN_DIRNAME, 'last-failure')
  try {
    await mkdir(failureDir, { recursive: true })
    for (const filename of ['archive.log', 'export.log']) {
      const source = path.join(releaseDir, filename)
      if (await pathExists(source)) {
        await copyFile(source, path.join(failureDir, filename))
      }
    }
  } catch {
    // Best-effort log preservation should not mask the primary failure.
  }
}

export function validateReleaseReceipt(raw: unknown): IosReleaseReceipt {
  const record = expectRecord(raw, 'receipt.json')
  if (record['schemaVersion'] !== IOS_RELEASE_PLAN_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported receipt schemaVersion: ${String(record['schemaVersion'])}`,
    )
  }
  const appBundleName = expectString(record['appBundleName'], 'receipt.appBundleName')
  if (path.basename(appBundleName) !== appBundleName || !appBundleName.endsWith('.app')) {
    throw new Error(`Invalid receipt appBundleName: ${appBundleName}`)
  }

  let upload: IosReleaseReceipt['upload']
  if (record['upload'] !== undefined) {
    const uploadRecord = expectRecord(record['upload'], 'receipt.upload')
    upload = {
      uploadedAt: expectString(uploadRecord['uploadedAt'], 'receipt.upload.uploadedAt'),
      succeeded: expectBoolean(uploadRecord['succeeded'], 'receipt.upload.succeeded'),
      processingReported: expectBoolean(
        uploadRecord['processingReported'],
        'receipt.upload.processingReported',
      ),
    }
  }

  return {
    schemaVersion: 1,
    appId: expectString(record['appId'], 'receipt.appId'),
    marketingVersion: expectString(record['marketingVersion'], 'receipt.marketingVersion'),
    buildNumber: expectString(record['buildNumber'], 'receipt.buildNumber'),
    ...(record['gitCommit'] !== undefined
      ? { gitCommit: expectString(record['gitCommit'], 'receipt.gitCommit') }
      : {}),
    preparedAt: expectString(record['preparedAt'], 'receipt.preparedAt'),
    archivedAt: expectString(record['archivedAt'], 'receipt.archivedAt'),
    archivePath: expectString(record['archivePath'], 'receipt.archivePath'),
    appBundleName,
    ...(record['teamId'] !== undefined
      ? { teamId: expectString(record['teamId'], 'receipt.teamId') }
      : {}),
    ...(record['nonExemptEncryption'] !== undefined
      ? {
          nonExemptEncryption: expectBoolean(
            record['nonExemptEncryption'],
            'receipt.nonExemptEncryption',
          ),
        }
      : {}),
    assetCount: expectNumber(record['assetCount'], 'receipt.assetCount'),
    webBundleSha256: expectString(record['webBundleSha256'], 'receipt.webBundleSha256'),
    ...(record['ipaPath'] !== undefined
      ? { ipaPath: expectString(record['ipaPath'], 'receipt.ipaPath') }
      : {}),
    ...(record['ipaSha256'] !== undefined
      ? { ipaSha256: expectString(record['ipaSha256'], 'receipt.ipaSha256') }
      : {}),
    ...(upload ? { upload } : {}),
  }
}

async function measureDirectoryBytes(target: string): Promise<number> {
  const targetStat = await lstat(target)
  if (targetStat.isSymbolicLink()) return 0
  if (!targetStat.isDirectory()) return targetStat.size

  let total = 0
  const children = await readdir(target, { withFileTypes: true })
  for (const child of children) {
    if (child.isSymbolicLink()) continue
    const childPath = path.join(target, child.name)
    if (child.isDirectory()) {
      total += await measureDirectoryBytes(childPath)
    } else if (child.isFile()) {
      const fileStat = await lstat(childPath)
      if (!fileStat.isSymbolicLink()) total += fileStat.size
    }
  }
  return total
}

async function readPlistValue(
  run: HostCommandRunner,
  plistPath: string,
  key: string,
): Promise<string> {
  const result = await run(
    '/usr/libexec/PlistBuddy',
    ['-c', `Print :${key}`, plistPath],
  )
  return result.stdout.trim()
}

async function findSingleBundle(directory: string, suffix: string): Promise<string> {
  const entries = await readdir(directory, { withFileTypes: true })
  const matches = entries.filter(
    entry =>
      entry.name.endsWith(suffix) &&
      (entry.isDirectory() || (suffix === '.ipa' && entry.isFile())),
  )
  if (matches.length !== 1 || !matches[0]) {
    throw new Error(
      `Expected one ${suffix} in ${directory}; found ${matches.length}`,
    )
  }
  return path.join(directory, matches[0].name)
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target)
    return true
  } catch {
    return false
  }
}

function toPosixRelative(from: string, to: string): string {
  return path.relative(from, to).split(path.sep).join('/')
}

/**
 * CLI entry point for standalone macOS host execution (`ios-release-host.mjs`).
 */
export async function runIosReleaseHostCli(argv: readonly string[]): Promise<void> {
  const [subcommand, ...rest] = argv
  const defaultPlanPath = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    RELEASE_PLAN_FILENAME,
  )

  if (subcommand === 'archive') {
    const { own, forwarded } = splitCliArgs(rest)
    let buildNumberOverride: string | undefined
    let planPath = defaultPlanPath
    for (let index = 0; index < own.length; index += 1) {
      const option = own[index]
      if (option === '--build') {
        buildNumberOverride = requireArgValue(option, own[++index])
      } else if (option === '--plan') {
        planPath = path.resolve(requireArgValue(option, own[++index]))
      } else {
        throw new Error(`Unknown archive option: ${option}`)
      }
    }
    const plan = validateReleasePlan(JSON.parse(await readFile(planPath, 'utf8')))
    const repoRoot = resolveRepoRootFromPlanPath(planPath, plan.outputDir)
    await runHostArchive({
      plan,
      repoRoot,
      ...(buildNumberOverride ? { buildNumberOverride } : {}),
      xcodebuildArguments: forwarded,
    })
    return
  }

  if (subcommand === 'upload') {
    const { own, forwarded } = splitCliArgs(rest)
    let force = false
    let releaseDir: string | undefined
    let planPath = defaultPlanPath
    for (let index = 0; index < own.length; index += 1) {
      const option = own[index]
      if (!option) continue
      if (option === '--force') {
        force = true
      } else if (option === '--plan') {
        planPath = path.resolve(requireArgValue(option, own[++index]))
      } else if (!option.startsWith('-') && !releaseDir) {
        releaseDir = option
      } else {
        throw new Error(`Unknown upload argument: ${option}`)
      }
    }
    const plan = validateReleasePlan(JSON.parse(await readFile(planPath, 'utf8')))
    const repoRoot = resolveRepoRootFromPlanPath(planPath, plan.outputDir)
    await runHostUpload({
      plan,
      repoRoot,
      ...(releaseDir ? { releaseDir } : {}),
      force,
      xcodebuildArguments: forwarded,
    })
    return
  }

  if (subcommand === 'clean') {
    let keep = DEFAULT_CLEAN_KEEP_COUNT
    let dryRun = false
    let outputDirOverride: string | undefined
    let planPath = defaultPlanPath
    for (let index = 0; index < rest.length; index += 1) {
      const option = rest[index]
      if (option === '--dry-run') {
        dryRun = true
      } else if (option === '--keep') {
        const value = requireArgValue(option, rest[++index])
        if (!POSITIVE_INTEGER_PATTERN.test(value)) {
          throw new Error(`Expected positive integer for --keep, got ${value}`)
        }
        keep = Number.parseInt(value, 10)
      } else if (option === '--output-dir') {
        outputDirOverride = requireArgValue(option, rest[++index])
      } else if (option === '--plan') {
        planPath = path.resolve(requireArgValue(option, rest[++index]))
      } else {
        throw new Error(`Unknown clean option: ${option}`)
      }
    }
    const plan = validateReleasePlan(JSON.parse(await readFile(planPath, 'utf8')))
    const repoRoot = resolveRepoRootFromPlanPath(planPath, plan.outputDir)
    const targetOutputDir = outputDirOverride
      ? resolvePathInsideRoot(repoRoot, outputDirOverride, 'outputDir')
      : resolvePathInsideRoot(repoRoot, plan.outputDir, 'outputDir')
    await runHostClean({ outputDir: targetOutputDir, keep, dryRun })
    return
  }

  throw new Error(
    'Usage: ios-release-host.mjs <archive [--build N] [--plan path] [-- xcodebuild-args...]|upload [<release-dir>] [--force] [--plan path] [-- xcodebuild-args...]|clean [--keep N] [--dry-run] [--output-dir path] [--plan path]>',
  )
}

function splitCliArgs(args: readonly string[]): {
  readonly own: readonly string[]
  readonly forwarded: readonly string[]
} {
  const index = args.indexOf('--')
  return {
    own: index === -1 ? args : args.slice(0, index),
    forwarded: index === -1 ? [] : args.slice(index + 1),
  }
}

function requireArgValue(flag: string, value: string | undefined): string {
  const trimmed = value?.trim()
  if (!trimmed || trimmed.startsWith('--') || trimmed.includes('\0')) {
    throw new Error(`Expected value for ${flag}`)
  }
  return trimmed
}

function isDirectEntry(): boolean {
  const argvPath = process.argv[1]
  if (!argvPath) return false
  try {
    return realpathSync(argvPath) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isDirectEntry()) {
  runIosReleaseHostCli(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
