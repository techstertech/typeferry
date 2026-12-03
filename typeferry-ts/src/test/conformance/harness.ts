/**
 * Shared EJSON rehydration and schema-adapter helpers for `TFTest IR v1`
 * conformance suites in `typeferry-ts`.
 */

import { EJSON } from '../../ejson'
import { SchemaValidationError } from '../../utils'

// ---------------------------------------------------------------------------
// EJSON tagged-value rehydration
// ---------------------------------------------------------------------------

/** Custom type factory used when IR unit tables register custom types. */
class FixtureCustom {
  private readonly _name: string
  private readonly _inner: unknown

  constructor(name: string, inner: unknown) {
    this._name = name
    this._inner = inner
  }

  typeName(): string {
    return this._name
  }

  toJSONValue(): unknown {
    return this._inner
  }
}

const REGISTERED_CUSTOM_TYPES = new Set<string>()

/** Registers fixture-scoped EJSON custom types idempotently. */
export function registerCustomTypes(names: string[]): void {
  for (const name of names) {
    if (REGISTERED_CUSTOM_TYPES.has(name)) continue
    REGISTERED_CUSTOM_TYPES.add(name)
    EJSON.addType(name, (payload: unknown) => new FixtureCustom(name, payload))
  }
}

/** Rehydrates a language-neutral tagged EJSON node into a native JS value. */
export function rehydrate(node: any): unknown {
  switch (node.__kind) {
    case 'null':
      return null
    case 'bool':
      return node.value
    case 'int':
      return node.value
    case 'float':
      return node.value
    case 'string':
      return node.value
    case 'array':
      return node.items.map(rehydrate)
    case 'object': {
      const out: Record<string, unknown> = {}
      for (const [key, value] of node.entries) out[key] = rehydrate(value)
      return out
    }
    case 'date':
      return new Date(node.millis)
    case 'binary':
      return EJSON.parse(`{"$binary":"${node.base64}"}`)
    case 'regex':
      return new RegExp(node.source, node.flags.replace(/[^gimuy]/g, ''))
    case 'inf_nan':
      if (node.sign === 0) return Number.NaN
      if (node.sign === 1) return Number.POSITIVE_INFINITY
      return Number.NEGATIVE_INFINITY
    case 'custom':
      return new FixtureCustom(node.type, rehydrate(node.inner))
    default:
      throw new Error(`unknown __kind: ${node.__kind}`)
  }
}

/**
 * Produces a Zod-compatible schema adapter that rejects all inputs with the
 * declared `TFTest IR v1` issue list.
 */
export function buildSchema(spec: any): any {
  if (!spec || !spec.reject_all) return undefined
  const issues: Array<{ path: string[]; message: string }> = spec.issues ?? []

  return {
    safeParse(_value: unknown) {
      const formatted = issues.map(
        (i: { path: string[]; message: string }) =>
          `${i.path.join('.')}: ${i.message}`,
      )
      void new SchemaValidationError(
        `Invalid Params: ${formatted.join(', ')}`,
        formatted,
      )

      return {
        success: false,
        error: {
          issues: issues.map(i => ({
            path: i.path,
            message: i.message,
          })),
        },
      }
    },
  }
}
