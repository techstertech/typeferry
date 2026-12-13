export { broadcastTokenRefresh, setupCrossTabSync } from './cross-tab-sync'
export { refreshAccessToken, setupTokenRefreshOnExpiry } from './token-refresh'
export { authenticateNativeSession } from './native-session'
export type { NativeAccessSession, NativeSessionOptions } from './native-session'
export { createNativeHttpFetch } from './native-http'
export type { NativeHttpBridge } from './native-http'
export {
  awaitSessionReadiness,
  createSessionDispatchGate,
  DEFAULT_SESSION_CONTROL_METHODS,
  publishVerifiedSession,
  type AdmittedSession,
  type ReadinessOptions,
  type SessionDispatchOptions,
} from './session-admission'
export {
  createCoalescingExecutor,
  reauthenticateSession,
  type CoalescingExecutor,
  type ReauthenticateClient,
} from './session-recovery'
export {
  attemptSessionRestore,
  clearSessionRestoreHint,
  createSessionRestoreHint,
  DEFAULT_SESSION_RESTORE_HINT_KEY,
  hasSessionRestoreHint,
  isTerminalSessionRestoreError,
  markSessionRestoreHint,
  persistSessionRestoreHint,
  shouldAttemptSessionRestore,
  type SessionRestoreAttemptOptions,
  type SessionRestoreHint,
  type SessionRestoreResult,
  type SessionRestoreStorage,
} from './session-restore-hint'
