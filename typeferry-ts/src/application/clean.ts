import { rm } from 'node:fs/promises'
import path from 'node:path'

import type { ResolvedApplicationConfig } from './config'

export interface RunCleanOptions {
  readonly cacheOnly: boolean
}

/**
 * Resolves `typecheck.cacheDir` inside `config.root` and verifies root
 * containment before deleting cached build info.
 */
export function resolveTypecheckCacheDirectory(
  config: ResolvedApplicationConfig,
): string {
  const rootPath = path.resolve(config.root)
  const resolvedCache = path.resolve(rootPath, config.typecheck.cacheDir)
  const relative = path.relative(rootPath, resolvedCache)

  if (
    relative === '' ||
    relative.startsWith('..') ||
    path.isAbsolute(relative)
  ) {
    throw new Error(
      `Refusing to access typecheck cache outside application root: ${config.typecheck.cacheDir}`,
    )
  }

  return resolvedCache
}

/**
 * Removes TypeFerry build output, Vite dependency cache, and managed
 * typecheck incremental cache directories without failing when absent.
 */
export async function runClean(
  config: ResolvedApplicationConfig,
  options: RunCleanOptions,
): Promise<void> {
  const targets = [
    path.join(config.root, 'node_modules', '.vite'),
    resolveTypecheckCacheDirectory(config),
  ]

  if (!options.cacheOnly) {
    targets.push(path.join(config.root, config.paths.output))
  }

  await Promise.all(
    targets.map(target => rm(target, { force: true, recursive: true })),
  )
}
