import { useEffect, useMemo, useSyncExternalStore } from 'react'

import { EJSON } from '../../ejson'
import { useClient } from '../../react'
import { createSqliteLiveView } from '../client'
import type {
  SqliteLiveArgsOf,
  SqliteLivePublicationDescriptor,
  SqliteLiveRow,
  SqliteLiveRowOf,
  SqliteLiveViewSnapshot,
} from '../types'

/**
 * Options accepted by `useSqliteLivePublication`.
 */
export interface UseSqliteLivePublicationOptions<
  TDescriptor extends SqliteLivePublicationDescriptor<
    string,
    unknown,
    SqliteLiveRow
  >,
> {
  /**
   * Typed named SQLite live publication descriptor.
   */
  readonly publication: TDescriptor
  /**
   * Subscription arguments inferred from `publication`.
   */
  readonly args: SqliteLiveArgsOf<TDescriptor>
}

/**
 * Subscribes a React component to a named SQLite live publication and
 * re-renders when snapshots or contiguous deltas arrive.
 */
export function useSqliteLivePublication<
  TDescriptor extends SqliteLivePublicationDescriptor<
    string,
    unknown,
    SqliteLiveRow
  >,
>(
  options: UseSqliteLivePublicationOptions<TDescriptor>,
): SqliteLiveViewSnapshot<SqliteLiveRowOf<TDescriptor>> & {
  /**
   * Requests a complete authoritative snapshot replacement from the server.
   */
  readonly resync: () => Promise<void>
} {
  const client = useClient()

  if (!client) {
    throw new Error('Client Not Found')
  }

  const argsKey = EJSON.stringify(options.args, { canonical: true })
  const view = useMemo(
    () =>
      createSqliteLiveView({
        client,
        publication: options.publication,
        args: options.args,
      }),
    [client, options.publication, argsKey],
  )

  const snapshot = useSyncExternalStore(
    view.subscribe,
    view.getSnapshot,
    view.getSnapshot,
  )

  useEffect(() => {
    void view.start()

    return () => {
      void view.stop()
    }
  }, [view])

  return {
    ...snapshot,
    resync: () => view.resync(),
  }
}
