import { afterEach, describe, expect, it } from 'vitest'

import {
  METHOD_META,
  NAMESPACE_META,
  PENDING_METHOD_UPDATES,
  getOrCreateMethodMeta,
} from './metadata'
import { NonSensitive, Sensitive } from './sensitive'

afterEach(() => {
  PENDING_METHOD_UPDATES.length = 0
})

describe('Sensitive and NonSensitive decorators', () => {
  it('sets sensitive=true on namespace metadata when applied to a class', () => {
    class SensitiveNamespace {}

    const context = {
      kind: 'class',
      name: 'SensitiveNamespace',
    } as ClassDecoratorContext

    const result = Sensitive()(SensitiveNamespace, context)

    expect(result).toBe(SensitiveNamespace)
    expect(NAMESPACE_META.get(SensitiveNamespace)?.sensitive).toBe(true)
    NAMESPACE_META.delete(SensitiveNamespace)
  })

  it('queues method metadata updates for @Sensitive and @NonSensitive', () => {
    const fn = (() => {}) as unknown as (...args: never[]) => unknown

    Sensitive()(fn, {
      kind: 'method',
      name: 'secretCall',
    } as ClassMethodDecoratorContext)
    NonSensitive()(fn, {
      kind: 'method',
      name: 'openCall',
    } as ClassMethodDecoratorContext)

    expect(PENDING_METHOD_UPDATES).toHaveLength(2)

    class Host {}
    for (const updater of PENDING_METHOD_UPDATES) {
      updater(Host)
    }

    expect(getOrCreateMethodMeta(Host, 'secretCall').sensitive).toBe(true)
    expect(getOrCreateMethodMeta(Host, 'openCall').sensitive).toBe(false)
    METHOD_META.delete(Host)
  })
})
