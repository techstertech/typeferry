// Types
export type {
  AccessTokenPayload,
  AuthConfig,
  AuthContext,
  CookieOptions,
  CrossTabSyncConfig,
  DeviceInfo,
  Session,
  SessionManager,
  TokenPair,
  TokenRefreshConfig,
} from './types'

// Server utilities
export {
  clearRefreshTokenCookie,
  getRefreshTokenFromRequest,
  setRefreshTokenCookie,
} from './server/cookie-utils'
export { parseDeviceInfo } from './server/device-info'
export {
  decodeToken,
  signAccessToken,
  verifyAccessToken,
} from './server/jwt-utils'
export { InMemorySessionManager } from './server/session-manager'
export { NativeAuthHandoff } from './server/native-handoff'
export type {
  NativeAuthGrant,
  NativeAuthGrantConsume,
  NativeAuthGrantStore,
  NativeAuthHandoffOptions,
} from './server/native-handoff'
export {
  createNativeAuthRoutes,
  registerNativeAuthRoutes,
  type NativeAuthEndpoints,
  type NativeAuthErrorMessages,
  type NativeAuthIssuedSession,
  type NativeAuthRoutesOptions,
} from './server/native-auth-routes'
export {
  createWebSocketAuthenticator,
  DEFAULT_MAX_CREDENTIAL_LENGTH,
  DEFAULT_WEBSOCKET_LOOKUP_TIMEOUT_MS,
  DEFAULT_WEBSOCKET_RECHECK_INTERVAL_MS,
  extractWebSocketCredential,
  type WebSocketAuthenticatorOptions,
  type WebSocketCredential,
  type WebSocketSessionAuthority,
} from './server/websocket-authenticator'

// Client utilities
export {
  broadcastTokenRefresh,
  setupCrossTabSync,
} from './client/cross-tab-sync'
export {
  refreshAccessToken,
  setupTokenRefreshOnExpiry,
} from './client/token-refresh'
export { authenticateNativeSession } from './client/native-session'
export type { NativeAccessSession, NativeSessionOptions } from './client/native-session'
export { createNativeHttpFetch } from './client/native-http'
export type { NativeHttpBridge } from './client/native-http'
export {
  awaitSessionReadiness,
  createSessionDispatchGate,
  DEFAULT_SESSION_CONTROL_METHODS,
  publishVerifiedSession,
  type AdmittedSession,
  type ReadinessOptions,
  type SessionDispatchOptions,
} from './client/session-admission'
export {
  createCoalescingExecutor,
  reauthenticateSession,
  type CoalescingExecutor,
  type ReauthenticateClient,
} from './client/session-recovery'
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
} from './client/session-restore-hint'
