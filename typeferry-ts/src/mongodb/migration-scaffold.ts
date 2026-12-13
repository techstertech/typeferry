import { existsSync, readdirSync } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'

export const DEFAULT_MIGRATIONS_DIR = 'server/migrations' as const
export const DEFAULT_MIGRATOR_IMPORT_PATH = '@/server/migrator' as const
export const DEFAULT_MIGRATOR_SYMBOL = 'Migrator' as const

const MIGRATION_SOURCE_PATTERN = /^\d+[-_].*\.(?:js|ts|mjs|cjs|mts|cts)$/u
const MIGRATION_SPEC_PATTERN = /\.(?:integration|unit|browser)\.spec\.|\.test\./u

export interface CreateMigrationFileOptions {
  readonly name: string
  readonly dir: string
  readonly importPath?: string | undefined
  readonly symbol?: string | undefined
  readonly timestamp?: number | undefined
}

export interface CreatedMigrationFile {
  readonly filePath: string
  readonly fileName: string
  readonly indexPath: string
  readonly timestamp: number
  readonly slug: string
}

/**
 * Identifies timestamped migration modules while excluding barrel files,
 * helper utilities, and adjacent test files.
 */
export function isMigrationSourceFilename(filename: string): boolean {
  const baseName = path.basename(filename)
  if (baseName.endsWith('.d.ts')) return false

  return (
    MIGRATION_SOURCE_PATTERN.test(baseName) &&
    !MIGRATION_SPEC_PATTERN.test(baseName)
  )
}

/**
 * Lists sorted executable migration file paths inside `directory`.
 */
export function listMigrationFiles(directory: string): string[] {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- consumer-configured migrations directory
  if (!existsSync(directory)) {
    return []
  }

  // eslint-disable-next-line security/detect-non-literal-fs-filename -- consumer-configured migrations directory
  return readdirSync(directory)
    .filter(isMigrationSourceFilename)
    .sort((left, right) => left.localeCompare(right))
    .map(fileName => path.join(directory, fileName))
}

/**
 * Normalizes a human-readable migration title into a kebab-case file slug.
 */
export function toMigrationSlug(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')

  if (!slug) {
    throw new Error(
      'Migration name must contain at least one ASCII letter or digit.',
    )
  }

  return slug
}

/**
 * Appends one migration module import to `index.ts` without rewriting or
 * reordering existing historical imports.
 */
export function addMigrationImport(
  indexContent: string,
  filenameOrSpecifier: string,
): string {
  const normalizedBase = path.basename(
    filenameOrSpecifier,
    path.extname(filenameOrSpecifier),
  )
  const specifier = filenameOrSpecifier.startsWith('./')
    ? filenameOrSpecifier
    : `./${normalizedBase}`
  const importLine = `import '${specifier}'`
  const existingLines = indexContent
    .trimEnd()
    .split('\n')
    .filter(Boolean)

  if (!existingLines.includes(importLine)) {
    existingLines.push(importLine)
  }

  return `${existingLines.join('\n')}\n`
}

/**
 * Generates an ordered static barrel `index.ts` body from migration filenames.
 */
export function generateMigrationIndexContent(
  filenames: readonly string[],
): string {
  const imports = filenames
    .filter(isMigrationSourceFilename)
    .sort((left, right) => left.localeCompare(right))
    .map(file => {
      const stem = path.basename(file, path.extname(file))
      return `import './${stem}'`
    })

  return imports.length > 0 ? `${imports.join('\n')}\n` : ''
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

/**
 * Creates a timestamped migration TypeScript module and appends it to `index.ts`.
 */
export async function createMigrationFile(
  options: CreateMigrationFileOptions,
): Promise<CreatedMigrationFile> {
  const importPath = (
    options.importPath ?? DEFAULT_MIGRATOR_IMPORT_PATH
  ).trim()
  const symbol = (options.symbol ?? DEFAULT_MIGRATOR_SYMBOL).trim()

  if (!importPath) {
    throw new Error('Migration importPath must not be empty.')
  }
  if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(symbol)) {
    throw new Error('Migration symbol must be a valid TypeScript identifier.')
  }

  const timestamp = options.timestamp ?? Date.now()
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0) {
    throw new Error('Migration timestamp must be a positive safe integer.')
  }

  const slug = toMigrationSlug(options.name)
  const fileName = `${timestamp}-${slug}.ts`
  const filePath = path.resolve(options.dir, fileName)
  const indexPath = path.join(options.dir, 'index.ts')

  // eslint-disable-next-line security/detect-non-literal-fs-filename -- consumer-configured migrations directory
  await fs.mkdir(options.dir, { recursive: true })

  const contents = [
    `import { ${symbol} } from '${importPath}'`,
    '',
    `${symbol}.addMigration(${timestamp}, '${slug}', async () => {})`,
    '',
  ].join('\n')

  // eslint-disable-next-line security/detect-non-literal-fs-filename -- deterministic migration target path
  await fs.writeFile(filePath, contents, { encoding: 'utf8', flag: 'wx' })

  let existingIndex = ''
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- barrel file in migrations directory
    existingIndex = await fs.readFile(indexPath, 'utf8')
  } catch (error) {
    if (!isMissingFileError(error)) {
      throw error
    }
  }

  // eslint-disable-next-line security/detect-non-literal-fs-filename -- barrel file in migrations directory
  await fs.writeFile(indexPath, addMigrationImport(existingIndex, fileName), 'utf8')

  return {
    filePath,
    fileName,
    indexPath,
    timestamp,
    slug,
  }
}
