import {
  DEFAULT_SERVICE_WORKER_IDLE_ACTIVATION_MS,
  DEFAULT_SERVICE_WORKER_UPDATE_READY_EVENT,
  ServiceWorkerEvent,
  ServiceWorkerMessage,
  ServiceWorkerStateValue,
} from './constants'

export interface IdleActivationOptions {
  readonly activate: () => Promise<boolean> | boolean
  readonly activityTarget?: EventTarget | undefined
  readonly visibilityTarget?: EventTarget | undefined
  readonly isDocumentHidden?: (() => boolean) | undefined
  readonly isIdle?: (() => boolean) | undefined
  readonly reload?: (() => void) | undefined
  readonly idleDelayMs?: number | undefined
}

export type IdleActivationHandle = (() => void) & {
  readonly markActivity: () => void
  readonly stop: () => void
}

export interface SerializedPushSubscription {
  readonly endpoint: string
  readonly expirationTime: number | null
  readonly keys: {
    readonly p256dh: string
    readonly auth: string
  }
}

export interface ServiceWorkerRegistrationObserverOptions {
  readonly updateReadyEventName?: string | undefined
  readonly autoActivateOnIdle?: boolean | undefined
  readonly idleActivationMs?: number | undefined
  readonly isDocumentHidden?: (() => boolean) | undefined
  readonly reload?: (() => void) | undefined
  readonly activate?: (() => Promise<boolean>) | undefined
  readonly onUpdateReady?: ((worker: ServiceWorker) => void) | undefined
}

export interface RegisterServiceWorkerOptions
  extends ServiceWorkerRegistrationObserverOptions {
  readonly disabled?: boolean | undefined
  readonly isDevelopment?: boolean | undefined
  readonly scriptUrl?: string | undefined
  readonly scope?: string | undefined
  readonly updateIntervalMs?: number | undefined
  readonly onRegistration?:
    | ((registration: ServiceWorkerRegistration) => Promise<void> | void)
    | undefined
}

export interface ActivateWaitingServiceWorkerOptions {
  readonly disabled?: boolean | undefined
  readonly checkForUpdate?: boolean | undefined
  readonly scriptUrl?: string | undefined
  readonly scope?: string | undefined
  readonly registration?: ServiceWorkerRegistration | null | undefined
  readonly activationTimeoutMs?: number | undefined
  readonly installTimeoutMs?: number | undefined
}

export interface SyncPushSubscriptionOptions {
  readonly disabled?: boolean | undefined
  readonly vapidPublicKey?: string | null | undefined
  readonly getVapidPublicKey?: (() => Promise<string>) | undefined
  readonly onPersistSubscription: (
    subscription: SerializedPushSubscription,
  ) => Promise<void> | void
}

export interface ReloadForUpdateOptions {
  readonly disabled?: boolean | undefined
  readonly scope?: string | undefined
  readonly reload?: (() => void) | undefined
}

const DEFAULT_ACTIVATION_TIMEOUT_MS = 3_000
const DEFAULT_INSTALL_TIMEOUT_MS = 10_000
const IDLE_ACTIVITY_EVENTS = [
  'keydown',
  'pointerdown',
  'scroll',
  'touchstart',
] as const

let stopAutomaticActivation: IdleActivationHandle | undefined

function uint8ArrayToBase64(buffer: ArrayBuffer | null): string {
  if (!buffer) {
    return ''
  }

  const bytes = new Uint8Array(buffer)
  let binary = ''

  for (const byte of bytes) {
    binary += String.fromCharCode(byte)
  }

  return btoa(binary)
}

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4)
  const base64 = (base64String + padding)
    .replaceAll('-', '+')
    .replaceAll('_', '/')
  const raw = atob(base64)
  const output = new Uint8Array(new ArrayBuffer(raw.length))

  for (let index = 0; index < raw.length; index += 1) {
    output[index] = raw.charCodeAt(index)
  }

  return output
}

/**
 * Serialize a browser Web Push subscription into JSON-safe fields and normalize missing expiration times.
 */
export function serializePushSubscription(
  subscription: PushSubscription,
): SerializedPushSubscription {
  const json = subscription.toJSON()
  const p256dh =
    json.keys?.p256dh ?? uint8ArrayToBase64(subscription.getKey('p256dh'))
  const auth = json.keys?.auth ?? uint8ArrayToBase64(subscription.getKey('auth'))

  if (!auth || !p256dh) {
    throw new Error('Push subscription keys are missing.')
  }

  return {
    endpoint: json.endpoint ?? subscription.endpoint,
    expirationTime: json.expirationTime ?? null,
    keys: { p256dh, auth },
  }
}

