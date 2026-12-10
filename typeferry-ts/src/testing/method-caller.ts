import type { ClientNodeContext, ClientNodeUser, Server } from '../server'

/** Minimal context accepted by in-process method test callers. */
export interface TestMethodContext extends Record<string, unknown> {
  readonly user?: unknown
}

/** Options configuring {@link createMethodCaller}. */
export interface CreateMethodCallerOptions {
  /** Whether to pass results through EJSON serialization (default: `true`). */
  readonly serialize?: boolean
  /** Whether to enforce `@Protected()` guards (default: `true`). */
  readonly enforceProtected?: boolean
  /** Optional custom user sanitizer for hydrated ORM/ODM documents. */
  readonly normalizeUser?: (
    user: unknown,
  ) => (ClientNodeUser & Record<string, unknown>) | undefined
}

/** Typed test caller signature produced by {@link createMethodCaller}. */
export type MethodCaller<
  TMethodResults extends Record<string, unknown> = Record<string, unknown>,
> = <Method extends string>(
  context: TestMethodContext,
  method: Method,
  params?: Readonly<Record<string, unknown>>,
) => Promise<
  Method extends keyof TMethodResults ? TMethodResults[Method] : unknown
>

/**
 * Converts hydrated document instances (such as Mongoose documents exposing
 * `.toObject()`) into plain enumerable objects before attaching them to a
 * test `ClientNode`.
 */
export function normalizeTestContextUser(
  user: unknown,
): (ClientNodeUser & Record<string, unknown>) | undefined {
  if (user === undefined || user === null) return undefined

  if (
    typeof user === 'object' &&
    'toObject' in user &&
    typeof (user as { toObject?: unknown }).toObject === 'function'
  ) {
    const plain: unknown = (user as { toObject: () => unknown }).toObject()
    if (!plain || typeof plain !== 'object' || Array.isArray(plain)) {
      throw new Error('Invalid test user document')
    }
    return { ...(plain as ClientNodeUser & Record<string, unknown>) }
  }

  if (typeof user !== 'object' || Array.isArray(user)) {
    throw new Error('Invalid test user object')
  }

  return { ...(user as ClientNodeUser & Record<string, unknown>) }
}

/**
 * Creates a reusable method caller delegating to `server.invoke(...)` with
 * normalized user context and EJSON round-trip serialization.
 */
export function createMethodCaller<
  TMethodResults extends Record<string, unknown> = Record<string, unknown>,
>(
  getServer: () => Server,
  options: CreateMethodCallerOptions = {},
): MethodCaller<TMethodResults> {
  const serialize = options.serialize ?? true
  const normalizeUser = options.normalizeUser ?? normalizeTestContextUser

  return async function callMethod<Method extends string>(
    context: TestMethodContext,
    method: Method,
    params: Readonly<Record<string, unknown>> = {},
  ) {
    const server = getServer()
    const { user: rawUser, ...restContext } = context
    const normalizedUser = normalizeUser(rawUser)
    const invocationContext: ClientNodeContext = {
      ...restContext,
      ...(normalizedUser !== undefined ? { user: normalizedUser } : {}),
    }

    return server.invoke<
      Method extends keyof TMethodResults ? TMethodResults[Method] : unknown
    >(method, params, {
      authenticated: Boolean(rawUser),
      context: invocationContext,
      serialize,
      ...(options.enforceProtected !== undefined
        ? { enforceProtected: options.enforceProtected }
        : {}),
    })
  }
}
