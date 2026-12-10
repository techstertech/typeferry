import { cp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'

import type { ResolvedApplicationConfig } from './config'

const PACKAGE_NAME_CHARACTERS = 'abcdefghijklmnopqrstuvwxyz0123456789-._'
const PACKAGE_MANIFEST = 'package.json'

interface PackageManifest {
  readonly name?: string
  readonly version?: string
  readonly dependencies?: Record<string, string>
  readonly bundledDependencies?: readonly string[]
  readonly bundleDependencies?: readonly string[]
  readonly optionalDependencies?: Record<string, string>
  readonly peerDependencies?: Record<string, string>
  readonly peerDependenciesMeta?: Record<string, { readonly optional?: boolean }>
}

/** Input parameters accepted by {@link extractRuntimeDependencies}. */
export interface ExtractRuntimeDependenciesOptions {
  readonly outputRoot: string
  readonly rootPackages: readonly string[]
  readonly sourceModules: string
}

/** Summary returned by {@link extractRuntimeDependencies}. */
export interface ExtractRuntimeDependenciesResult {
  readonly packageCount: number
  readonly rootVersions: Readonly<Record<string, string>>
}

/** CLI options resolved for `typeferry package-runtime`. */
export interface RunPackageRuntimeOptions {
  readonly source?: string
  readonly output: string
  readonly rootsFile?: string
  readonly roots?: readonly string[]
}

function isValidPackageSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    !segment.startsWith('.') &&
    !segment.startsWith('_') &&
    [...segment].every((character) =>
      PACKAGE_NAME_CHARACTERS.includes(character.toLowerCase()),
    )
  )
}

function assertPackageName(packageName: string): void {
  const segments = packageName.startsWith('@')
    ? [packageName.slice(1).split('/')[0] ?? '', packageName.split('/')[1] ?? '']
    : [packageName]
  if (
    segments.some((segment) => !segment || !isValidPackageSegment(segment)) ||
    (packageName.startsWith('@') && packageName.split('/').length !== 2)
  ) {
    throw new Error(`Invalid package name: ${packageName}`)
  }
}

async function pathExists(candidate: string): Promise<boolean> {
  try {
    await stat(candidate)
    return true
  } catch (error) {
    if (error && typeof error === 'object' && (error as NodeJS.ErrnoException).code === 'ENOENT') {
      return false
    }
    throw error
  }
}

async function readManifest(packageRoot: string): Promise<PackageManifest> {
  return JSON.parse(
    await readFile(path.join(packageRoot, PACKAGE_MANIFEST), 'utf8'),
  ) as PackageManifest
}

async function resolveInstalledPackage(params: {
  readonly dependencyName: string
  readonly issuerRoot: string
  readonly projectRoot: string
}): Promise<string | undefined> {
  const { dependencyName, issuerRoot, projectRoot } = params
  assertPackageName(dependencyName)

  let searchRoot = issuerRoot
  while (true) {
    const candidate = path.join(searchRoot, 'node_modules', dependencyName)
    if (await pathExists(path.join(candidate, PACKAGE_MANIFEST))) {
      return candidate
    }
    if (searchRoot === projectRoot) return undefined

    const parent = path.dirname(searchRoot)
    if (
      parent === searchRoot ||
      !searchRoot.startsWith(`${projectRoot}${path.sep}`)
    ) {
      return undefined
    }
    searchRoot = parent
  }
}

function collectDependencyRequirements(manifest: PackageManifest): {
  readonly optionalNames: Set<string>
  readonly requiredNames: Set<string>
} {
  const optionalNames = new Set(
    Object.keys(manifest.optionalDependencies ?? {}),
  )
  const requiredNames = new Set([
    ...Object.keys(manifest.dependencies ?? {}),
    ...(manifest.bundledDependencies ?? manifest.bundleDependencies ?? []),
  ])

  for (const optionalName of optionalNames) requiredNames.delete(optionalName)

  const peerNames = Object.keys(manifest.peerDependencies ?? {})
  for (const peerName of peerNames) {
    if (manifest.peerDependenciesMeta?.[peerName]?.optional) {
      optionalNames.add(peerName)
    } else {
      requiredNames.add(peerName)
    }
  }

  return { optionalNames, requiredNames }
}

async function copyPackageWithoutNestedModules(
  source: string,
  destination: string,
): Promise<void> {
  await cp(source, destination, {
    dereference: true,
    filter: (candidate) => {
      const relative = path.relative(source, candidate)
      return (
        relative !== 'node_modules' &&
        !relative.startsWith(`node_modules${path.sep}`)
      )
    },
    recursive: true,
  })
}

async function resolveRuntimeRoots(params: {
  readonly projectRoot: string
  readonly rootPackages: readonly string[]
}): Promise<{
  readonly pending: string[]
  readonly rootVersions: Record<string, string>
}> {
  const pending: string[] = []
  const rootVersions: Record<string, string> = {}

  for (const packageName of [...new Set(params.rootPackages)].sort()) {
    assertPackageName(packageName)
    const packageRoot = await resolveInstalledPackage({
      dependencyName: packageName,
      issuerRoot: params.projectRoot,
      projectRoot: params.projectRoot,
    })
    if (!packageRoot) {
      throw new Error(`Root package ${packageName} is not installed`)
    }

    const manifest = await readManifest(packageRoot)
    if (typeof manifest.version !== 'string' || !manifest.version) {
      throw new Error(`Root package ${packageName} has no installed version`)
    }
    rootVersions[packageName] = manifest.version
    pending.push(packageRoot)
  }

  return { pending, rootVersions }
}

