import { getApplicationRuntime } from '../application/runtime'
import type { HttpFetch } from '../client/backend-origin'
import { TypeFerryNative } from './bridge'
import { acquireNativeWakeLock } from './wake-lock'

export function isNativeIosTarget(): boolean {
  return getApplicationRuntime().target === 'ios'
}

/**
 * Snapshot evaluated at module load. Prefer `isNativeIosTarget()` when tests or
 * dynamic runtimes stub `__TYPEFERRY_RUNTIME__` after module import.
 */
export const isNativeIos: boolean = isNativeIosTarget()

/**
 * Native RPC cookies stay in the OS bridge; web builds never load `@capacitor/core`.
 */
export const nativeHttpFetch: HttpFetch = async (url, options) => {
  const { createNativeHttpFetch } = await import('../auth/client/native-http')

  return createNativeHttpFetch(TypeFerryNative)(url, options)
}

/**
 * Subscribes to native background transitions and removes late registrations if
 * disposed before bridge initialization finishes.
 */
export function onNativeBackground(callback: () => void): () => void {
  if (!isNativeIosTarget()) return () => undefined

  let disposed = false
  let remove: (() => Promise<void>) | undefined

  void TypeFerryNative.addListener('appStateChange', state => {
    if (!disposed && !state.isActive) callback()
  })
    .then(async listener => {
      if (disposed) await listener.remove()
      else remove = () => listener.remove()
    })
    .catch(error => {
      console.error('Native lifecycle subscription failed:', error)
    })

  return () => {
    disposed = true
    void remove?.()
  }
}

/**
 * Holds a native idle-timer lease while foregrounded, releasing grants that
 * settle after mode exit or repeated cleanup calls.
 */
export function keepNativeScreenAwake(): () => void {
  if (!isNativeIosTarget()) return () => undefined

  let disposed = false
  let release: (() => Promise<void>) | undefined

  void acquireNativeWakeLock()
    .then(async lease => {
      if (disposed) await lease.release()
      else release = () => lease.release()
    })
    .catch(() => undefined)

  return () => {
    if (disposed) return
    disposed = true
    void release?.().catch(() => undefined)
  }
}

/**
 * Streams signed URL downloads to the native share sheet on iOS while keeping
 * standard anchor downloads for web browsers.
 */
export async function downloadFile(url: string, filename: string): Promise<void> {
  if (isNativeIosTarget()) {
    await TypeFerryNative.shareFile({ url, fileName: filename })
    return
  }

  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  link.remove()
}
