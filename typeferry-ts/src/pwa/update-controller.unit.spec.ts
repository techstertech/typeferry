// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'

import { onServiceWorkerRegistration } from './client'
import { DEFAULT_SERVICE_WORKER_UPDATE_READY_EVENT } from './constants'
import { createAppUpdateController } from './update-controller'

function createFakeRegistration(waitingUrl?: string) {
  return {
    waiting: waitingUrl
      ? ({
          scriptURL: waitingUrl,
          state: 'installed',
        } as ServiceWorker)
      : null,
    installing: null,
    update: vi.fn(async () => {}),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  } as unknown as ServiceWorkerRegistration
}

describe('app update controller', () => {
  it('dispatches update-ready without auto-activating on idle when autoActivateOnIdle is false', async () => {
    const registration = createFakeRegistration('https://example.test/sw-v2.js')
    const reload = vi.fn()
    const activate = vi.fn(async () => true)
    const onUpdateReady = vi.fn()
    let readyEventCount = 0
    const onEvent = (): void => {
      readyEventCount += 1
    }
    const originalServiceWorker = Object.getOwnPropertyDescriptor(
      navigator,
      'serviceWorker',
    )
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: { controller: {} },
    })
    window.addEventListener(DEFAULT_SERVICE_WORKER_UPDATE_READY_EVENT, onEvent)

    const cleanup = onServiceWorkerRegistration(registration, {
      autoActivateOnIdle: false,
      idleActivationMs: 10,
      reload,
      activate,
      onUpdateReady,
    })

    try {
      await new Promise(resolve => setTimeout(resolve, 40))

      expect(readyEventCount).toBe(1)
      expect(onUpdateReady).toHaveBeenCalledWith(registration.waiting)
      expect(activate).not.toHaveBeenCalled()
      expect(reload).not.toHaveBeenCalled()
    } finally {
      cleanup()
      window.removeEventListener(
        DEFAULT_SERVICE_WORKER_UPDATE_READY_EVENT,
        onEvent,
      )
      if (originalServiceWorker) {
        Object.defineProperty(navigator, 'serviceWorker', originalServiceWorker)
      } else {
        delete (navigator as { serviceWorker?: unknown }).serviceWorker
      }
    }
  })

  it('tracks update readiness, versioned dismissal, throttled checks, and applyUpdate state', async () => {
    let nowMs = 1_000
    let serverVersion = 'rev-2'
    const activateAndReload = vi.fn(async () => {
      await new Promise(resolve => setTimeout(resolve, 10))
    })
    const checkForUpdate = vi.fn(async () => ({
      available: true,
      versionKey: serverVersion,
    }))

    const controller = createAppUpdateController({
      checkIntervalMs: 60_000,
      checkOnMount: false,
      checkServiceWorkerRegistration: false,
      checkForUpdate,
      activateAndReload,
      now: () => nowMs,
    })

    const changes: number[] = []
    controller.subscribe(() => {
      changes.push(changes.length + 1)
    })
    const stop = controller.start()

    await controller.checkNow(true)
    expect(controller.getSnapshot()).toMatchObject({
      updateAvailable: true,
      visible: true,
      dismissed: false,
      availableVersionKey: 'rev-2',
      reason: 'server-check',
    })

    // Within throttle window, unforced focus check is skipped.
    nowMs += 5_000
    window.dispatchEvent(new Event('focus'))
    await Promise.resolve()
    expect(checkForUpdate).toHaveBeenCalledTimes(1)

    // Dismissing hides rev-2 even if rev-2 is reported again.
    controller.dismiss()
    expect(controller.getSnapshot()).toMatchObject({
      updateAvailable: true,
      visible: false,
      dismissed: true,
      dismissedVersionKey: 'rev-2',
    })

    nowMs += 65_000
    await controller.checkNow(false)
    expect(checkForUpdate).toHaveBeenCalledTimes(2)
    expect(controller.getSnapshot().visible).toBe(false)

    // A newer version key resurfaces visibility cleanly.
    serverVersion = 'rev-3'
    await controller.checkNow(true)
    expect(controller.getSnapshot()).toMatchObject({
      updateAvailable: true,
      visible: true,
      dismissed: false,
      availableVersionKey: 'rev-3',
    })

    const applyingPromise = controller.applyUpdate()
    expect(controller.getSnapshot().applying).toBe(true)
    await applyingPromise
    expect(controller.getSnapshot().applying).toBe(false)
    expect(activateAndReload).toHaveBeenCalledTimes(1)

    // Service worker readiness event surfaces immediately even without server check.
    window.dispatchEvent(new Event(DEFAULT_SERVICE_WORKER_UPDATE_READY_EVENT))
    expect(controller.getSnapshot().reason).toBe('service-worker')

    stop()
    controller.dispose()
    expect(changes.length).toBeGreaterThanOrEqual(4)
  })

  it('tracks distinct waiting ServiceWorker instances with identical scriptURL across deploys', async () => {
    const firstWorker = {
      scriptURL: 'https://example.test/sw.js',
      state: 'installed',
    } as ServiceWorker
    const secondWorker = {
      scriptURL: 'https://example.test/sw.js',
      state: 'installed',
    } as ServiceWorker
    const registration: {
      waiting: ServiceWorker | null
      update: () => Promise<void>
    } = {
      waiting: firstWorker,
      update: vi.fn(async () => {}),
    }

    const originalServiceWorker = Object.getOwnPropertyDescriptor(
      navigator,
      'serviceWorker',
    )
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        controller: {},
        getRegistration: vi.fn(async () => registration),
      },
    })

    const controller = createAppUpdateController({
      checkOnMount: false,
    })

    try {
      await controller.checkNow(true)
      expect(controller.getSnapshot().visible).toBe(true)

      controller.dismiss()
      expect(controller.getSnapshot().visible).toBe(false)

      // Same waiting worker remains dismissed on subsequent check.
      await controller.checkNow(true)
      expect(controller.getSnapshot().visible).toBe(false)

      // New waiting worker with identical scriptURL resurfaces banner.
      registration.waiting = secondWorker
      await controller.checkNow(true)
      expect(controller.getSnapshot().visible).toBe(true)
      expect(controller.getSnapshot().dismissed).toBe(false)
    } finally {
      controller.dispose()
      if (originalServiceWorker) {
        Object.defineProperty(navigator, 'serviceWorker', originalServiceWorker)
      } else {
        delete (navigator as { serviceWorker?: unknown }).serviceWorker
      }
    }
  })

  it('activates a waiting worker via SKIP_WAITING before calling reload by default', async () => {
    const waitingListeners = new Set<() => void>()
    const controllerListeners = new Set<() => void>()
    const reload = vi.fn()
    const postMessage = vi.fn()

    const waitingWorker = {
      scriptURL: 'https://example.test/sw.js',
      state: 'installed',
      postMessage,
      addEventListener: (type: string, cb: () => void) => {
        if (type === 'statechange') waitingListeners.add(cb)
      },
      removeEventListener: (type: string, cb: () => void) => {
        if (type === 'statechange') waitingListeners.delete(cb)
      },
    } as unknown as ServiceWorker

    const registration = {
      waiting: waitingWorker,
      installing: null,
      update: vi.fn(async () => {}),
    }

    const originalServiceWorker = Object.getOwnPropertyDescriptor(
      navigator,
      'serviceWorker',
    )
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        controller: {},
        getRegistration: vi.fn(async () => registration),
        addEventListener: (type: string, cb: () => void) => {
          if (type === 'controllerchange') controllerListeners.add(cb)
        },
        removeEventListener: (type: string, cb: () => void) => {
          if (type === 'controllerchange') controllerListeners.delete(cb)
        },
      },
    })

    const controller = createAppUpdateController({
      scope: '/',
      checkOnMount: false,
      reload,
    })

    try {
      const pending = controller.applyUpdate()
      await vi.waitFor(() => expect(postMessage).toHaveBeenCalledOnce())
      ;(waitingWorker as { state: string }).state = 'activated'
      for (const listener of waitingListeners) listener()
      for (const listener of controllerListeners) listener()
      await pending

      expect(postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING' })
      expect(reload).toHaveBeenCalledOnce()
    } finally {
      controller.dispose()
      if (originalServiceWorker) {
        Object.defineProperty(navigator, 'serviceWorker', originalServiceWorker)
      } else {
        delete (navigator as { serviceWorker?: unknown }).serviceWorker
      }
    }
  })

  it('tracks an already-installing worker and announces updates behind registration.active after hard refresh', () => {
    const installingListeners = new Set<() => void>()
    const installingWorker = {
      scriptURL: 'https://example.test/sw.js',
      state: 'installing',
      addEventListener: (type: string, cb: () => void) => {
        if (type === 'statechange') installingListeners.add(cb)
      },
      removeEventListener: (type: string, cb: () => void) => {
        if (type === 'statechange') installingListeners.delete(cb)
      },
    } as unknown as ServiceWorker

    const registration = {
      waiting: null,
      installing: installingWorker,
      active: { state: 'activated' } as ServiceWorker,
      update: vi.fn(async () => {}),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as ServiceWorkerRegistration

    const onUpdateReady = vi.fn()
    const originalServiceWorker = Object.getOwnPropertyDescriptor(
      navigator,
      'serviceWorker',
    )
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: { controller: null },
    })

    const cleanup = onServiceWorkerRegistration(registration, {
      autoActivateOnIdle: false,
      onUpdateReady,
    })

    try {
      expect(onUpdateReady).not.toHaveBeenCalled()
      ;(installingWorker as { state: string }).state = 'installed'
      for (const listener of [...installingListeners]) listener()
      expect(onUpdateReady).toHaveBeenCalledWith(installingWorker)
    } finally {
      cleanup()
      expect(installingListeners.size).toBe(0)
      if (originalServiceWorker) {
        Object.defineProperty(navigator, 'serviceWorker', originalServiceWorker)
      } else {
        delete (navigator as { serviceWorker?: unknown }).serviceWorker
      }
    }

    // True first install (controller === null and active === null) stays silent.
    const firstInstallingListeners = new Set<() => void>()
    const firstWorker = {
      scriptURL: 'https://example.test/sw.js',
      state: 'installing',
      addEventListener: (type: string, cb: () => void) => {
        if (type === 'statechange') firstInstallingListeners.add(cb)
      },
      removeEventListener: (type: string, cb: () => void) => {
        if (type === 'statechange') firstInstallingListeners.delete(cb)
      },
    } as unknown as ServiceWorker
    const firstRegistration = {
      waiting: null,
      installing: firstWorker,
      active: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as ServiceWorkerRegistration
    const firstReady = vi.fn()
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: { controller: null },
    })
    const cleanupFirst = onServiceWorkerRegistration(firstRegistration, {
      autoActivateOnIdle: false,
      onUpdateReady: firstReady,
    })
    try {
      ;(firstWorker as { state: string }).state = 'installed'
      for (const listener of [...firstInstallingListeners]) listener()
      expect(firstReady).not.toHaveBeenCalled()
    } finally {
      cleanupFirst()
      if (originalServiceWorker) {
        Object.defineProperty(navigator, 'serviceWorker', originalServiceWorker)
      } else {
        delete (navigator as { serviceWorker?: unknown }).serviceWorker
      }
    }
  })

  it('surfaces update availability when registration.installing created during update() finishes installing', async () => {
    const installingListeners = new Set<() => void>()
    const installingWorker = {
      scriptURL: 'https://example.test/sw.js',
      state: 'installing',
      addEventListener: (type: string, cb: () => void) => {
        if (type === 'statechange') installingListeners.add(cb)
      },
      removeEventListener: (type: string, cb: () => void) => {
        if (type === 'statechange') installingListeners.delete(cb)
      },
    } as unknown as ServiceWorker

    const registration: {
      waiting: ServiceWorker | null
      installing: ServiceWorker | null
      active: ServiceWorker | null
      update: () => Promise<void>
    } = {
      waiting: null,
      installing: null,
      active: { state: 'activated' } as ServiceWorker,
      update: vi.fn(async () => {
        registration.installing = installingWorker
      }),
    }

    const originalServiceWorker = Object.getOwnPropertyDescriptor(
      navigator,
      'serviceWorker',
    )
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        controller: {},
        getRegistration: vi.fn(async () => registration),
      },
    })

    const controller = createAppUpdateController({
      checkOnMount: false,
    })

    try {
      await controller.checkNow(true)
      expect(controller.getSnapshot().visible).toBe(false)

      registration.installing = null
      registration.waiting = installingWorker
      ;(installingWorker as { state: string }).state = 'installed'
      for (const listener of [...installingListeners]) listener()

      expect(controller.getSnapshot()).toMatchObject({
        updateAvailable: true,
        visible: true,
        reason: 'service-worker',
      })
    } finally {
      controller.dispose()
      if (originalServiceWorker) {
        Object.defineProperty(navigator, 'serviceWorker', originalServiceWorker)
      } else {
        delete (navigator as { serviceWorker?: unknown }).serviceWorker
      }
    }
  })

  it('stays silent on first install even when installing moves to waiting before active exists', async () => {
    const installingListeners = new Set<() => void>()
    const firstWorker = {
      scriptURL: 'https://example.test/sw.js',
      state: 'installing',
      addEventListener: (type: string, cb: () => void) => {
        if (type === 'statechange') installingListeners.add(cb)
      },
      removeEventListener: (type: string, cb: () => void) => {
        if (type === 'statechange') installingListeners.delete(cb)
      },
    } as unknown as ServiceWorker

    const registration: {
      waiting: ServiceWorker | null
      installing: ServiceWorker | null
      active: ServiceWorker | null
      update: () => Promise<void>
    } = {
      waiting: null,
      installing: firstWorker,
      active: null,
      update: vi.fn(async () => {}),
    }

    const originalServiceWorker = Object.getOwnPropertyDescriptor(
      navigator,
      'serviceWorker',
    )
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        controller: null,
        getRegistration: vi.fn(async () => registration),
      },
    })

    const controller = createAppUpdateController({
      checkOnMount: false,
    })

    try {
      await controller.checkNow(true)
      expect(controller.getSnapshot().updateAvailable).toBe(false)
      expect(controller.getSnapshot().visible).toBe(false)

      // Move worker to waiting before firing installed, with no active/controller yet.
      registration.installing = null
      registration.waiting = firstWorker
      ;(firstWorker as { state: string }).state = 'installed'
      for (const listener of [...installingListeners]) listener()

      expect(controller.getSnapshot().updateAvailable).toBe(false)
      expect(controller.getSnapshot().visible).toBe(false)

      // Subsequent checkNow while firstWorker sits in waiting stays silent without active/controller.
      await controller.checkNow(true)
      expect(controller.getSnapshot().updateAvailable).toBe(false)
      expect(controller.getSnapshot().visible).toBe(false)
    } finally {
      controller.dispose()
      if (originalServiceWorker) {
        Object.defineProperty(navigator, 'serviceWorker', originalServiceWorker)
      } else {
        delete (navigator as { serviceWorker?: unknown }).serviceWorker
      }
    }
  })
})
