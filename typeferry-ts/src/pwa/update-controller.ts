import { activateWaitingServiceWorker, reloadForUpdate } from './client'
import {
  DEFAULT_SERVICE_WORKER_UPDATE_READY_EVENT,
  ServiceWorkerEvent,
  ServiceWorkerStateValue,
} from './constants'

export const DEFAULT_APP_UPDATE_CHECK_INTERVAL_MS = 60_000

const DEFAULT_WAITING_VERSION_KEY = 'waiting'
const DEFAULT_SERVER_VERSION_KEY = 'server'

const waitingWorkerIds = new WeakMap<object, number>()
let nextWaitingWorkerId = 1

function getWaitingWorkerVersionKey(worker: ServiceWorker): string {
  let id = waitingWorkerIds.get(worker)
  if (!id) {
    id = nextWaitingWorkerId
    nextWaitingWorkerId += 1
    waitingWorkerIds.set(worker, id)
  }

  return worker.scriptURL ? `${worker.scriptURL}#${id}` : `waiting:${id}`
}

function hasExistingServiceWorkerControl(
  registration: ServiceWorkerRegistration,
): boolean {
  return Boolean(
    (typeof navigator !== 'undefined' && navigator.serviceWorker?.controller) ||
      registration.active,
  )
}

export type AppUpdateReason = 'service-worker' | 'server-check' | 'event'

export interface AppUpdateCheckResult {
  readonly available: boolean
  readonly versionKey?: string | undefined
}

export interface AppUpdateSnapshot {
  readonly updateAvailable: boolean
  readonly visible: boolean
  readonly applying: boolean
  readonly dismissed: boolean
  readonly dismissedVersionKey: string | null
  readonly availableVersionKey: string | null
  readonly reason: AppUpdateReason | null
}

export interface AppUpdateEventTargetLike {
  readonly addEventListener: (
    type: string,
    listener: EventListenerOrEventListenerObject,
  ) => void
  readonly removeEventListener: (
    type: string,
    listener: EventListenerOrEventListenerObject,
  ) => void
}

export interface AppUpdateDocumentLike extends AppUpdateEventTargetLike {
  readonly visibilityState?: string | undefined
}

export interface AppUpdateControllerOptions {
  readonly disabled?: boolean | undefined
  readonly updateReadyEventName?: string | undefined
  readonly extraTriggerEventNames?: readonly string[] | undefined
  readonly checkIntervalMs?: number | undefined
  readonly pollIntervalMs?: number | undefined
  readonly checkOnMount?: boolean | undefined
  readonly checkServiceWorkerRegistration?: boolean | undefined
  readonly scope?: string | undefined
  readonly checkForUpdate?:
    | (() => Promise<AppUpdateCheckResult | boolean> | AppUpdateCheckResult | boolean)
    | undefined
  readonly updateRegistration?: (() => Promise<void> | void) | undefined
  readonly activateAndReload?: (() => Promise<void> | void) | undefined
  readonly reload?: (() => void) | undefined
  readonly eventTarget?: AppUpdateEventTargetLike | null | undefined
  readonly documentTarget?: AppUpdateDocumentLike | null | undefined
  readonly now?: (() => number) | undefined
}

export interface AppUpdateController {
  readonly getSnapshot: () => AppUpdateSnapshot
  readonly subscribe: (listener: () => void) => () => void
  readonly start: () => () => void
  readonly checkNow: (force?: boolean) => Promise<AppUpdateSnapshot>
  readonly dismiss: () => void
  readonly applyUpdate: () => Promise<void>
  readonly dispose: () => void
}

const INITIAL_SNAPSHOT: AppUpdateSnapshot = {
  updateAvailable: false,
  visible: false,
  applying: false,
  dismissed: false,
  dismissedVersionKey: null,
  availableVersionKey: null,
  reason: null,
}

/**
 * Create a headless application update coordinator combining service-worker readiness,
 * visibility/focus revalidation, dismissal per update version, and reload activation.
 */
