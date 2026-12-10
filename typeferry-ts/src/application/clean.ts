import { rm } from 'node:fs/promises'
import path from 'node:path'

import type { ResolvedApplicationConfig } from './config'

export interface RunCleanOptions {
  readonly cacheOnly: boolean
}

/**
 * Removes TypeFerry build output and Vite dependency cache directories without
 * failing when targets are already absent.
 */
export async function runClean(
  config: ResolvedApplicationConfig,
  options: RunCleanOptions,
): Promise<void> {
  const targets = [path.join(config.root, 'node_modules', '.vite')]

  if (!options.cacheOnly) {
    targets.push(path.join(config.root, config.paths.output))
  }

  await Promise.all(
    targets.map(target => rm(target, { force: true, recursive: true })),
  )
}
