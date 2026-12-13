export {
  APPLE_APP_SITE_ASSOCIATION_PATH,
  createAppleAppSiteAssociationPayload,
  createAppleAppSiteAssociationRoute,
  DEFAULT_AASA_CACHE_CONTROL,
  registerAppleAppSiteAssociationRoute,
  type AppleAppSiteAssociationAppLinks,
  type AppleAppSiteAssociationOptions,
  type AppleAppSiteAssociationPayload,
} from './apple-app-site-association'
export {
  clearRefreshTokenCookie,
  getRefreshTokenFromRequest,
  setRefreshTokenCookie,
} from './cookie-utils'
export { parseDeviceInfo } from './device-info'
export { decodeToken, signAccessToken, verifyAccessToken } from './jwt-utils'
export { InMemorySessionManager } from './session-manager'
export { NativeAuthHandoff } from './native-handoff'
export type {
  NativeAuthGrant,
  NativeAuthGrantConsume,
  NativeAuthGrantStore,
  NativeAuthHandoffOptions,
} from './native-handoff'
export {
  createNativeAuthRoutes,
  registerNativeAuthRoutes,
  type NativeAuthEndpoints,
  type NativeAuthErrorMessages,
  type NativeAuthIssuedSession,
  type NativeAuthRoutesOptions,
} from './native-auth-routes'
export {
  createWebSocketAuthenticator,
  DEFAULT_MAX_CREDENTIAL_LENGTH,
  DEFAULT_WEBSOCKET_LOOKUP_TIMEOUT_MS,
  DEFAULT_WEBSOCKET_RECHECK_INTERVAL_MS,
  extractWebSocketCredential,
  type WebSocketAuthenticatorOptions,
  type WebSocketCredential,
  type WebSocketSessionAuthority,
} from './websocket-authenticator'