/**
 * Defer waiting-worker activation until an inactivity window completes or the document becomes hidden.
 */
export function startIdleServiceWorkerActivation(
  options: IdleActivationOptions,
): IdleActivationHandle {
  const delayMs =
    options.idleDelayMs ?? DEFAULT_SERVICE_WORKER_IDLE_ACTIVATION_MS
  const activityTarget =
    options.activityTarget ?? (typeof window !== 'undefined' ? window : undefined)
  const visibilityTarget =
    options.visibilityTarget ??
    (typeof document !== 'undefined' ? document : undefined)
  const isDocumentHidden =
    options.isDocumentHidden ??
    (() =>
      typeof document !== 'undefined' && document.visibilityState === 'hidden')

  let activationStarted = false
  let stopped = false
  let timerId: ReturnType<typeof setTimeout> | null = null

  const clearScheduledTimer = (): void => {
    if (timerId !== null) {
      clearTimeout(timerId)
      timerId = null
    }
  }

  const stop = (): void => {
    stopped = true
    clearScheduledTimer()

    if (activityTarget) {
      for (const eventName of IDLE_ACTIVITY_EVENTS) {
        activityTarget.removeEventListener(eventName, resetTimer, true)
      }
    }

    visibilityTarget?.removeEventListener('visibilitychange', handleVisibility)
  }

  const activateAndReload = async (): Promise<void> => {
    if (stopped || activationStarted) {
      return
    }

    if (options.isIdle && !options.isIdle()) {
      resetTimer()
      return
    }

    activationStarted = true
    clearScheduledTimer()

    try {
      if (await options.activate()) {
        stop()
        options.reload?.()
        return
      }
    } catch {
      // Transient activation failures retry after another quiet interval.
    }

    activationStarted = false
    if (!stopped) {
      resetTimer()
    }
  }

  function resetTimer(): void {
    if (stopped || activationStarted) {
      return
    }

    clearScheduledTimer()
    timerId = setTimeout(() => {
      void activateAndReload()
    }, delayMs)
  }

  function handleVisibility(): void {
    if (!stopped && isDocumentHidden()) {
      void activateAndReload()
    }
  }

  if (activityTarget) {
    for (const eventName of IDLE_ACTIVITY_EVENTS) {
      activityTarget.addEventListener(eventName, resetTimer, {
        capture: true,
        passive: true,
      })
    }
  }

  visibilityTarget?.addEventListener('visibilitychange', handleVisibility)
  resetTimer()

  if (isDocumentHidden()) {
    void activateAndReload()
  }

  return Object.assign(stop, {
    markActivity: resetTimer,
    stop,
  })
}

/**
 * Identify an installed service worker update waiting behind an existing page controller.
 */
export function shouldWaitForReload(
  state: string,
  hasController: boolean,
): boolean {
  return state === ServiceWorkerStateValue.INSTALLED && hasController
}

function waitForControllerOwnership(
  serviceWorkerContainer: ServiceWorkerContainer,
  timeoutMs: number,
): Promise<boolean> {
  return new Promise(resolve => {
    let settled = false
    let timeoutId: ReturnType<typeof setTimeout> | null = null

    const finish = (ownsController: boolean): void => {
      if (settled) {
        return
      }
      settled = true
      if (timeoutId !== null) {
        clearTimeout(timeoutId)
      }
      serviceWorkerContainer.removeEventListener(
        'controllerchange',
        handleControllerChange,
      )
      resolve(ownsController)
    }

    const handleControllerChange = (): void => {
      finish(true)
    }

    timeoutId = setTimeout(() => finish(false), timeoutMs)
    serviceWorkerContainer.addEventListener(
      'controllerchange',
      handleControllerChange,
    )
  })
}

async function resolveWaitingServiceWorker(
  registration: ServiceWorkerRegistration,
  checkForUpdate: boolean,
  installTimeoutMs: number,
): Promise<ServiceWorker | null> {
  if (checkForUpdate && !registration.waiting && !registration.installing) {
    await registration.update()
  }

  if (registration.waiting) {
    return registration.waiting
  }

  const installing = registration.installing
  if (!installing) {
    return null
  }

  await new Promise<void>(resolve => {
    let settled = false
    let timeoutId: ReturnType<typeof setTimeout> | null = null

    const finish = (): void => {
      if (settled) {
        return
      }
      settled = true
      if (timeoutId !== null) {
        clearTimeout(timeoutId)
      }
      installing.removeEventListener('statechange', handleStateChange)
      resolve()
    }

    const handleStateChange = (): void => {
      if (
        installing.state === ServiceWorkerStateValue.INSTALLED ||
        installing.state === ServiceWorkerStateValue.REDUNDANT
      ) {
        finish()
      }
    }

    timeoutId = setTimeout(finish, installTimeoutMs)
    installing.addEventListener('statechange', handleStateChange)
    handleStateChange()
  })

  return registration.waiting
}

