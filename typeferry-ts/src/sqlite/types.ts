/**
 * Reserved WebSocket RPC used to create a connection-owned SQLite live subscription.
 */
export const SQLITE_LIVE_SUBSCRIBE_METHOD = 'sqlite:live:subscribe' as const

/**
 * Reserved WebSocket RPC used to replace a stale SQLite live subscription snapshot.
 */
export const SQLITE_LIVE_RESYNC_METHOD = 'sqlite:live:resync' as const

/**
 * Reserved WebSocket RPC used to stop a connection-owned SQLite live subscription.
 */
export const SQLITE_LIVE_UNSUBSCRIBE_METHOD = 'sqlite:live:unsubscribe' as const

/**
 * Reserved server-pushed event carrying SQLite live deltas and resync controls.
 */
export const SQLITE_LIVE_EVENT = 'sqlite:live:delta' as const

/**
 * Client capability required before an ordered `window-splice` can be delivered.
 */
export const SQLITE_LIVE_ORDERED_WINDOW_CAPABILITY =
  'ordered-window-splice-v1' as const

/**
 * Default maximum SQLite live subscriptions owned by one WebSocket connection.
 */
export const SQLITE_LIVE_MAX_SUBSCRIPTIONS_PER_CONNECTION = 32

/**
 * Default maximum rows accepted in one SQLite live snapshot.
 */
export const SQLITE_LIVE_MAX_SNAPSHOT_ROWS = 10_000

/**
 * Default native WebSocket queue size before a subscription becomes stale.
 */
export const SQLITE_LIVE_MAX_BUFFERED_BYTES = 2 * 1024 * 1024

/**
 * Time allowed for a slow consumer to recover before its socket is closed.
 */
export const SQLITE_LIVE_SLOW_CONSUMER_GRACE_MS = 30_000

/**
 * Stable row key supported on the TypeFerry EJSON wire.
 *
 * Keys must be either a non-empty string or a safe JavaScript integer.
 */
export type SqliteLiveId = string | number

/**
 * Minimum client-visible row contract materialized by a SQLite live publication.
 */
export interface SqliteLiveRow {
  /**
   * Source-owned stable primary key or composite key string.
   */
  readonly id: SqliteLiveId
}

declare const SQLITE_LIVE_ARGS: unique symbol
declare const SQLITE_LIVE_ROW: unique symbol

/**
 * Browser-safe publication contract shared between server definitions and clients.
 */
export interface SqliteLivePublicationDescriptor<
  TName extends string,
  TArgs,
  TRow extends SqliteLiveRow,
> {
  /**
   * Server-registered publication name.
   */
  readonly name: TName
  /**
   * Phantom argument type used by client inference.
   */
  readonly [SQLITE_LIVE_ARGS]?: TArgs
  /**
   * Phantom row type used by client inference.
   */
  readonly [SQLITE_LIVE_ROW]?: TRow
}

/**
 * Extracts the argument type carried by a SQLite live publication descriptor.
 */
export type SqliteLiveArgsOf<TDescriptor> =
  TDescriptor extends SqliteLivePublicationDescriptor<
    string,
    infer TArgs,
    SqliteLiveRow
  >
    ? TArgs
    : never

/**
 * Extracts the materialized row type carried by a SQLite live publication descriptor.
 */
export type SqliteLiveRowOf<TDescriptor> =
  TDescriptor extends SqliteLivePublicationDescriptor<
    string,
    unknown,
    infer TRow
  >
    ? TRow
    : never

/**
 * Creates a browser-safe SQLite live publication descriptor factory with inferred name.
 */
export function sqliteLivePublication<
  TArgs,
  TRow extends SqliteLiveRow,
>(): <const TName extends string>(
  name: TName,
) => SqliteLivePublicationDescriptor<TName, TArgs, TRow> {
  return <const TName extends string>(
    name: TName,
  ): SqliteLivePublicationDescriptor<TName, TArgs, TRow> => ({ name })
}

/**
 * Untrusted client request to start a connection-owned SQLite live subscription.
 */
export interface SqliteLiveSubscribeRequest {
  /**
   * Stable client-generated subscription identifier.
   */
  readonly subscriptionId: string
  /**
   * Registered server publication name.
   */
  readonly publication: string
  /**
   * Publication-specific arguments validated by the server.
   */
  readonly args: unknown
  /**
   * Optional wire capabilities understood by the subscribing client.
   */
  readonly capabilities?: readonly string[]
}

/**
 * Client request to replace a stale subscription generation with a fresh snapshot.
 */
