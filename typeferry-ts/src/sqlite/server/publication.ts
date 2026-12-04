import type { SqliteLivePublicationDescriptor, SqliteLiveRow } from '../types'
import type {
  SqliteLivePublicationConfig,
  SqliteLivePublicationDefinition,
} from './types'

const SQLITE_TABLE_IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u
const RESERVED_SQLITE_PREFIX = 'sqlite_'
const RESERVED_TYPEFERRY_PREFIX = '__tf_'

/**
 * Validates that a SQLite table name is a safe unquoted identifier in `main`
 * and does not target SQLite internal or TypeFerry temporary namespaces.
 */
export function assertValidSqliteTableName(tableName: string): string {
  if (!SQLITE_TABLE_IDENTIFIER_PATTERN.test(tableName)) {
    throw new Error(
      `Invalid SQLite table name "${tableName}". Table names must match /^[A-Za-z_][A-Za-z0-9_]*$/.`,
    )
  }

  const normalized = tableName.toLowerCase()
  if (
    normalized.startsWith(RESERVED_SQLITE_PREFIX) ||
    normalized.startsWith(RESERVED_TYPEFERRY_PREFIX)
  ) {
    throw new Error(
      `SQLite table name "${tableName}" uses a reserved system prefix.`,
    )
  }

  return tableName
}

/**
 * Normalizes and deduplicates a non-empty list of watched SQLite table names.
 */
export function normalizeWatchedTables(
  tables: readonly string[],
  publicationName: string,
): readonly string[] {
  if (tables.length === 0) {
    throw new Error(
      `SQLite live publication "${publicationName}" must declare at least one watched table.`,
    )
  }

  const uniqueTables = new Set<string>()

  for (const table of tables) {
    uniqueTables.add(assertValidSqliteTableName(table))
  }

  return [...uniqueTables]
}

/**
 * Binds a browser-safe SQLite publication descriptor to its server-owned query.
 */
export function defineSqliteLivePublication<
  const TName extends string,
  TArgs,
  TScope,
  TRow extends SqliteLiveRow,
>(
  descriptor: SqliteLivePublicationDescriptor<TName, TArgs, TRow>,
  config: SqliteLivePublicationConfig<TArgs, TScope, TRow>,
): SqliteLivePublicationDefinition<typeof descriptor> {
  if (!descriptor.name || descriptor.name.length > 128) {
    throw new Error(
      'SQLite live publication name must be between 1 and 128 characters.',
    )
  }

  const tables = normalizeWatchedTables(config.tables, descriptor.name)

  return {
    descriptor,
    name: descriptor.name,
    tables,
    protected: config.protected ?? true,
    ordered: config.ordered ?? false,
    parseArgs(value: unknown): TArgs {
      return config.args.parse(value)
    },
    async authorize(context, args): Promise<TScope> {
      return config.authorize(context, args as TArgs)
    },
    query(db, scope, args): readonly TRow[] {
      return config.query(db, scope as TScope, args as TArgs)
    },
  }
}