/**
 * Promote an installed waiting service worker and wait for both activation and controller ownership.
 */
export async function activateWaitingServiceWorker(
  options: ActivateWaitingServiceWorkerOptions = {},
): Promise<boolean> {
  if (
    options.disabled ||
    typeof navigator === 'undefined' ||
    !('serviceWorker' in navigator)
  ) {
    return false
  }

  const serviceWorkerContainer = navigator.serviceWorker
  const registration =
    options.registration ??
    (await serviceWorkerContainer.getRegistration(
      options.scriptUrl ?? options.scope ?? '/sw.js',
    ))

  const waiting = registration
    ? await resolveWaitingServiceWorker(
        registration,
        options.checkForUpdate ?? false,
        options.installTimeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS,
      )
    : null

  if (!waiting) {
    return false
  }

  const activationTimeoutMs =
    options.activationTimeoutMs ?? DEFAULT_ACTIVATION_TIMEOUT_MS

  const workerActivation = new Promise<boolean>(resolve => {
    let settled = false
    let timeoutId: ReturnType<typeof setTimeout> | null = null

    const finish = (activated: boolean): void => {
      if (settled) {
        return
      }
      settled = true
      if (timeoutId !== null) {
        clearTimeout(timeoutId)
      }
      waiting.removeEventListener('statechange', handleStateChange)
      resolve(activated)
    }

    const handleStateChange = (): void => {
      if (
        waiting.state === ServiceWorkerStateValue.ACTIVATED ||
        waiting.state === ServiceWorkerStateValue.REDUNDANT
      ) {
        finish(waiting.state === ServiceWorkerStateValue.ACTIVATED)
      }
    }

    timeoutId = setTimeout(() => finish(false), activationTimeoutMs)
    waiting.addEventListener('statechange', handleStateChange)
    handleStateChange()
  })

  const controllerOwnership = waitForControllerOwnership(
    serviceWorkerContainer,
    activationTimeoutMs,
  )

  waiting.postMessage({ type: ServiceWorkerMessage.SKIP_WAITING })

  const [workerActivated, ownsController] = await Promise.all([
    workerActivation,
    controllerOwnership,
  ])

  return workerActivated && ownsController
}

/**
 * Observe a `ServiceWorkerRegistration` for installed updates ready to activate on idle or reload.
 */
