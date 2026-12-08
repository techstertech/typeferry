import { readFileSync } from 'node:fs'
import { access } from 'node:fs/promises'
import path from 'node:path'

import type { ResolvedApplicationConfig } from './config'

/**
 * Canonical TypeFerry GitHub repository URL.
 */
export const TYPEFERRY_REPOSITORY_URL =
  'https://github.com/techstertech/typeferry'

/**
 * Relative path to the bundled offline agent guide inside consumer
 * installations.
 */
export const PACKAGED_AGENT_GUIDE_PATH = 'node_modules/typeferry/dist/AGENTS.md'

/**
 * Environment variable disabling non-error CLI template reference notices.
 */
export const DISABLE_TEMPLATE_NOTICE_ENV_VAR = 'TYPEFERRY_NO_TEMPLATE_NOTICE'

const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u
const TRUTHY_ENV_VALUES = new Set(['1', 'true'])

let cachedPackageVersion: string | undefined
let hasLoadedPackageVersion = false

/**
 * Reads and caches the installed TypeFerry package semver version from its
 * package manifest, returning `undefined` if unavailable or invalid.
 */
export function getInstalledTypeFerryVersion(): string | undefined {
  if (hasLoadedPackageVersion) {
    return cachedPackageVersion
  }

  hasLoadedPackageVersion = true

  try {
    const manifestUrl = new URL('../../package.json', import.meta.url)
    const parsed = JSON.parse(readFileSync(manifestUrl, 'utf8')) as {
      readonly version?: unknown
    }

    if (
      typeof parsed.version === 'string' &&
      SEMVER_PATTERN.test(parsed.version)
    ) {
      cachedPackageVersion = parsed.version
    }
  } catch {
    cachedPackageVersion = undefined
  }

  return cachedPackageVersion
}

/**
 * Returns the version-pinned GitHub template URL for the installed TypeFerry
 * release, falling back to `main` when no valid semver version is provided.
 */
export function getTemplateReferenceUrl(
  version: string | undefined = getInstalledTypeFerryVersion(),
): string {
  const ref =
    version !== undefined && SEMVER_PATTERN.test(version)
      ? `v${version}`
      : 'main'

  return `${TYPEFERRY_REPOSITORY_URL}/tree/${ref}/template`
}

/**
 * Formats a concise single-line notice directing users and AI coding agents to
 * the bundled offline guide and version-pinned template reference.
 */
export function formatTemplateReferenceNotice(
  version: string | undefined = getInstalledTypeFerryVersion(),
): string {
  const templateUrl = getTemplateReferenceUrl(version)

  return `TypeFerry reference: follow the template at ${templateUrl} and read ${PACKAGED_AGENT_GUIDE_PATH}.`
}

/**
 * Returns `true` unless running in CI or explicitly suppressed via
 * `TYPEFERRY_NO_TEMPLATE_NOTICE`.
 */
export function shouldEmitTemplateReferenceNotice(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const ciValue = env['CI']?.trim().toLowerCase()
  const optOutValue = env[DISABLE_TEMPLATE_NOTICE_ENV_VAR]?.trim().toLowerCase()

  if (ciValue !== undefined && TRUTHY_ENV_VALUES.has(ciValue)) {
    return false
  }

  if (optOutValue !== undefined && TRUTHY_ENV_VALUES.has(optOutValue)) {
    return false
  }

  return true
}

/**
 * Error thrown when required conventional application entry points are missing.
 */
export class MissingEntryPointsError extends Error {
  readonly missingFiles: readonly string[]

  constructor(missingFiles: readonly string[], message: string) {
    super(message)
    this.name = 'MissingEntryPointsError'
    this.missingFiles = [...missingFiles]
  }
}

/**
 * Options for validating conventional application entry points.
 */
export interface RequiredEntryPointOptions {
  readonly includeServer?: boolean | undefined
}

/**
 * Verifies that required conventional application entry points exist and
 * throws an actionable error with the template reference when any are missing.
 */
export async function assertRequiredEntryPoints(
  config: ResolvedApplicationConfig,
  options: RequiredEntryPointOptions = {},
): Promise<void> {
  const includeServer = options.includeServer ?? true
  const clientDirectory = config.paths.client.replaceAll('\\', '/')
  const serverDirectory = config.paths.server.replaceAll('\\', '/')
  const requiredFiles = [
    path.posix.join(clientDirectory, 'index.html'),
    ...(includeServer ? [path.posix.join(serverDirectory, 'index.ts')] : []),
  ]

  const missing: string[] = []

  await Promise.all(
    requiredFiles.map(async relativeFile => {
      try {
        await access(path.join(config.root, relativeFile))
      } catch {
        missing.push(relativeFile)
      }
    }),
  )

  if (missing.length > 0) {
    missing.sort()
    throw new MissingEntryPointsError(
      missing,
      `Missing required TypeFerry entry point(s): ${missing.join(', ')}. ${formatTemplateReferenceNotice()}`,
    )
  }
}