async function enqueuePackageDependencies(params: {
  readonly manifest: PackageManifest
  readonly packageRoot: string
  readonly pending: string[]
  readonly projectRoot: string
}): Promise<void> {
  const { manifest, packageRoot, pending, projectRoot } = params
  const { optionalNames, requiredNames } =
    collectDependencyRequirements(manifest)

  for (const dependencyName of [...requiredNames, ...optionalNames]) {
    const dependencyRoot = await resolveInstalledPackage({
      dependencyName,
      issuerRoot: packageRoot,
      projectRoot,
    })
    if (dependencyRoot) {
      pending.push(dependencyRoot)
      continue
    }
    if (requiredNames.has(dependencyName)) {
      throw new Error(
        `Required dependency ${dependencyName} for ${manifest.name ?? packageRoot} is not installed`,
      )
    }
  }
}

async function copyRuntimeClosure(params: {
  readonly absoluteOutputRoot: string
  readonly pending: string[]
  readonly projectRoot: string
}): Promise<number> {
  const { absoluteOutputRoot, pending, projectRoot } = params
  const visited = new Set<string>()

  while (pending.length > 0) {
    const packageRoot = pending.pop()
    if (!packageRoot || visited.has(packageRoot)) continue
    visited.add(packageRoot)

    const relativePackageRoot = path.relative(projectRoot, packageRoot)
    if (
      relativePackageRoot.startsWith('..') ||
      !relativePackageRoot.split(path.sep).includes('node_modules')
    ) {
      throw new Error(`Installed package escapes source tree: ${packageRoot}`)
    }

    const manifest = await readManifest(packageRoot)
    const destination = path.join(absoluteOutputRoot, relativePackageRoot)
    await mkdir(path.dirname(destination), { recursive: true })
    await copyPackageWithoutNestedModules(packageRoot, destination)
    await enqueuePackageDependencies({
      manifest,
      packageRoot,
      pending,
      projectRoot,
    })
  }

  return visited.size
}

/**
 * Copies the declared production external packages and their installed
 * transitive dependency closure into a standalone directory alongside a
 * synthetic `package.json`.
 */
export async function extractRuntimeDependencies(
  options: ExtractRuntimeDependenciesOptions,
): Promise<ExtractRuntimeDependenciesResult> {
  const absoluteSourceModules = path.resolve(options.sourceModules)
  const projectRoot = path.dirname(absoluteSourceModules)
  const absoluteOutputRoot = path.resolve(options.outputRoot)
  const outputModules = path.join(absoluteOutputRoot, 'node_modules')

  const { pending, rootVersions } = await resolveRuntimeRoots({
    projectRoot,
    rootPackages: options.rootPackages,
  })

  await rm(absoluteOutputRoot, { force: true, recursive: true })
  await mkdir(outputModules, { recursive: true })

  const packageCount = await copyRuntimeClosure({
    absoluteOutputRoot,
    pending,
    projectRoot,
  })

  await writeFile(
    path.join(absoluteOutputRoot, PACKAGE_MANIFEST),
    `${JSON.stringify({ dependencies: rootVersions, private: true }, null, 2)}\n`,
  )

  return { packageCount, rootVersions }
}

/**
 * Runs `typeferry package-runtime` against configured application externals or
 * explicit `--roots-file` / `--root` inputs.
 */
export async function runPackageRuntime(
  config: ResolvedApplicationConfig,
  options: RunPackageRuntimeOptions,
): Promise<ExtractRuntimeDependenciesResult> {
  const sourceModules = path.resolve(
    config.root,
    options.source ?? 'node_modules',
  )
  const outputRoot = path.resolve(config.root, options.output)

  let fileRoots: string[] = []
  if (options.rootsFile !== undefined) {
    const parsed: unknown = JSON.parse(
      await readFile(path.resolve(config.root, options.rootsFile), 'utf8'),
    )
    if (
      !Array.isArray(parsed) ||
      !parsed.every((name): name is string => typeof name === 'string')
    ) {
      throw new Error('The roots file must contain an array of package names')
    }
    fileRoots = parsed
  }

  const configuredDefaults = config.build.server.external.filter(
    (name) => name !== 'vite',
  )
  const rootPackages =
    fileRoots.length > 0 || (options.roots && options.roots.length > 0)
      ? [...fileRoots, ...(options.roots ?? [])]
      : configuredDefaults

  if (rootPackages.length === 0) {
    throw new Error(
      'No runtime root packages were specified via --roots-file, --root, or build.server.external',
    )
  }

  const result = await extractRuntimeDependencies({
    outputRoot,
    rootPackages,
    sourceModules,
  })
  process.stdout.write(`Copied ${result.packageCount} runtime packages.\n`)
  return result
}
