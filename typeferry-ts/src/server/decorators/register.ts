/**
 * Registers a decorator-based namespace class with TypeFerry.
 *
 * Reads WeakMap metadata from @Namespace, @Method, @Schema, @Use, @Protected,
 * @Cached decorators and calls `global.TypeFerry.addMethod()` for each method.
 *
 * @module typeferry/server/decorators/register
 */

import type { ClientNode } from '../client-node'
import type { MethodFunction, MethodOptions } from '../method'

import type { MethodMeta, NamespaceMeta } from './metadata'
import { METHOD_META, NAMESPACE_META } from './metadata'

/** Build a full method name from namespace prefix and method name */
function buildFullName(nsMeta: NamespaceMeta, meta: MethodMeta): string {
  return nsMeta.prefix ? `${nsMeta.prefix}.${meta.name}` : meta.name
}

/** Merge class-level and method-level options into MethodOptions */
function buildOptions(nsMeta: NamespaceMeta, meta: MethodMeta): MethodOptions {
  const isProtected = meta.protected ?? nsMeta.protected
  const isCached = meta.cached ?? nsMeta.cached
  const maxAge = meta.maxAge ?? (isCached ? nsMeta.maxAge : undefined)
  const isSensitive = meta.sensitive ?? nsMeta.sensitive ?? false

  return {
    ...(isProtected === undefined ? {} : { protected: isProtected }),
    ...(meta.middleware.length > 0 ? { middleware: meta.middleware } : {}),
    ...(meta.schema === undefined ? {} : { schema: meta.schema }),
    ...(isCached ? { cache: true } : {}),
    ...(maxAge === undefined ? {} : { maxAge }),
    ...(isSensitive ? { sensitive: true } : {}),
  }
}

/**
 * Wrap a decorator-style method (explicit client param) into TypeFerry's
 * `this`-based ClientNode binding.
 */
function wrapMethod(
  boundFn: (client: ClientNode, params: unknown) => unknown,
): MethodFunction {
  return function (this: ClientNode, params) {
    return boundFn(this, params)
  }
}

/**
 * Registers all decorated methods on a namespace class with TypeFerry.
 *
 * Creates a singleton instance, reads class/method metadata, wraps each method
 * to inject `ClientNode` as the first argument, and calls `global.TypeFerry.addMethod()`.
 *
 * @param Class - A class decorated with @Namespace and containing @Method members
 *
 * @example
 * ```ts
 * import { registerNamespace } from 'typeferry/server/decorators'
 * import { BoardMethods } from './boards'
 *
 * registerNamespace(BoardMethods)
 * ```
 */
export function registerNamespace(
  Class: new (...args: never[]) => unknown,
): void {
  const nsMeta = NAMESPACE_META.get(Class)
  if (!nsMeta) {
    throw new Error(
      `Class "${Class.name}" is missing @Namespace decorator. ` +
        'Add @Namespace(prefix) to register it as a TypeFerry namespace.',
    )
  }

  // Instantiate to get bound method references for TypeFerry registration
  const instance = new (Class as new () => Record<string, unknown>)()

  const methodsMap = METHOD_META.get(Class)
  if (!methodsMap?.size) {
    throw new Error(
      `Namespace "${nsMeta.prefix}" (${Class.name}) has no @Method-decorated members.`,
    )
  }

  const server = global.TypeFerry
  if (!server) {
    throw new Error('TypeFerry global server is not initialized')
  }

  for (const [propertyKey, meta] of methodsMap) {
    const originalFn = instance[propertyKey] as (
      client: ClientNode,
      params: unknown,
    ) => unknown

    if (typeof originalFn !== 'function') {
      throw new Error(
        `"${propertyKey}" on ${Class.name} is not a function — cannot register as TypeFerry method.`,
      )
    }

    server.addMethod(
      buildFullName(nsMeta, meta),
      wrapMethod(originalFn.bind(instance)),
      buildOptions(nsMeta, meta),
    )
  }
}
