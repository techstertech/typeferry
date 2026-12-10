import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'

import type { BuildOptions } from 'esbuild'

import type { ResolvedApplicationConfig } from './config'

const executeFile = promisify(execFile)

/**
 * Builds esbuild server options with `'vite'` always externalized plus UTF-8
 * output and preserved function names for stack traces.
 */
export function createServerBuildOptions(
  config: ResolvedApplicationConfig,
): BuildOptions {
  const external = Array.from(
    new Set(['vite', ...config.build.server.external]),
  )

  const buildOptions: BuildOptions = {
    bundle: true,
    charset: 'utf8',
    external,
    entryPoints: [
      path.join(config.root, config.paths.server, 'index.ts'),
    ],
    format: 'cjs',
    keepNames: true,
    outfile: path.join(
      config.root,
      config.paths.output,
      'server',
      'index.cjs',
    ),
    platform: 'node',
    sourcemap: config.build.sourceMaps,
    supported: { decorators: false },
    target: config.build.target,
  }

  return config.extensions.serverBuild?.(buildOptions) ?? buildOptions
}

/** Verifies the emitted Node.js server bundle parses cleanly via `node --check`. */
export async function checkServerBundleSyntax(
  bundlePath: string,
): Promise<void> {
  await executeFile(process.execPath, ['--check', bundlePath])
}
