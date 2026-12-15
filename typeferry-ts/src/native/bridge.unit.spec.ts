import { beforeEach, describe, expect, it, vi } from 'vitest'

const registerPluginMock = vi.hoisted(() => vi.fn())

vi.mock('@capacitor/core', () => ({
  registerPlugin: registerPluginMock,
}))

import {
  createLazyNativePlugin,
  resetLazyNativePluginsForTesting,
} from './bridge'

interface SamplePlugin {
  ping(value: string): Promise<string>
  checkContext(): Promise<string>
  nonMethod?: string
}

describe('createLazyNativePlugin', () => {
  beforeEach(() => {
    resetLazyNativePluginsForTesting()
    registerPluginMock.mockReset()
  })

  it('does not register Capacitor plugins on creation or Promise resolution', async () => {
    const plugin = createLazyNativePlugin<SamplePlugin>('SampleLazyPlugin')

    expect(registerPluginMock).not.toHaveBeenCalled()
    expect(Reflect.get(plugin, 'then')).toBeUndefined()
    expect(Reflect.get(plugin, 'catch')).toBeUndefined()
    expect(Reflect.get(plugin, 'finally')).toBeUndefined()
    expect(Object.prototype.toString.call(plugin)).toBe(
      '[object LazyNativePlugin]',
    )

    const resolved = await Promise.resolve(plugin)
    expect(resolved).toBe(plugin)
    expect(registerPluginMock).not.toHaveBeenCalled()
  })

  it('registers once on first method call, caches handles, and preserves this binding', async () => {
    const target = {
      prefix: 'ok',
      async ping(value: string): Promise<string> {
        return `${this.prefix}:${value}`
      },
      async checkContext(): Promise<string> {
        return this.prefix
      },
    }
    registerPluginMock.mockReturnValue(target)

    const plugin = createLazyNativePlugin<SamplePlugin>('SampleLazyPlugin')
    await expect(plugin.ping('hello')).resolves.toBe('ok:hello')
    await expect(plugin.checkContext()).resolves.toBe('ok')
    expect(registerPluginMock).toHaveBeenCalledExactlyOnceWith(
      'SampleLazyPlugin',
    )

    resetLazyNativePluginsForTesting()
    await expect(plugin.ping('again')).resolves.toBe('ok:again')
    expect(registerPluginMock).toHaveBeenCalledTimes(2)
  })

  it('rejects with a descriptive TypeError when a property is not a function', async () => {
    registerPluginMock.mockReturnValue({
      nonMethod: 'not-callable',
    })

    const plugin = createLazyNativePlugin<SamplePlugin>('SampleLazyPlugin')
    await expect(
      (plugin as unknown as { nonMethod(): Promise<unknown> }).nonMethod(),
    ).rejects.toThrow(
      new TypeError(
        'Native plugin "SampleLazyPlugin" does not expose method "nonMethod".',
      ),
    )
  })
})
