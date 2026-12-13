import { access, rm } from 'node:fs/promises'
import path from 'node:path'

import { build as buildServer } from 'esbuild'
import { build as buildClient } from 'vite'

import type { ApplicationTarget, ResolvedApplicationConfig } from './config'
import { buildPwaServiceWorker } from './pwa-build'
import { checkServerBundleSyntax, createServerBuildOptions } from './server-build'
import { assertRequiredEntryPoints } from './template-reference'
import { createViteConfig } from './vite-config'

export async function runBuild(
  config: ResolvedApplicationConfig,
  target: ApplicationTarget = 'web',
): Promise<void> {
  if (target === 'ios') {
    await assertRequiredEntryPoints(config, { includeServer: false })
    await buildClient(createViteConfig(config, 'build', target))
    await access(path.join(config.root, config.paths.output, 'ios-web', 'index.html'))
    await config.extensions.afterBuild?.({ target })
    return
  }

  await assertRequiredEntryPoints(config)

  await rm(path.join(config.root, config.paths.output), {
    force: true,
    recursive: true,
  })

  const serverBuildOptions = createServerBuildOptions(config)

  await Promise.all([
    buildClient(createViteConfig(config, 'build')),
    buildServer(serverBuildOptions),
  ])

  if (typeof serverBuildOptions.outfile === 'string') {
    await checkServerBundleSyntax(serverBuildOptions.outfile)
  }

  await buildPwaServiceWorker(config, target)

  await config.extensions.afterBuild?.({ target })
}
