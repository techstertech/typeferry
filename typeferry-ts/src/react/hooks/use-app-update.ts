import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from 'react'

import {
  createAppUpdateController,
  DEFAULT_APP_UPDATE_CHECK_INTERVAL_MS,
  type AppUpdateControllerOptions,
  type AppUpdateSnapshot,
} from '../../pwa'

export type UseAppUpdateOptions = Omit<
  AppUpdateControllerOptions,
  'eventTarget' | 'documentTarget' | 'now'
>

export interface UseAppUpdateResult extends AppUpdateSnapshot {
  readonly checkNow: (force?: boolean) => Promise<AppUpdateSnapshot>
  readonly dismiss: () => void
  readonly applyUpdate: () => Promise<void>
}

const SERVER_SNAPSHOT: AppUpdateSnapshot = {
  updateAvailable: false,
  visible: false,
  applying: false,
  dismissed: false,
  dismissedVersionKey: null,
  availableVersionKey: null,
  reason: null,
}

function getServerSnapshot(): AppUpdateSnapshot {
  return SERVER_SNAPSHOT
}

/**
 * Subscribe to headless application update availability, dismissal, and reload state.
 */
export function useAppUpdate(
  options: UseAppUpdateOptions = {},
): UseAppUpdateResult {
  const {
    disabled = false,
    updateReadyEventName,
    extraTriggerEventNames,
    checkIntervalMs = DEFAULT_APP_UPDATE_CHECK_INTERVAL_MS,
    pollIntervalMs,
    checkOnMount = true,
    checkServiceWorkerRegistration = true,
    scope,
    checkForUpdate,
    updateRegistration,
    activateAndReload,
    reload,
  } = options

  const checkForUpdateRef = useRef(checkForUpdate)
  const updateRegistrationRef = useRef(updateRegistration)
  const activateAndReloadRef = useRef(activateAndReload)
  const reloadRef = useRef(reload)

  useEffect(() => {
    checkForUpdateRef.current = checkForUpdate
    updateRegistrationRef.current = updateRegistration
    activateAndReloadRef.current = activateAndReload
    reloadRef.current = reload
  }, [activateAndReload, checkForUpdate, reload, updateRegistration])

  const hasCustomCheck = Boolean(checkForUpdate)
  const hasCustomUpdateRegistration = Boolean(updateRegistration)
  const hasCustomActivate = Boolean(activateAndReload)
  const hasCustomReload = Boolean(reload)
  const triggerEventsKey = extraTriggerEventNames?.join('\0') ?? ''

  const controller = useMemo(
    () =>
      createAppUpdateController({
        disabled,
        updateReadyEventName,
        extraTriggerEventNames: triggerEventsKey
          ? triggerEventsKey.split('\0')
          : undefined,
        checkIntervalMs,
        pollIntervalMs,
        checkOnMount,
        checkServiceWorkerRegistration,
        scope,
        checkForUpdate: hasCustomCheck
          ? () => checkForUpdateRef.current?.() ?? false
          : undefined,
        updateRegistration: hasCustomUpdateRegistration
          ? () => updateRegistrationRef.current?.()
          : undefined,
        activateAndReload: hasCustomActivate
          ? () => activateAndReloadRef.current?.()
          : undefined,
        reload: hasCustomReload ? () => reloadRef.current?.() : undefined,
      }),
    [
      checkIntervalMs,
      checkOnMount,
      checkServiceWorkerRegistration,
      disabled,
      hasCustomActivate,
      hasCustomCheck,
      hasCustomReload,
      hasCustomUpdateRegistration,
      pollIntervalMs,
      scope,
      triggerEventsKey,
      updateReadyEventName,
    ],
  )

  useEffect(() => {
    const stop = controller.start()
    return () => {
      stop()
      controller.dispose()
    }
  }, [controller])

  const snapshot = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    getServerSnapshot,
  )

  const checkNow = useCallback(
    (force?: boolean) => controller.checkNow(force),
    [controller],
  )
  const dismiss = useCallback(() => controller.dismiss(), [controller])
  const applyUpdate = useCallback(() => controller.applyUpdate(), [controller])

  return {
    ...snapshot,
    checkNow,
    dismiss,
    applyUpdate,
  }
}
