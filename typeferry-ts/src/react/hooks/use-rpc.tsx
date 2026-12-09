import type { ServerMethods } from '../../utils'
import { useClient } from './use-client'

/**
 * Returns the typed `client.rpc` proxy from the nearest `ClientProvider`.
 *
 * Returns `null` during server-side rendering and throws if used outside a
 * `ClientProvider` in the browser.
 */
export function useRpc<
  T extends ServerMethods = ServerMethods,
>(): T | null {
  const client = useClient<T>()

  return client ? client.rpc : null
}
