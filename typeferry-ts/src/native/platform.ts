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

const MAX_DOWNLOAD_FILENAME_BYTES = 255

function validateDownloadUrl(rawUrl: string, allowBlob: boolean): string {
  const trimmed = rawUrl.trim()
  if (!trimmed) {
    throw new Error('Download URL must not be empty')
  }

  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    return trimmed
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('Download URL is malformed')
  }

  if (
    parsed.protocol !== 'https:' &&
    parsed.protocol !== 'http:' &&
    !(allowBlob && parsed.protocol === 'blob:')
  ) {
    throw new Error(`Unsupported download URL scheme: ${parsed.protocol}`)
  }

  return trimmed
}

function validateDownloadFilename(filename: string): string {
  if (
    !filename ||
    filename.startsWith('.') ||
    filename.includes('/') ||
    filename.includes('\\')
  ) {
    throw new Error('A safe download filename is required')
  }

  for (let index = 0; index < filename.length; index += 1) {
    const code = filename.charCodeAt(index)
    if (code < 0x20 || code === 0x7f) {
      throw new Error('Download filename contains control characters')
    }
  }

  if (new TextEncoder().encode(filename).length > MAX_DOWNLOAD_FILENAME_BYTES) {
    throw new Error('Download filename exceeds 255 bytes')
  }

  return filename
}

/**
 * Streams signed URL downloads to the native share sheet on iOS while keeping
 * standard anchor downloads for web browsers.
 */
export async function downloadFile(url: string, filename: string): Promise<void> {
  const nativeIos = isNativeIosTarget()
  const safeUrl = validateDownloadUrl(url, !nativeIos)
  const safeFilename = validateDownloadFilename(filename)

  if (nativeIos) {
    await TypeFerryNative.shareFile({ url: safeUrl, fileName: safeFilename })
    return
  }

  const link = document.createElement('a')
  link.href = safeUrl
  link.download = safeFilename
  document.body.appendChild(link)
  link.click()
  link.remove()
}
