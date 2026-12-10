import { randomUUID } from 'node:crypto'

const DEFAULT_TEST_MONGO_RUN_ID_SYMBOL = Symbol.for(
  'typeferry.test.mongoRunId',
)
const TEST_DATABASE_NAME_PATTERN = /(?:^|[-_])test(?:[-_]|$)/i

const CI_RUN_ID_ENV_KEYS = [
  'CI_DATABASE_RUN_ID',
  'FORGEJO_RUN_ID',
  'FORGEJO_RUN_NUMBER',
  'GITHUB_RUN_ID',
  'GITHUB_RUN_NUMBER',
] as const

type CiRunIdEnvKey = (typeof CI_RUN_ID_ENV_KEYS)[number]

/** Environment keys consulted when resolving an isolated MongoDB test URI. */
export type TestMongoEnv = Partial<
  Record<'CI' | 'MONGO_URI_TEST' | 'VITEST_POOL_ID' | CiRunIdEnvKey, string>
>

export type TestMongoEnvSource = NodeJS.ProcessEnv | TestMongoEnv

export type TestMongoGlobal = typeof globalThis & Record<string | symbol, unknown>

/** Structural subset of a MongoDB `Db` needed for test isolation cleanup. */
export interface MongoTestDatabaseLike {
  readonly databaseName: string
  listCollections(filter?: Record<string, unknown>): {
    toArray(): Promise<Array<{ readonly name: string }>>
  }
  collection(name: string): {
    deleteMany(filter: Record<string, unknown>): Promise<unknown>
  }
  dropDatabase(): Promise<unknown>
}

/** Structural subset of a Mongoose `Connection` needed for test isolation. */
export interface MongoTestConnectionLike {
  readonly db?: MongoTestDatabaseLike | undefined
  readonly collections?: Record<string, { dropIndexes(): Promise<unknown> }>
  readonly models?: Record<string, { ensureIndexes(): Promise<unknown> }>
}

const isCi = (env: TestMongoEnvSource): boolean => Boolean(env.CI)

const getPoolId = (env: TestMongoEnvSource): string => env.VITEST_POOL_ID ?? '0'

const getConfiguredRunId = (env: TestMongoEnvSource): string | null =>
  CI_RUN_ID_ENV_KEYS.map((key) => env[key]).find(Boolean) ?? null

const getDatabaseName = (uri: string): string =>
  decodeURIComponent(new URL(uri).pathname.slice(1))

/**
 * Requires an explicit disposable database name containing a word-bounded
 * `test` marker before connecting or deleting any MongoDB data.
 */
export function assertTestDatabaseName(databaseName: string): void {
  if (!databaseName) {
    throw new Error('Integration tests require an explicit test database name')
  }
  if (!TEST_DATABASE_NAME_PATTERN.test(databaseName)) {
    throw new Error('Integration tests require a database with a test name')
  }
}

function withDatabaseName(uri: string, databaseName: string): string {
  const parsedUri = new URL(uri)
  parsedUri.pathname = `/${databaseName}`
  return parsedUri.toString()
}

/**
 * Returns one stable CI run identifier per worker process while honoring
 * CI runner environment variables when provided.
 */
export function getOrCreateCiRunId(
  globalObject: TestMongoGlobal,
  env: TestMongoEnvSource,
): string {
  const configuredRunId = getConfiguredRunId(env)
  if (configuredRunId) return configuredRunId

  const existing = globalObject[DEFAULT_TEST_MONGO_RUN_ID_SYMBOL]
  if (typeof existing === 'string' && existing.length > 0) {
    return existing
  }

  const generatedRunId = randomUUID().replaceAll('-', '')
  globalObject[DEFAULT_TEST_MONGO_RUN_ID_SYMBOL] = generatedRunId
  return generatedRunId
}

/**
 * Resolves the MongoDB URI for integration tests. Local runs use `MONGO_URI_TEST`
 * or `defaultUri`; CI runs append a run-and-worker namespace so workers never
 * share mutable databases or stale indexes.
 */
export function getTestMongoUri(
  env: TestMongoEnvSource,
  defaultUri: string,
  globalObject: TestMongoGlobal = globalThis,
): string {
  const baseUri = env.MONGO_URI_TEST ?? defaultUri
  const baseDatabaseName = getDatabaseName(baseUri)
  assertTestDatabaseName(baseDatabaseName)

  if (!isCi(env)) return baseUri
  const runId = getOrCreateCiRunId(globalObject, env)
  return withDatabaseName(
    baseUri,
    `${baseDatabaseName}-${runId}-${getPoolId(env)}`,
  )
}

/**
 * Local runs reuse one database between sessions and must drop stale indexes;
 * CI workers use fresh run-scoped databases.
 */
export function shouldDropStaleIndexes(env: TestMongoEnvSource): boolean {
  return !isCi(env)
}

function requireTestDatabase(
  connection: MongoTestConnectionLike,
): MongoTestDatabaseLike {
  const database = connection.db
  if (!database) throw new Error('Test database is unavailable')

  assertTestDatabaseName(database.databaseName)
  return database
}

/**
 * Clears every non-system collection in the connected disposable database
 * while preserving collection indexes.
 */
export async function clearTestMongoDatabase(
  connection: MongoTestConnectionLike,
): Promise<void> {
  const database = requireTestDatabase(connection)
  const collections = await database
    .listCollections({ type: 'collection' })
    .toArray()

  await Promise.all(
    collections
      .filter((collection) => !collection.name.startsWith('system.'))
      .map((collection) => database.collection(collection.name).deleteMany({})),
  )
}

/**
 * Drops the disposable integration test database after validating its test marker.
 */
export async function dropTestMongoDatabase(
  connection: MongoTestConnectionLike,
): Promise<void> {
  await requireTestDatabase(connection).dropDatabase()
}