export function createAppUpdateController(
  options: AppUpdateControllerOptions = {},
): AppUpdateController {
  const listeners = new Set<() => void>()
  const now = options.now ?? (() => Date.now())
  const updateReadyEventName =
    options.updateReadyEventName ?? DEFAULT_SERVICE_WORKER_UPDATE_READY_EVENT
  const extraTriggerEventNames = options.extraTriggerEventNames ?? []
  const checkIntervalMs =
    options.checkIntervalMs ?? DEFAULT_APP_UPDATE_CHECK_INTERVAL_MS
  const checkServiceWorkerRegistration =
    options.checkServiceWorkerRegistration ?? true

  let snapshot: AppUpdateSnapshot = INITIAL_SNAPSHOT
  let lastCheckAt = Number.NEGATIVE_INFINITY
  let inFlightCheck: Promise<AppUpdateSnapshot> | null = null
  let inFlightApply: Promise<void> | null = null
  let stopListening: (() => void) | null = null
  let stopInstallingWatch: (() => void) | null = null
  let disposed = false

  function clearInstallingWatch(): void {
    stopInstallingWatch?.()
    stopInstallingWatch = null
  }

  function watchInstallingWorker(
    registration: ServiceWorkerRegistration,
    installing: ServiceWorker | null | undefined,
  ): void {
    if (!installing) {
      clearInstallingWatch()
      return
    }

    clearInstallingWatch()
    const handleStateChange = (): void => {
      if (disposed) {
        clearInstallingWatch()
        return
      }
      if (installing.state === ServiceWorkerStateValue.INSTALLED) {
        clearInstallingWatch()
        if (hasExistingServiceWorkerControl(registration)) {
          markAvailable(
            'service-worker',
            getWaitingWorkerVersionKey(registration.waiting ?? installing),
          )
        }
        return
      }
      if (
        installing.state === ServiceWorkerStateValue.ACTIVATED ||
        installing.state === ServiceWorkerStateValue.REDUNDANT
      ) {
        clearInstallingWatch()
      }
    }

    installing.addEventListener(ServiceWorkerEvent.STATE_CHANGE, handleStateChange)
    stopInstallingWatch = () => {
      installing.removeEventListener?.(
        ServiceWorkerEvent.STATE_CHANGE,
        handleStateChange,
      )
    }
    handleStateChange()
  }

  function emitSnapshot(next: AppUpdateSnapshot): void {
    const unchanged =
      next.updateAvailable === snapshot.updateAvailable &&
      next.visible === snapshot.visible &&
      next.applying === snapshot.applying &&
      next.dismissed === snapshot.dismissed &&
      next.dismissedVersionKey === snapshot.dismissedVersionKey &&
      next.availableVersionKey === snapshot.availableVersionKey &&
      next.reason === snapshot.reason

    if (unchanged) {
      return
    }

    snapshot = next
    for (const listener of listeners) {
      listener()
    }
  }

  function markAvailable(
    reason: AppUpdateReason,
    versionKey: string | null,
  ): void {
    if (options.disabled || disposed) {
      return
    }

    const effectiveKey =
      versionKey ??
      snapshot.availableVersionKey ??
      (reason === 'server-check'
        ? DEFAULT_SERVER_VERSION_KEY
        : DEFAULT_WAITING_VERSION_KEY)

    const dismissed =
      snapshot.dismissed && snapshot.dismissedVersionKey === effectiveKey

    emitSnapshot({
      updateAvailable: true,
      visible: !dismissed,
      applying: snapshot.applying,
      dismissed,
      dismissedVersionKey: dismissed ? snapshot.dismissedVersionKey : null,
      availableVersionKey: effectiveKey,
      reason,
    })
  }

  async function inspectServiceWorkerRegistration(): Promise<{
    readonly checked: boolean
    readonly waitingVersionKey: string | null
  }> {
    if (options.updateRegistration) {
      try {
        await options.updateRegistration()
      } catch {
        // Ignore transient update check failures when offline.
      }
    }

    if (
      !checkServiceWorkerRegistration ||
      typeof navigator === 'undefined' ||
      !('serviceWorker' in navigator) ||
      typeof navigator.serviceWorker?.getRegistration !== 'function'
    ) {
      return { checked: false, waitingVersionKey: null }
    }

    try {
      const registration = options.scope
        ? await navigator.serviceWorker.getRegistration(options.scope)
        : await navigator.serviceWorker.getRegistration()

      if (!registration) {
        return { checked: true, waitingVersionKey: null }
      }

      if (!options.updateRegistration) {
        await registration.update().catch(() => {})
      }

      if (registration.waiting) {
        clearInstallingWatch()
        if (!hasExistingServiceWorkerControl(registration)) {
          return { checked: true, waitingVersionKey: null }
        }
        return {
          checked: true,
          waitingVersionKey: getWaitingWorkerVersionKey(registration.waiting),
        }
      }

      if (registration.installing) {
        watchInstallingWorker(registration, registration.installing)
      }

      return { checked: true, waitingVersionKey: null }
    } catch {
      return { checked: false, waitingVersionKey: null }
    }
  }

  async function runCheck(): Promise<AppUpdateSnapshot> {
    if (options.disabled || disposed) {
      return snapshot
    }

    if (snapshot.updateAvailable && !snapshot.dismissed) {
      return snapshot
    }

    const swResult = await inspectServiceWorkerRegistration()
    if (disposed) {
      return snapshot
    }

    if (swResult.waitingVersionKey) {
      markAvailable('service-worker', swResult.waitingVersionKey)
      return snapshot
    }

    if (options.checkForUpdate) {
      try {
        const result = await options.checkForUpdate()
        if (disposed) {
          return snapshot
        }

        const normalized: AppUpdateCheckResult =
          typeof result === 'boolean' ? { available: result } : result

        if (normalized.available) {
          markAvailable(
            'server-check',
            normalized.versionKey ?? DEFAULT_SERVER_VERSION_KEY,
          )
          return snapshot
        }
      } catch {
        // Preserve previous availability state on transient probe failure.
        return snapshot
      }
    }

    if (swResult.checked && snapshot.reason === 'service-worker') {
      emitSnapshot({
        ...INITIAL_SNAPSHOT,
        dismissedVersionKey: snapshot.dismissedVersionKey,
      })
    }

    return snapshot
  }

  async function checkNow(force = false): Promise<AppUpdateSnapshot> {
    if (options.disabled || disposed) {
      return snapshot
    }

    if (inFlightCheck) {
      return inFlightCheck
    }

    const currentMs = now()
    if (!force && checkIntervalMs > 0 && currentMs - lastCheckAt < checkIntervalMs) {
      return snapshot
    }

    lastCheckAt = currentMs
    inFlightCheck = runCheck().finally(() => {
      inFlightCheck = null
    })

    return inFlightCheck
  }

  function dismiss(): void {
    if (!snapshot.updateAvailable || disposed) {
      return
    }

    const dismissedKey =
      snapshot.availableVersionKey ?? DEFAULT_WAITING_VERSION_KEY

    emitSnapshot({
      ...snapshot,
      visible: false,
      dismissed: true,
      dismissedVersionKey: dismissedKey,
    })
  }

  async function applyUpdate(): Promise<void> {
    if (options.disabled || disposed) {
      return
    }

    if (inFlightApply) {
      return inFlightApply
    }

    emitSnapshot({
      ...snapshot,
      applying: true,
    })

    inFlightApply = (async () => {
      try {
        if (options.activateAndReload) {
          await options.activateAndReload()
          return
        }

        await activateWaitingServiceWorker({
          ...(options.scope ? { scope: options.scope } : {}),
        })

        await reloadForUpdate({
          ...(options.scope ? { scope: options.scope } : {}),
          ...(options.reload ? { reload: options.reload } : {}),
        })
      } finally {
        inFlightApply = null
        if (!disposed) {
          emitSnapshot({
            ...snapshot,
            applying: false,
          })
        }
      }
    })()

    return inFlightApply
  }

  function start(): () => void {
    if (options.disabled || disposed) {
      return () => {}
    }

    if (stopListening) {
      return stopListening
    }

    const eventTarget =
      options.eventTarget !== undefined
        ? options.eventTarget
        : typeof window !== 'undefined'
          ? window
          : null
    const documentTarget =
      options.documentTarget !== undefined
        ? options.documentTarget
        : typeof document !== 'undefined'
          ? document
          : null

    const onServiceWorkerReady = (): void => {
      markAvailable(
        'service-worker',
        snapshot.availableVersionKey ?? DEFAULT_WAITING_VERSION_KEY,
      )
      void inspectServiceWorkerRegistration().then(swResult => {
        if (swResult.waitingVersionKey) {
          markAvailable('service-worker', swResult.waitingVersionKey)
        }
      })
    }

    const extraListeners = extraTriggerEventNames.map(eventName => {
      const listener = (): void => {
        markAvailable('event', `event:${eventName}`)
      }
      return { eventName, listener }
    })

    const onFocusOrOnline = (): void => {
      void checkNow(false)
    }

    const onVisibilityChange = (): void => {
      if (documentTarget?.visibilityState === 'visible') {
        void checkNow(false)
      }
    }

    eventTarget?.addEventListener(updateReadyEventName, onServiceWorkerReady)
    eventTarget?.addEventListener('focus', onFocusOrOnline)
    eventTarget?.addEventListener('online', onFocusOrOnline)

    for (const entry of extraListeners) {
      eventTarget?.addEventListener(entry.eventName, entry.listener)
    }

    documentTarget?.addEventListener('visibilitychange', onVisibilityChange)

    const pollTimer =
      options.pollIntervalMs && options.pollIntervalMs > 0
        ? setInterval(() => {
            void checkNow(false)
          }, options.pollIntervalMs)
        : null

    if (options.checkOnMount ?? true) {
      void checkNow(true)
    }

    stopListening = () => {
      eventTarget?.removeEventListener(
        updateReadyEventName,
        onServiceWorkerReady,
      )
      eventTarget?.removeEventListener('focus', onFocusOrOnline)
      eventTarget?.removeEventListener('online', onFocusOrOnline)

      for (const entry of extraListeners) {
        eventTarget?.removeEventListener(entry.eventName, entry.listener)
      }

      documentTarget?.removeEventListener(
        'visibilitychange',
        onVisibilityChange,
      )

      if (pollTimer !== null) {
        clearInterval(pollTimer)
      }

      stopListening = null
    }

    return stopListening
  }

  function subscribe(listener: () => void): () => void {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }

  function dispose(): void {
    disposed = true
    clearInstallingWatch()
    stopListening?.()
    listeners.clear()
  }

  return {
    getSnapshot: () => snapshot,
    subscribe,
    start,
    checkNow,
    dismiss,
    applyUpdate,
    dispose,
  }
}