export function onServiceWorkerRegistration(
  registration: ServiceWorkerRegistration,
  options: ServiceWorkerRegistrationObserverOptions = {},
): () => void {
  const updateReadyEventName =
    options.updateReadyEventName ?? DEFAULT_SERVICE_WORKER_UPDATE_READY_EVENT
  const idleDelayMs =
    options.idleActivationMs ?? DEFAULT_SERVICE_WORKER_IDLE_ACTIVATION_MS

  const trackedInstallingListeners = new Map<ServiceWorker, () => void>()

  const announceWaitingUpdate = (worker: ServiceWorker): void => {
    const hasExistingControl = Boolean(
      (typeof navigator !== 'undefined' && navigator.serviceWorker?.controller) ||
        registration.active,
    )

    if (!shouldWaitForReload(worker.state, hasExistingControl)) {
      return
    }

    if (typeof window !== 'undefined') {
      window.dispatchEvent(new Event(updateReadyEventName))
    }

    options.onUpdateReady?.(worker)

    if (
      typeof document === 'undefined' ||
      options.autoActivateOnIdle === false
    ) {
      return
    }

    stopAutomaticActivation?.()
    stopAutomaticActivation = startIdleServiceWorkerActivation({
      idleDelayMs,
      activate:
        options.activate ??
        (() => activateWaitingServiceWorker({ registration })),
      ...(options.isDocumentHidden
        ? { isDocumentHidden: options.isDocumentHidden }
        : {}),
      reload: options.reload ?? (() => window.location.reload()),
    })
  }

  const untrackInstallingWorker = (worker: ServiceWorker): void => {
    const listener = trackedInstallingListeners.get(worker)
    if (!listener) {
      return
    }
    worker.removeEventListener?.(ServiceWorkerEvent.STATE_CHANGE, listener)
    trackedInstallingListeners.delete(worker)
  }

  const trackInstallingWorker = (
    worker: ServiceWorker | null | undefined,
  ): void => {
    if (!worker || trackedInstallingListeners.has(worker)) {
      return
    }

    const handleStateChange = (): void => {
      if (
        worker.state === ServiceWorkerStateValue.INSTALLED ||
        worker.state === ServiceWorkerStateValue.REDUNDANT
      ) {
        untrackInstallingWorker(worker)
      }
      announceWaitingUpdate(worker)
    }

    trackedInstallingListeners.set(worker, handleStateChange)
    worker.addEventListener(ServiceWorkerEvent.STATE_CHANGE, handleStateChange)
    handleStateChange()
  }

  if (registration.waiting) {
    announceWaitingUpdate(registration.waiting)
  }
  trackInstallingWorker(registration.installing)

  const onUpdateFound = (): void => {
    trackInstallingWorker(registration.installing)
  }

  registration.addEventListener(ServiceWorkerEvent.UPDATE_FOUND, onUpdateFound)

  return () => {
    registration.removeEventListener(
      ServiceWorkerEvent.UPDATE_FOUND,
      onUpdateFound,
    )
    for (const [worker, listener] of trackedInstallingListeners) {
      worker.removeEventListener?.(ServiceWorkerEvent.STATE_CHANGE, listener)
    }
    trackedInstallingListeners.clear()
    stopAutomaticActivation?.()
    stopAutomaticActivation = undefined
  }
}

/**
 * Register the application's built service worker and observe update readiness outside development and disabled targets.
 */
export async function registerServiceWorker(
  options: RegisterServiceWorkerOptions = {},
): Promise<(() => void) | undefined> {
  if (
    options.disabled ||
    options.isDevelopment ||
    typeof navigator === 'undefined' ||
    !('serviceWorker' in navigator)
  ) {
    return undefined
  }

  const scriptUrl = options.scriptUrl ?? '/sw.js'

  try {
    const registration = options.scope
      ? await navigator.serviceWorker.register(scriptUrl, {
          scope: options.scope,
        })
      : await navigator.serviceWorker.register(scriptUrl)

    const disposeObserver = onServiceWorkerRegistration(registration, options)
    let updateIntervalId: ReturnType<typeof setInterval> | null = null

    if (options.updateIntervalMs && options.updateIntervalMs > 0) {
      updateIntervalId = setInterval(() => {
        void registration.update().catch(() => undefined)
      }, options.updateIntervalMs)
    }

    await options.onRegistration?.(registration)

    return () => {
      disposeObserver()
      if (updateIntervalId !== null) {
        clearInterval(updateIntervalId)
        updateIntervalId = null
      }
    }
  } catch {
    return undefined
  }
}

/**
 * Synchronize an active Web Push subscription through an application-supplied persistence handler.
 */
export async function syncPushSubscription(
  options: SyncPushSubscriptionOptions,
): Promise<boolean> {
  if (
    options.disabled ||
    typeof window === 'undefined' ||
    typeof navigator === 'undefined' ||
    !('serviceWorker' in navigator) ||
    !('PushManager' in window) ||
    !('Notification' in window) ||
    window.Notification.permission !== 'granted'
  ) {
    return false
  }

  const registration = await navigator.serviceWorker.ready
  if (!registration.pushManager) {
    return false
  }

  let subscription = await registration.pushManager.getSubscription()
  if (!subscription) {
    const vapidPublicKey =
      options.vapidPublicKey ?? (await options.getVapidPublicKey?.())
    if (!vapidPublicKey) {
      return false
    }

    subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(vapidPublicKey),
    })
  }

  await options.onPersistSubscription(serializePushSubscription(subscription))
  return true
}

/**
 * Trigger a background service worker update check when available, then immediately invoke reload.
 */
export async function reloadForUpdate(
  options: ReloadForUpdateOptions = {},
): Promise<void> {
  if (options.disabled || typeof window === 'undefined') {
    return
  }

  try {
    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      const registration = await navigator.serviceWorker.getRegistration(
        options.scope ?? '/',
      )
      void registration?.update().catch(() => undefined)
    }
  } catch {
    // Update discovery failure must never block explicit user reload navigation.
  }

  if (options.reload) {
    options.reload()
    return
  }

  window.location.reload()
}
