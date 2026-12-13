import { useSyncExternalStore } from 'react'

function subscribeBrowserOnline(callback: () => void): () => void {
  if (typeof window === 'undefined') {
    return () => {}
  }

  window.addEventListener('online', callback)
  window.addEventListener('offline', callback)

  return () => {
    window.removeEventListener('online', callback)
    window.removeEventListener('offline', callback)
  }
}

function getBrowserOnlineSnapshot(): boolean {
  if (typeof navigator === 'undefined') {
    return true
  }

  return navigator.onLine
}

function getBrowserOnlineServerSnapshot(): boolean {
  return true
}

/**
 * Subscribe to the browser's `navigator.onLine` status with SSR safety.
 */
export function useBrowserOnline(): boolean {
  return useSyncExternalStore(
    subscribeBrowserOnline,
    getBrowserOnlineSnapshot,
    getBrowserOnlineServerSnapshot,
  )
}
