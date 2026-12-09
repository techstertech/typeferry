import type { z } from 'zod'

export type AnyFunction = (...args: any[]) => any | Promise<any>

export type ServerMethodDefinition<
  Schema extends z.ZodTypeAny | z.ZodUndefined = z.ZodUndefined,
  Result = any,
> = (
  // eslint-disable-next-line @typescript-eslint/no-invalid-void-type -- void union allows parameter omission
  params: Schema extends z.ZodUndefined ? CallOptions | void : z.input<Schema>,
  // eslint-disable-next-line @typescript-eslint/no-invalid-void-type -- void union allows parameter omission
  options: Schema extends z.ZodUndefined ? void : CallOptions | void,
) => Promise<Result>

/** Allows flat method definitions, nested namespace objects, or deeply nested. */
export type ServerMethods = {
  [key: string]: AnyMethodLike | ServerMethodNode
}

/** Any callable that returns a promise — loose constraint for method shapes. */
type AnyMethodLike = (...args: never[]) => Promise<unknown>

/** Recursive namespace node: methods or further nested namespaces. */
type ServerMethodNode = {
  [key: string]: AnyMethodLike | ServerMethodNode
}

export type MethodParams<T = any> = T

export type CallOptions = {
  /**
   * Cancels local waiting and delivery; a sent operation may still run remotely.
   */
  signal?: AbortSignal
  http?: boolean
  timeout?: number
  httpFallback?: boolean
  ignoreInit?: boolean
  maxRetries?: number
  delayBetweenRetriesMs?: number
}

type DepthPrev = [never, 0, 1, 2, 3, 4, 5, 6, 7]

type IsAny<T> = 0 extends 1 & T ? true : false

type IsExactCallOptions<T> = [Exclude<T, undefined | void>] extends [never]
  ? false
  : IsAny<Exclude<T, undefined | void>> extends true
    ? false
    : [keyof CallOptions] extends [keyof Exclude<T, undefined | void>]
      ? [keyof Exclude<T, undefined | void>] extends [keyof CallOptions]
        ? [Exclude<T, undefined | void>] extends [CallOptions]
          ? [CallOptions] extends [Exclude<T, undefined | void>]
            ? true
            : false
          : false
        : false
      : false

interface RpcMethodContract<
  Params,
  Result,
  HasParams extends boolean,
  OptionalParams extends boolean,
> {
  readonly params: Params
  readonly result: Result
  readonly hasParams: HasParams
  readonly optionalParams: OptionalParams
}

type ExtractRpcMethodContract<Fn> = Fn extends (
  ...args: never[]
) => Promise<infer Result>
  ? Parameters<Fn> extends []
    ? RpcMethodContract<undefined, Result, false, true>
    : Parameters<Fn> extends [(infer First)?]
      ? IsExactCallOptions<First> extends true
        ? RpcMethodContract<undefined, Result, false, true>
        : RpcMethodContract<
            First,
            Result,
            true,
            [] extends Parameters<Fn>
              ? true
              : undefined extends First
                ? true
                : false
          >
      : Parameters<Fn> extends [(infer First)?, (infer Second)?, ...unknown[]]
        ? IsExactCallOptions<First> extends true
          ? [Second] extends [void]
            ? RpcMethodContract<undefined, Result, false, true>
            : RpcMethodContract<
                First,
                Result,
                true,
                [] extends Parameters<Fn>
                  ? true
                  : undefined extends First
                    ? true
                    : false
              >
          : RpcMethodContract<
              First,
              Result,
              true,
              [] extends Parameters<Fn>
                ? true
                : undefined extends First
                  ? true
                  : false
            >
        : RpcMethodContract<unknown, Result, true, true>
  : never

type ExtractMethodPath<T, Depth extends number = 7> = Depth extends 0
  ? never
  : {
      [K in keyof T]: K extends string
        ? string extends K
          ? never
          : T[K] extends (...args: never[]) => unknown
            ? T[K] extends (...args: never[]) => Promise<unknown>
              ? K
              : never
            : T[K] extends object
              ? `${K}.${ExtractMethodPath<T[K], DepthPrev[Depth]>}`
              : never
        : never
    }[keyof T]

/**
 * Extracts every dotted RPC method path from a typed `ServerMethods` schema.
 *
 * Skips index signatures (`string extends keyof T`) so untyped `ServerMethods`
 * evaluates to `never`, allowing untyped clients to retain raw string calls.
 */
export type MethodPath<
  T extends ServerMethods,
  Depth extends number = 7,
> = ExtractMethodPath<T, Depth>

/**
 * Resolves the method function signature at a dotted RPC path within `T`.
 */
export type MethodAtPath<
  T,
  P extends string,
> = P extends `${infer Head}.${infer Rest}`
  ? Head extends keyof T
    ? MethodAtPath<T[Head], Rest>
    : never
  : P extends keyof T
    ? T[P]
    : never

/**
 * Extracts the network parameter type for the method at dotted path `P`.
 *
 * Evaluates to `undefined` for zero-parameter methods.
 */
export type MethodParamsOf<
  T extends ServerMethods,
  P extends MethodPath<T>,
> = ExtractRpcMethodContract<MethodAtPath<T, P>> extends RpcMethodContract<
  infer Params,
  unknown,
  boolean,
  boolean
>
  ? Params
  : never

/**
 * Extracts the resolved return type for the method at dotted path `P`.
 */
export type MethodResultOf<
  T extends ServerMethods,
  P extends MethodPath<T>,
> = ExtractRpcMethodContract<MethodAtPath<T, P>> extends RpcMethodContract<
  unknown,
  infer Result,
  boolean,
  boolean
>
  ? Result
  : never

/**
 * Indicates whether the method at dotted path `P` requires a parameter value.
 */
export type MethodRequiresParams<
  T extends ServerMethods,
  P extends MethodPath<T>,
> = ExtractRpcMethodContract<MethodAtPath<T, P>> extends RpcMethodContract<
  unknown,
  unknown,
  infer HasParams,
  infer OptionalParams
>
  ? HasParams extends true
    ? OptionalParams extends true
      ? false
      : true
    : false
  : false

/**
 * Computes the trailing argument tuple `(params?, options?)` for calling the
 * method at dotted path `P` via `client.call` or `client.void`.
 */
export type MethodCallArgs<
  T extends ServerMethods,
  P extends MethodPath<T>,
> = ExtractRpcMethodContract<MethodAtPath<T, P>> extends RpcMethodContract<
  infer Params,
  unknown,
  infer HasParams,
  infer OptionalParams
>
  ? HasParams extends false
    ? [params?: undefined, options?: CallOptions]
    : OptionalParams extends true
      ? [params?: Params, options?: CallOptions]
      : [params: Params, options?: CallOptions]
  : never
