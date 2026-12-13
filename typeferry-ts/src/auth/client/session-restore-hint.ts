import type { TypeFerryContext } from '../../client/context-manager'
import { isTokenExpired } from '../../client/context-manager'

/** Default storage key used to track cookie-backed session restore eligibility. */
export const DEFAULT_SESSION_RESTORE_HINT_KEY =
  'typeferry:has-refresh-session'

/** Minimal synchronous web storage subset used by session restore hints. */
export type SessionRestoreStorage = Pick<
  Storage,
  'getItem' | 'removeItem' | 'setItem'
>

/** Scoped helper bound to one storage key. */
export interface SessionRestoreHint {
  readonly key: string
  has(storage?: SessionRestoreStorage | null): boolean
  mark(storage?: SessionRestoreStorage | null): void
  clear(storage?: SessionRestoreStorage | null): void
  persist(authenticated: boolean, storage?: SessionRestoreStorage | null): void
  shouldAttempt(
    context: TypeFerryContext,
    hasRestoreHint?: boolean,
    hasFallbackIndicator?: boolean,
  ): boolean
}

/** Observable completion states for one cookie-backed session restore attempt. */
export type SessionRestoreResult =
  | { readonly status: 'cancelled' }
  | { readonly status: 'offline' }
  | { readonly status: 'skipped' }
  | { readonly status: 'restored' }
  | { readonly status: 'terminal-failure' }
  | { readonly error: unknown; readonly status: 'transient-failure' }

/** Dependencies for {@link attemptSessionRestore}. */
export interface SessionRestoreAttemptOptions {
  readonly context: TypeFerryContext
  readonly hasFallbackIndicator?: boolean
  readonly storageKey?: string
  readonly storage?: SessionRestoreStorage | null
  readonly isActive?: () => boolean
  readonly isOnline?: () => boolean
  readonly onTerminalFailure: () => void
  readonly reauthenticate: () => Promise<void>
  readonly restore: () => Promise<unknown>
  readonly retryDelaysMs?: readonly number[]
  readonly wait?: (delayMs: number) => Promise<void>
}

const DEFAULT_RETRY_DELAYS_MS = [250, 750, 1_500] as const
const SESSION_RESTORE_CANCELLED = Symbol('session-restore-cancelled')

function resolveStorage(
  storage?: SessionRestoreStorage | null,
): SessionRestoreStorage | null {
  if (storage !== undefined) return storage
  if (typeof window === 'undefined') return null
  return window.localStorage
}

/** Returns whether a previous session established cookie-backed refresh eligibility. */
export function hasSessionRestoreHint(
  storage?: SessionRestoreStorage | null,
  storageKey = DEFAULT_SESSION_RESTORE_HINT_KEY,
): boolean {
  const targetStorage = resolveStorage(storage)
  if (!targetStorage) return false

  try {
    return targetStorage.getItem(storageKey) === 'true'
  } catch {
    return false
  }
}

/** Records only a boolean flag indicating refresh-cookie eligibility (never tokens). */
export function markSessionRestoreHint(
  storage?: SessionRestoreStorage | null,
  storageKey = DEFAULT_SESSION_RESTORE_HINT_KEY,
): void {
  const targetStorage = resolveStorage(storage)
  if (!targetStorage) return

  try {
    targetStorage.setItem(storageKey, 'true')
  } catch {
    // Unavailable storage must not invalidate an active in-memory session.
  }
}

/** Removes the restore eligibility hint on logout or terminal auth revocation. */
export function clearSessionRestoreHint(
  storage?: SessionRestoreStorage | null,
  storageKey = DEFAULT_SESSION_RESTORE_HINT_KEY,
): void {
  const targetStorage = resolveStorage(storage)
  if (!targetStorage) return

  try {
    targetStorage.removeItem(storageKey)
  } catch {
    // Unavailable storage must not block terminal session cleanup.
  }
}

/** Marks restore eligibility once authentication succeeds. */
export function persistSessionRestoreHint(
  authenticated: boolean,
  storage?: SessionRestoreStorage | null,
  storageKey = DEFAULT_SESSION_RESTORE_HINT_KEY,
): void {
  if (authenticated) {
    markSessionRestoreHint(storage, storageKey)
  }
}

