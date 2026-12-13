import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  activateWaitingServiceWorker,
  createAppUpdateController,
  DEFAULT_SERVICE_WORKER_UPDATE_READY_EVENT,
  onServiceWorkerRegistration,
  registerServiceWorker,
  reloadForUpdate,
  serializePushSubscription,
  startIdleServiceWorkerActivation,
  syncPushSubscription,
} from './index'

describe('pwa browser lifecycle helpers in Chromium', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('activates a waiting worker after inactivity and retries when activation returns false', async () => {
    vi.useFakeTimers()
    const activityTarget = new EventTarget()
    const visibilityTarget = new EventTarget()
    const activate = vi
      .fn<() => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true)
    const reload = vi.fn()

    const stop = startIdleServiceWorkerActivation({
      activate,
      activityTarget,
      visibilityTarget,
      isDocumentHidden: () => false,
      reload,
      idleDelayMs: 1000,
    })

    await vi.advanceTimersByTimeAsync(1000)
    expect(activate).toHaveBeenCalledTimes(1)
    expect(reload).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1000)
    expect(activate).toHaveBeenCalledTimes(2)
    expect(reload).toHaveBeenCalledTimes(1)
    stop()
  })

  it('registers a service worker, emits update-ready events, and cleans up on dispose', async () => {
    const updateListeners = new Set<() => void>()
    const stateListeners = new Set<() => void>()
    const originalServiceWorker = Object.getOwnPropertyDescriptor(
      navigator,
      'serviceWorker',
    )

    const installingWorker = {
      state: 'installing',
      addEventListener: (_type: string, cb: () => void) => stateListeners.add(cb),
    }

    const registration = {
      waiting: null as ServiceWorker | null,
      installing: installingWorker,
      update: vi.fn(async () => registration),
      addEventListener: (_type: string, cb: () => void) => updateListeners.add(cb),
      removeEventListener: (_type: string, cb: () => void) => updateListeners.delete(cb),
    }

    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        controller: {},
        register: vi.fn(async () => registration),
        getRegistration: vi.fn(async () => registration),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    })

    const events: string[] = []
    const onEvent = () => events.push('ready')
    window.addEventListener(DEFAULT_SERVICE_WORKER_UPDATE_READY_EVENT, onEvent)

    try {
      const dispose = await registerServiceWorker({
        updateIntervalMs: 0,
        idleActivationMs: 60_000,
      })

      expect(dispose).toBeTypeOf('function')

      for (const listener of updateListeners) {
        listener()
      }
      installingWorker.state = 'installed'
      for (const listener of stateListeners) {
        listener()
      }

      expect(events).toEqual(['ready'])
      dispose?.()
    } finally {
      window.removeEventListener(
        DEFAULT_SERVICE_WORKER_UPDATE_READY_EVENT,
        onEvent,
      )
      if (originalServiceWorker) {
        Object.defineProperty(navigator, 'serviceWorker', originalServiceWorker)
      }
    }
  })

  it('promotes a waiting worker only when both worker activation and controller ownership resolve', async () => {
    const postMessage = vi.fn()
    const waitingListeners = new Set<() => void>()
    const controllerListeners = new Set<() => void>()
    const originalServiceWorker = Object.getOwnPropertyDescriptor(
      navigator,
      'serviceWorker',
    )

    const waitingWorker = {
      state: 'installed',
      postMessage,
      addEventListener: (type: string, cb: () => void) => {
        if (type === 'statechange') waitingListeners.add(cb)
      },
      removeEventListener: (type: string, cb: () => void) => {
        if (type === 'statechange') waitingListeners.delete(cb)
      },
    }

    const registration = {
      waiting: waitingWorker,
      installing: null,
      update: vi.fn(),
    }

    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        getRegistration: vi.fn(async () => registration),
        addEventListener: (type: string, cb: () => void) => {
          if (type === 'controllerchange') controllerListeners.add(cb)
        },
        removeEventListener: (type: string, cb: () => void) => {
          if (type === 'controllerchange') controllerListeners.delete(cb)
        },
      },
    })

    try {
      const pending = activateWaitingServiceWorker()
      await vi.waitFor(() => expect(postMessage).toHaveBeenCalledOnce())
      waitingWorker.state = 'activated'
      for (const listener of waitingListeners) {
        listener()
      }
      for (const listener of controllerListeners) {
        listener()
      }
      await expect(pending).resolves.toBe(true)
    } finally {
      if (originalServiceWorker) {
        Object.defineProperty(navigator, 'serviceWorker', originalServiceWorker)
      }
    }
  })

  it('validates push keys, supports async reloadForUpdate, and respects disabled guard', async () => {
    const subscription = {
      endpoint: 'https://push.example.test/sub',
      toJSON: () => ({
        endpoint: 'https://push.example.test/sub',
        keys: { p256dh: 'p256-key', auth: 'auth-key' },
      }),
      getKey: () => null,
    } as unknown as PushSubscription

    expect(serializePushSubscription(subscription)).toEqual({
      endpoint: 'https://push.example.test/sub',
      expirationTime: null,
      keys: { p256dh: 'p256-key', auth: 'auth-key' },
    })

    expect(() =>
      serializePushSubscription({
        endpoint: 'https://push.example.test/sub',
        toJSON: () => ({}),
        getKey: () => null,
      } as unknown as PushSubscription),
    ).toThrow('Push subscription keys are missing.')

    const persistSpy = vi.fn()
    await expect(
      syncPushSubscription({
        disabled: true,
        onPersistSubscription: persistSpy,
      }),
    ).resolves.toBe(false)
    expect(persistSpy).not.toHaveBeenCalled()

    const reloadSpy = vi.fn()
    await reloadForUpdate({ disabled: true, reload: reloadSpy })
    expect(reloadSpy).not.toHaveBeenCalled()

    await reloadForUpdate({ disabled: false, reload: reloadSpy })
    expect(reloadSpy).toHaveBeenCalledTimes(1)
  })

  it('supports manual update flow with autoActivateOnIdle: false and createAppUpdateController in Chromium', async () => {
    const waitingWorker = {
      scriptURL: 'https://example.test/sw-next.js',
      state: 'installed',
    } as ServiceWorker
    const registration = {
      waiting: waitingWorker,
      installing: null,
      update: vi.fn(async () => {}),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as ServiceWorkerRegistration

    const originalServiceWorker = Object.getOwnPropertyDescriptor(
      navigator,
      'serviceWorker',
    )
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: { controller: {} },
    })

    const activate = vi.fn(async () => true)
    const reload = vi.fn()
    const controller = createAppUpdateController({
      checkOnMount: false,
      checkServiceWorkerRegistration: false,
      activateAndReload: async () => {
        await activate()
        reload()
      },
    })
    const stopController = controller.start()

    const cleanupObserver = onServiceWorkerRegistration(registration, {
      autoActivateOnIdle: false,
      idleActivationMs: 10,
      activate,
      reload,
    })

    try {
      await new Promise(resolve => setTimeout(resolve, 35))
      expect(controller.getSnapshot().updateAvailable).toBe(true)
      expect(controller.getSnapshot().visible).toBe(true)
      expect(activate).not.toHaveBeenCalled()
      expect(reload).not.toHaveBeenCalled()

      await controller.applyUpdate()
      expect(activate).toHaveBeenCalledTimes(1)
      expect(reload).toHaveBeenCalledTimes(1)
    } finally {
      cleanupObserver()
      stopController()
      controller.dispose()
      if (originalServiceWorker) {
        Object.defineProperty(navigator, 'serviceWorker', originalServiceWorker)
      }
    }
  })
})