export interface SqliteLiveResyncRequest {
  /**
   * Existing connection-owned subscription identifier.
   */
  readonly subscriptionId: string
  /**
   * Generation observed by the requesting client.
   */
  readonly staleGeneration: string
}

/**
 * Client request to stop a connection-owned SQLite live subscription.
 */
export interface SqliteLiveUnsubscribeRequest {
  /**
   * Existing connection-owned subscription identifier.
   */
  readonly subscriptionId: string
}

/**
 * Complete authoritative state returned by subscribe and resync RPCs.
 */
export interface SqliteLiveSnapshot<
  TRow extends SqliteLiveRow = SqliteLiveRow,
> {
  /**
   * Stable connection-owned subscription identifier.
   */
  readonly subscriptionId: string
  /**
   * Incarnation identifier replaced by every resnapshot.
   */
  readonly generation: string
  /**
   * Last sequence represented by the snapshot.
   */
  readonly sequence: number
  /**
   * Whether row array order is part of the authoritative contract.
   */
  readonly ordered: boolean
  /**
   * Complete authoritative result set or ordered window.
   */
  readonly rows: readonly TRow[]
}

/**
 * Atomic positional splice operation for ordered SQLite live publications.
 */
export interface SqliteLiveWindowSpliceOperation<
  TRow extends SqliteLiveRow = SqliteLiveRow,
> {
  /**
   * Positional operation discriminator.
   */
  readonly type: 'window-splice'
  /**
   * Zero-based index in the current ordered row array.
   */
  readonly index: number
  /**
   * Number of current rows removed starting at `index`.
   */
  readonly deleteCount: number
  /**
   * Authoritative replacement rows inserted at `index`.
   */
  readonly rows: readonly TRow[]
}

/**
 * Semantic row operation emitted after an authoritative snapshot.
 */
export type SqliteLiveOperation<TRow extends SqliteLiveRow = SqliteLiveRow> =
  | {
      readonly type: 'added'
      readonly row: TRow
    }
  | {
      readonly type: 'changed'
      readonly row: TRow
    }
  | {
      readonly type: 'removed'
      readonly id: SqliteLiveId
    }
  | SqliteLiveWindowSpliceOperation<TRow>

/**
 * Contiguous atomic operation batch for one subscription generation.
 */
export interface SqliteLiveDelta<TRow extends SqliteLiveRow = SqliteLiveRow> {
  /**
   * Discriminator for data messages.
   */
  readonly type: 'delta'
  /**
   * Target subscription identifier.
   */
  readonly subscriptionId: string
  /**
   * Target subscription generation.
   */
  readonly generation: string
  /**
   * Monotonically increasing connection-local sequence number.
   */
  readonly sequence: number
  /**
   * Semantic operations applied atomically by the client.
   */
  readonly operations: readonly SqliteLiveOperation<TRow>[]
}

/**
 * Control message instructing the client to replace its stale generation.
 */
export interface SqliteLiveResyncRequired {
  /**
   * Discriminator for resync control messages.
   */
  readonly type: 'resync-required'
  /**
   * Target subscription identifier.
   */
  readonly subscriptionId: string
  /**
   * Generation that must no longer be treated as ready.
   */
  readonly staleGeneration: string
}

/**
 * Payload carried over `SQLITE_LIVE_EVENT`.
 */
export type SqliteLiveEvent<TRow extends SqliteLiveRow = SqliteLiveRow> =
  | SqliteLiveDelta<TRow>
  | SqliteLiveResyncRequired

/**
 * Lifecycle state values exposed by `SqliteLiveView`.
 */
export const SqliteLiveStatus = {
  CONNECTING: 'connecting',
  READY: 'ready',
  RESYNCING: 'resyncing',
  STOPPED: 'stopped',
  ERROR: 'error',
} as const

/**
 * Lifecycle state union exposed by `SqliteLiveView`.
 */
export type SqliteLiveViewStatus =
  (typeof SqliteLiveStatus)[keyof typeof SqliteLiveStatus]

/**
 * Public immutable client state for one SQLite live view.
 */
export interface SqliteLiveViewSnapshot<TRow extends SqliteLiveRow> {
  /**
   * Current view lifecycle status.
   */
  readonly status: SqliteLiveViewStatus
  /**
   * Complete immutable result set in authoritative order when configured.
   */
  readonly rows: readonly TRow[]
  /**
   * Current failure when `status` is `'error'`.
   */
  readonly error: Error | null
}