/** Distinguishes terminal cookie rejection from recoverable network/transport errors. */
export function isTerminalSessionRestoreError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false

  const message = 'message' in error ? String(error.message) : ''
  const code = 'code' in error ? String(error.code) : ''
  const status = 'status' in error ? Number(error.status) : undefined
  const terminalMessages = [
    'missingRefreshToken',
    'invalidOrExpiredRefreshToken',
  ]
  const terminalTransportStatus = /^(?:401|403)\b/u.test(message.trim())
  const terminalStatus = status !== undefined && [401, 403].includes(status)

  return [
    terminalStatus,
    terminalTransportStatus,
    code === 'AUTHENTICATION_FAILED',
    message === 'Token refresh failed',
    terminalMessages.some((terminalMessage) =>
      message.includes(terminalMessage),
    ),
  ].includes(true)
}

/**
 * Determines whether client startup should attempt an HttpOnly-cookie token refresh.
 */
export function shouldAttemptSessionRestore(
  context: TypeFerryContext,
  hasRestoreHint = hasSessionRestoreHint(),
  hasFallbackIndicator = false,
): boolean {
  if (context.token) return isTokenExpired(context)
  return hasRestoreHint || hasFallbackIndicator
}

/** Creates a {@link SessionRestoreHint} helper bound to a custom storage key. */
export function createSessionRestoreHint(
  storageKey = DEFAULT_SESSION_RESTORE_HINT_KEY,
): SessionRestoreHint {
  return {
    key: storageKey,
    has: (storage) => hasSessionRestoreHint(storage, storageKey),
    mark: (storage) => markSessionRestoreHint(storage, storageKey),
    clear: (storage) => clearSessionRestoreHint(storage, storageKey),
    persist: (authenticated, storage) =>
      persistSessionRestoreHint(authenticated, storage, storageKey),
    shouldAttempt: (context, hasHint, hasFallbackIndicator) =>
      shouldAttemptSessionRestore(
        context,
        hasHint ?? hasSessionRestoreHint(undefined, storageKey),
        hasFallbackIndicator,
      ),
  }
}

async function waitForRetry(delayMs: number): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, delayMs)
  })
}

function resolveFailureAction(
  error: unknown,
  refreshed: boolean,
  onTerminalFailure: () => void,
  retryDelayMs: number | undefined,
): SessionRestoreResult | 'retry' | 'exhausted' {
  if (error === SESSION_RESTORE_CANCELLED) {
    return { status: 'cancelled' }
  }
  if (!refreshed && isTerminalSessionRestoreError(error)) {
    onTerminalFailure()
    return { status: 'terminal-failure' }
  }
  return retryDelayMs === undefined ? 'exhausted' : 'retry'
}

/**
 * Attempts one cookie-backed session restore + socket reauthentication transaction
 * with bounded backoff for transient failures.
 */
export async function attemptSessionRestore({
  context,
  hasFallbackIndicator = false,
  storageKey = DEFAULT_SESSION_RESTORE_HINT_KEY,
  storage,
  isActive = () => true,
  isOnline = () =>
    typeof navigator === 'undefined' || navigator.onLine !== false,
  onTerminalFailure,
  reauthenticate,
  restore,
  retryDelaysMs = DEFAULT_RETRY_DELAYS_MS,
  wait = waitForRetry,
}: SessionRestoreAttemptOptions): Promise<SessionRestoreResult> {
  if (
    !shouldAttemptSessionRestore(
      context,
      hasSessionRestoreHint(storage, storageKey),
      hasFallbackIndicator,
    )
  ) {
    return { status: 'skipped' }
  }

  if (!isOnline()) {
    return { status: 'offline' }
  }

  const assertActive = (): void => {
    if (!isActive()) throw SESSION_RESTORE_CANCELLED
  }

  let refreshed = false
  let lastError: unknown

  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
    try {
      assertActive()
      if (!refreshed) {
        await restore()
        assertActive()
        refreshed = true
        markSessionRestoreHint(storage, storageKey)
      }

      await reauthenticate()
      assertActive()
      return { status: 'restored' }
    } catch (error) {
      const retryDelayMs = retryDelaysMs[attempt]
      const action = resolveFailureAction(
        error,
        refreshed,
        onTerminalFailure,
        retryDelayMs,
      )
      if (action !== 'retry' && action !== 'exhausted') {
        return action
      }

      lastError = error
      if (action === 'exhausted' || retryDelayMs === undefined) break
      await wait(retryDelayMs)
    }
  }

  return { error: lastError, status: 'transient-failure' }
}
