/**
 * @Sensitive class/method decorator — marks methods so parameters, results,
 * and errors are redacted from method telemetry.
 * @NonSensitive method decorator — overrides class-level @Sensitive for a specific method.
 *
 * @module typeferry/server/decorators/sensitive
 */

import {
  getOrCreateMethodMeta,
  getOrCreateNamespaceMeta,
  queueMethodUpdate,
} from './metadata'

/**
 * Redacts parameters, results, and errors from `METHOD_EXECUTION` and
 * `METHOD_ERROR` telemetry for all methods on a class or for a single method.
 * Individual methods on a `@Sensitive()` class can opt out with `@NonSensitive()`.
 */
export function Sensitive() {
  return function <T>(
    target: T,
    context: ClassDecoratorContext | ClassMethodDecoratorContext,
  ): T {
    if (context.kind === 'class') {
      const meta = getOrCreateNamespaceMeta(target as object)
      meta.sensitive = true
      return target
    }

    const key = String(context.name)

    queueMethodUpdate((Class) => {
      const meta = getOrCreateMethodMeta(Class, key)
      meta.sensitive = true
    })

    return target
  }
}

/**
 * Overrides class-level `@Sensitive()` for a specific method so telemetry
 * retains parameters and results.
 */
export function NonSensitive() {
  return function <T extends (...args: never[]) => unknown>(
    target: T,
    context: ClassMethodDecoratorContext,
  ): T {
    const key = String(context.name)

    queueMethodUpdate((Class) => {
      const meta = getOrCreateMethodMeta(Class, key)
      meta.sensitive = false
    })

    return target
  }
}
