import { createRequire } from 'node:module'
import type * as WsTypes from 'ws'
import type * as ZodTypes from 'zod'

export {
  signAccessToken,
  verifyAccessToken,
} from '../../typeferry-ts/dist/auth/server/index.js'
export {
  Client,
  LogLevel,
} from '../../typeferry-ts/dist/client/index.js'
export { EJSON } from '../../typeferry-ts/dist/ejson/index.js'
export {
  ClientNode,
  Server,
  type ClientNodeContext,
} from '../../typeferry-ts/dist/server/index.js'
export {
  ClientEvents,
  Presentation,
  ServerEvents,
  intercept,
} from '../../typeferry-ts/dist/utils/index.js'

const requireFromPackage = createRequire(
  new URL('../../typeferry-ts/package.json', import.meta.url),
)

const wsModule = requireFromPackage('ws') as typeof WsTypes
export const { z } = requireFromPackage('zod') as typeof ZodTypes
export const RawWebSocket: typeof WsTypes.WebSocket =
  wsModule.WebSocket ?? (wsModule as unknown as typeof WsTypes.WebSocket)
export type RawWebSocketInstance = WsTypes.WebSocket
