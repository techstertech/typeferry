import path from 'node:path'

import { createMigrationFile } from '../mongodb/migration-scaffold'
import type { ResolvedApplicationConfig } from './config'

export interface RunMigrateCreateOptions {
  readonly name: string
  readonly dir?: string | undefined
  readonly importPath?: string | undefined
  readonly symbol?: string | undefined
  readonly timestamp?: number | undefined
}

export async function runMigrateCreate(
  config: ResolvedApplicationConfig,
  options: RunMigrateCreateOptions,
): Promise<{
  readonly filePath: string
  readonly fileName: string
  readonly indexPath: string
  readonly timestamp: number
  readonly slug: string
}> {
  const configuredDir = options.dir ?? config.migrations.dir
  const resolvedDir = path.isAbsolute(configuredDir)
    ? configuredDir
    : path.resolve(config.root, configuredDir)

  const created = await createMigrationFile({
    name: options.name,
    dir: resolvedDir,
    importPath: options.importPath ?? config.migrations.importPath,
    symbol: options.symbol ?? config.migrations.symbol,
    ...(options.timestamp !== undefined
      ? { timestamp: options.timestamp }
      : {}),
  })

  const relativeFile = path.relative(config.root, created.filePath)
  const relativeIndex = path.relative(config.root, created.indexPath)

  process.stdout.write(`Created migration ${relativeFile}\n`)
  process.stdout.write(`Updated migration index ${relativeIndex}\n`)

  return created
}
