// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const bridge = vi.hoisted(() => ({
  request: vi.fn(),
  acquireWakeLock: vi.fn(),
  releaseWakeLock: vi.fn(),
  shareFile: vi.fn(),
  listeners: [] as Array<(state: { isActive: boolean }) => void>,
  remove: vi.fn(async () => undefined),
}))

vi.mock('@capacitor/core', () => ({
  registerPlugin: () =>
    new Proxy(
      {},
      {
        get(_target, prop) {
          if (prop === 'request') return bridge.request
          if (prop === 'acquireWakeLock') return bridge.acquireWakeLock
          if (prop === 'releaseWakeLock') return bridge.releaseWakeLock
          if (prop === 'shareFile') return bridge.shareFile
          if (prop === 'addListener') {
            return async (_name: string, listener: (state: { isActive: boolean }) => void) => {
              bridge.listeners.push(listener)
              return { remove: bridge.remove }
            }
          }
          return () => Promise.reject(new Error(`Unexpected plugin property access: ${String(prop)}`))
        },
      },
    ),
}))

import { resetLazyNativePluginsForTesting } from './bridge'
import {
  downloadFile,
  isNativeIosTarget,
  keepNativeScreenAwake,
  nativeHttpFetch,
  onNativeBackground,
} from './platform'

describe('native platform helpers', () => {
  beforeEach(() => {
    resetLazyNativePluginsForTesting()
    bridge.listeners = []
    vi.clearAllMocks()
    vi.stubGlobal('__TYPEFERRY_RUNTIME__', {
      target: 'ios',
      backendOrigin: 'https://api.example.com',
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('detects native iOS target dynamically from runtime metadata', () => {
    expect(isNativeIosTarget()).toBe(true)

    vi.stubGlobal('__TYPEFERRY_RUNTIME__', { target: 'web' })
    expect(isNativeIosTarget()).toBe(false)
  })

  it('routes nativeHttpFetch through lazy Capacitor TypeFerryNative bridge', async () => {
    bridge.request.mockResolvedValueOnce({
      status: 200,
      statusText: 'OK',
      headers: { 'content-type': 'application/json' },
      body: '{"ok":true}',
    })

    const response = await nativeHttpFetch('https://api.example.com/__h', {
      method: 'POST',
      body: '{}',
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true })
    expect(bridge.request).toHaveBeenCalledWith(
      expect.objectContaining({ url: 'https://api.example.com/__h', method: 'POST', body: '{}' }),
    )
  })

  it('cleans up background listeners canceled during bridge load and fires only on background transition', async () => {
    const stopEarly = vi.fn()
    onNativeBackground(stopEarly)()
    await vi.waitFor(() => expect(bridge.listeners).toHaveLength(1))
    expect(bridge.remove).toHaveBeenCalledOnce()
    bridge.listeners[0]?.({ isActive: false })
    expect(stopEarly).not.toHaveBeenCalled()

    bridge.listeners = []
    bridge.remove.mockClear()

    const onBg = vi.fn()
    const dispose = onNativeBackground(onBg)
    await vi.waitFor(() => expect(bridge.listeners).toHaveLength(1))

    bridge.listeners[0]?.({ isActive: true })
    bridge.listeners[0]?.({ isActive: false })
    expect(onBg).toHaveBeenCalledOnce()

    dispose()
    bridge.listeners[0]?.({ isActive: false })
    expect(onBg).toHaveBeenCalledOnce()
    expect(bridge.remove).toHaveBeenCalledOnce()
  })

  it('releases late wake-lock grants and makes repeated cleanup idempotent', async () => {
    let resolveGrant: ((value: { id: string }) => void) | undefined
    bridge.acquireWakeLock.mockImplementationOnce(
      () =>
        new Promise<{ id: string }>(resolve => {
          resolveGrant = resolve
        }),
    )
    bridge.releaseWakeLock.mockResolvedValue(undefined)

    const releaseEarly = keepNativeScreenAwake()
    await vi.waitFor(() => expect(bridge.acquireWakeLock).toHaveBeenCalledOnce())
    releaseEarly()
    resolveGrant?.({ id: 'late-lease' })
    await vi.waitFor(() => expect(bridge.releaseWakeLock).toHaveBeenCalledWith({ id: 'late-lease' }))

    bridge.releaseWakeLock.mockClear()
    bridge.acquireWakeLock.mockResolvedValueOnce({ id: 'active-lease' })
    const dispose = keepNativeScreenAwake()
    await vi.waitFor(() => expect(bridge.acquireWakeLock).toHaveBeenCalledTimes(2))
    await Promise.resolve()
    dispose()
    dispose()
    await vi.waitFor(() => expect(bridge.releaseWakeLock).toHaveBeenCalledExactlyOnceWith({ id: 'active-lease' }))
  })

  it('uses TypeFerryNative.shareFile on iOS and anchor downloads on web', async () => {
    bridge.shareFile.mockResolvedValueOnce({ completed: true })

    await downloadFile('https://api.example.com/export.pdf', 'export.pdf')
    expect(bridge.shareFile).toHaveBeenCalledWith({
      url: 'https://api.example.com/export.pdf',
      fileName: 'export.pdf',
    })

    vi.stubGlobal('__TYPEFERRY_RUNTIME__', { target: 'web' })
    const click = vi.fn()
    const originalCreateElement = document.createElement.bind(document)
    vi.spyOn(document, 'createElement').mockImplementation((tagName: string) => {
      const element = originalCreateElement(tagName)
      if (tagName === 'a') {
        element.click = click
      }
      return element
    })

    await downloadFile('https://example.com/file.pdf', 'file.pdf')
    expect(click).toHaveBeenCalledOnce()
    expect(bridge.shareFile).toHaveBeenCalledOnce()
  })

  it('rejects unsafe download schemes and dangerous filenames', async () => {
    await expect(downloadFile('javascript:alert(1)', 'report.pdf')).rejects.toThrow()
    await expect(downloadFile('data:text/html,<script>', 'report.pdf')).rejects.toThrow()
    await expect(downloadFile('//evil.example/file.pdf', 'report.pdf')).rejects.toThrow()
    await expect(downloadFile('blob:https://example.com/123', 'report.pdf')).rejects.toThrow()
    await expect(downloadFile('https://api.example.com/export.pdf', '../evil.pdf')).rejects.toThrow()
    await expect(downloadFile('https://api.example.com/export.pdf', '.hidden')).rejects.toThrow()
    await expect(downloadFile('https://api.example.com/export.pdf', 'sub/file.pdf')).rejects.toThrow()
    await expect(downloadFile('https://api.example.com/export.pdf', 'bad\0file.pdf')).rejects.toThrow()
    expect(bridge.shareFile).not.toHaveBeenCalled()
  })
})
