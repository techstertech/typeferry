import type { Client } from '../client'
import { ClientEvents, Presentation } from '../utils'
import { canonicalSqliteLiveId, isValidSqliteLiveId } from './identity'
import {
  SQLITE_LIVE_EVENT,
  SQLITE_LIVE_ORDERED_WINDOW_CAPABILITY,
  SQLITE_LIVE_RESYNC_METHOD,
  SQLITE_LIVE_SUBSCRIBE_METHOD,
  SQLITE_LIVE_UNSUBSCRIBE_METHOD,
  SqliteLiveStatus,
  type SqliteLiveArgsOf,
  type SqliteLiveDelta,
  type SqliteLiveEvent,
  type SqliteLivePublicationDescriptor,
  type SqliteLiveRow,
  type SqliteLiveRowOf,
  type SqliteLiveSnapshot,
  type SqliteLiveViewSnapshot,
  type SqliteLiveViewStatus,
} from './types'
import { applySqliteLiveWindowSplice } from './window'

const SQLITE_LIVE_MAX_EARLY_DELTAS = 1_000

const LIVE_RPC_CALL_OPTIONS = {
  http: false,
  httpFallback: false,
} as const

/**
 * Options used to create one framework-independent SQLite live view.
 */
export interface CreateSqliteLiveViewOptions<
  TDescriptor extends SqliteLivePublicationDescriptor<
    string,
    unknown,
    SqliteLiveRow
  >,
> {
  /**
   * Connected TypeFerry client owning the WebSocket subscription.
   */
  readonly client: Client
  /**
   * Typed named publication descriptor.
   */
  readonly publication: TDescriptor
  /**
   * Subscription arguments inferred from `publication`.
   */
  readonly args: SqliteLiveArgsOf<TDescriptor>
}

/**
 * Framework-independent materialized SQLite live query view.
 *
 * Maintains an immutable snapshot from a server-owned initial snapshot and
 * contiguous sequence deltas, automatically resynchronizing on sequence gaps,
 * server `resync-required` signals, or WebSocket reconnections.
 */
export class SqliteLiveView<
  TDescriptor extends SqliteLivePublicationDescriptor<
    string,
    unknown,
    SqliteLiveRow
  >,
> {
  private readonly rowsByKey = new Map<
    string,
    SqliteLiveRowOf<TDescriptor>
  >()
  private readonly listeners = new Set<() => void>()
  private readonly bufferedDeltas: SqliteLiveDelta<
    SqliteLiveRowOf<TDescriptor>
  >[] = []

  private subscriptionId = Presentation.uuid()
  private attached = false
  private generation: string | null = null
  private sequence = 0
  private stopped = false
  private startPromise: Promise<void> | null = null
  private resyncPromise: Promise<void> | null = null
  private connectionEpoch = 0
  private ordered = false
  private orderedRows: readonly SqliteLiveRowOf<TDescriptor>[] = []
  private snapshot: SqliteLiveViewSnapshot<SqliteLiveRowOf<TDescriptor>> = {
    status: SqliteLiveStatus.CONNECTING,
    rows: [],
    error: null,
  }

  /**
   * Creates an idle live view handle without attaching client listeners;
   * call `start()` to attach listeners and subscribe.
   */
  constructor(
    private readonly options: CreateSqliteLiveViewOptions<TDescriptor>,
  ) {}

  /**
   * Returns the current immutable view state consumed by UI adapters.
   */
  readonly getSnapshot = (): SqliteLiveViewSnapshot<
    SqliteLiveRowOf<TDescriptor>
  > => this.snapshot

  /**
   * Registers a state-change listener compatible with `useSyncExternalStore`.
   */
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)

    return () => {
      this.listeners.delete(listener)
    }
  }

  /**
   * Attaches transport listeners and starts the WebSocket subscription.
   *
   * If the view was previously stopped (for example during `<React.StrictMode>`
   * effect cleanup and remount), `start()` rotates `subscriptionId` so any
   * in-flight `unsubscribe` RPC from the retired cycle cannot cancel the
   * restarted subscription.
   */
  start(): Promise<void> {
    if (this.stopped) {
      this.stopped = false
      this.connectionEpoch += 1
      this.subscriptionId = Presentation.uuid()
      this.startPromise = null
      this.resyncPromise = null
      this.generation = null
      this.sequence = 0
      this.bufferedDeltas.length = 0
    }

    this.attachListeners()

    if (!this.startPromise) {
      const epoch = this.connectionEpoch
      const promise = this.subscribeRemote(epoch).finally(() => {
        if (this.startPromise === promise) {
          this.startPromise = null
        }
      })

      this.startPromise = promise
    }

    return this.startPromise
  }

  /**
   * Replaces local materialized state from an authoritative server snapshot.
   */
  resync(): Promise<void> {
    if (this.stopped) {
      return Promise.resolve()
    }

    if (!this.generation) {
      return this.start()
    }

    if (!this.resyncPromise) {
      this.updateSnapshot(SqliteLiveStatus.RESYNCING)
      const epoch = this.connectionEpoch
      const targetSubscriptionId = this.subscriptionId
      const staleGeneration = this.generation
      const promise = this.options.client
        .call<unknown, SqliteLiveSnapshot<SqliteLiveRowOf<TDescriptor>>>(
          SQLITE_LIVE_RESYNC_METHOD,
          {
            subscriptionId: targetSubscriptionId,
            staleGeneration,
          },
          LIVE_RPC_CALL_OPTIONS,
        )
        .then(snapshot => {
          if (epoch === this.connectionEpoch) {
            this.applySnapshot(snapshot)
          }
        })
        .catch(error => {
          if (epoch === this.connectionEpoch) {
            this.fail(error)
          }
        })
        .finally(() => {
          if (this.resyncPromise === promise) {
            this.resyncPromise = null
          }
        })

      this.resyncPromise = promise
    }

    return this.resyncPromise
  }

  /**
   * Stops local delivery and releases the server subscription when connected.
   */
  async stop(): Promise<void> {
    if (this.stopped) {
      return
    }

    const wasAttached = this.attached
    const retiredSubscriptionId = this.subscriptionId
    this.stopped = true
    this.connectionEpoch += 1
    this.startPromise = null
    this.resyncPromise = null
    this.generation = null
    this.sequence = 0
    this.detachListeners()
    this.rowsByKey.clear()
    this.orderedRows = []
    this.bufferedDeltas.length = 0
    this.updateSnapshot(SqliteLiveStatus.STOPPED)

    if (wasAttached && this.options.client.clientSocket.ready) {
      await this.options.client
        .call(
          SQLITE_LIVE_UNSUBSCRIBE_METHOD,
          { subscriptionId: retiredSubscriptionId },
          { ...LIVE_RPC_CALL_OPTIONS, ignoreInit: true },
        )
        .catch(() => undefined)
    }
  }

  private attachListeners(): void {
    if (this.attached) {
      return
    }

    this.attached = true
    this.options.client.on(SQLITE_LIVE_EVENT, this.handleEvent)
    this.options.client.on(ClientEvents.INITIALIZED, this.handleInitialized)
    this.options.client.on(ClientEvents.WEBSOCKET_CLOSED, this.handleClosed)
    this.options.client.on(ClientEvents.LOGOUT, this.handleLogout)
  }

  private detachListeners(): void {
    if (!this.attached) {
      return
    }

    this.attached = false
    this.options.client.off(SQLITE_LIVE_EVENT, this.handleEvent)
    this.options.client.off(ClientEvents.INITIALIZED, this.handleInitialized)
    this.options.client.off(ClientEvents.WEBSOCKET_CLOSED, this.handleClosed)
    this.options.client.off(ClientEvents.LOGOUT, this.handleLogout)
  }

  private async subscribeRemote(epoch: number): Promise<void> {
    const targetSubscriptionId = this.subscriptionId
    this.updateSnapshot(SqliteLiveStatus.CONNECTING)

    try {
      const snapshot = await this.options.client.call<
        unknown,
        SqliteLiveSnapshot<SqliteLiveRowOf<TDescriptor>>
      >(
        SQLITE_LIVE_SUBSCRIBE_METHOD,
        {
          subscriptionId: targetSubscriptionId,
          publication: this.options.publication.name,
          args: this.options.args,
          capabilities: [SQLITE_LIVE_ORDERED_WINDOW_CAPABILITY],
        },
        LIVE_RPC_CALL_OPTIONS,
      )

      if (epoch === this.connectionEpoch) {
        this.applySnapshot(snapshot)
      }
    } catch (error) {
      if (epoch === this.connectionEpoch) {
        this.fail(error)
      }
    }
  }

  private applySnapshot(
    snapshot: SqliteLiveSnapshot<SqliteLiveRowOf<TDescriptor>>,
  ): void {
    if (this.stopped) {
      return
    }

    if (snapshot.ordered) {
      const seen = new Set<string>()
      for (const row of snapshot.rows) {
        if (!row || typeof row !== 'object' || !isValidSqliteLiveId(row.id)) {
          this.fail(new Error('SQLite live snapshot contained an invalid row id.'))
          return
        }

        const key = canonicalSqliteLiveId(row.id)
        if (seen.has(key)) {
          this.fail(new Error('SQLite live snapshot contained duplicate row ids.'))
          return
        }

        seen.add(key)
      }

      this.rowsByKey.clear()
      this.ordered = true
      this.orderedRows = [...snapshot.rows]
    } else {
      const nextMap = new Map<string, SqliteLiveRowOf<TDescriptor>>()
      for (const row of snapshot.rows) {
        if (!row || typeof row !== 'object' || !isValidSqliteLiveId(row.id)) {
          this.fail(new Error('SQLite live snapshot contained an invalid row id.'))
          return
        }

        const key = canonicalSqliteLiveId(row.id)
        if (nextMap.has(key)) {
          this.fail(new Error('SQLite live snapshot contained duplicate row ids.'))
          return
        }

        nextMap.set(key, row)
      }

      this.orderedRows = []
      this.ordered = false
      this.rowsByKey.clear()
      for (const [key, row] of nextMap) {
        this.rowsByKey.set(key, row)
      }
    }

    this.generation = snapshot.generation
    this.sequence = snapshot.sequence

    const buffered = this.bufferedDeltas.splice(0)

    for (const delta of buffered) {
      if (delta.generation !== this.generation) continue
      if (delta.sequence <= this.sequence) continue

      if (!this.applyDelta(delta)) {
        const activeResync = this.resyncPromise
        if (activeResync) {
          void activeResync.then(() => this.resync())
        } else {
          void this.resync()
        }
        return
      }
    }

    this.updateSnapshot(SqliteLiveStatus.READY)
  }

  private readonly handleEvent = (event: SqliteLiveEvent): void => {
    if (
      this.stopped ||
      !event ||
      typeof event !== 'object' ||
      event.subscriptionId !== this.subscriptionId
    ) {
      return
    }

    if (event.type === 'resync-required') {
      if (!this.generation || event.staleGeneration === this.generation) {
        void this.resync()
      }
      return
    }

    const delta = event as SqliteLiveDelta<SqliteLiveRowOf<TDescriptor>>

    if (this.snapshot.status !== SqliteLiveStatus.READY || !this.generation) {
      if (this.bufferedDeltas.length >= SQLITE_LIVE_MAX_EARLY_DELTAS) {
        this.bufferedDeltas.length = 0
        if (this.generation) {
          void this.resync()
        }
        return
      }

      this.bufferedDeltas.push(delta)
      return
    }

    if (delta.generation !== this.generation) {
      void this.resync()
      return
    }

    if (delta.sequence <= this.sequence) {
      return
    }

    if (!this.applyDelta(delta)) {
      void this.resync()
    }
  }

  private applyDelta(
    delta: SqliteLiveDelta<SqliteLiveRowOf<TDescriptor>>,
  ): boolean {
    if (
      delta.sequence !== this.sequence + 1 ||
      !Array.isArray(delta.operations)
    ) {
      return false
    }

    let stagedOrderedRows = this.orderedRows
    const stagedRowsByKey = this.ordered ? null : new Map(this.rowsByKey)

    for (const operation of delta.operations) {
      if (!operation || typeof operation !== 'object') {
        return false
      }

      if (operation.type === 'window-splice') {
        if (!this.ordered || !Array.isArray(operation.rows)) {
          return false
        }

        const applied = applySqliteLiveWindowSplice(stagedOrderedRows, operation)
        if (!applied) {
          return false
        }

        stagedOrderedRows = applied
        continue
      }

      if (this.ordered || !stagedRowsByKey) {
        return false
      }

      if (operation.type === 'removed') {
        if (!isValidSqliteLiveId(operation.id)) {
          return false
        }

        stagedRowsByKey.delete(canonicalSqliteLiveId(operation.id))
      } else if (operation.type === 'added' || operation.type === 'changed') {
        if (
          !operation.row ||
          typeof operation.row !== 'object' ||
          !isValidSqliteLiveId(operation.row.id)
        ) {
          return false
        }

        stagedRowsByKey.set(
          canonicalSqliteLiveId(operation.row.id),
          operation.row,
        )
      } else {
        return false
      }
    }

    if (this.ordered) {
      this.orderedRows = stagedOrderedRows
    } else if (stagedRowsByKey) {
      this.rowsByKey.clear()
      for (const [key, row] of stagedRowsByKey) {
        this.rowsByKey.set(key, row)
      }
    }

    this.sequence = delta.sequence
    this.updateSnapshot(SqliteLiveStatus.READY)

    return true
  }

  private readonly handleInitialized = (): void => {
    if (!this.stopped) {
      void this.start()
    }
  }

  private readonly handleClosed = (): void => {
    if (!this.stopped) {
      this.connectionEpoch += 1
      this.startPromise = null
      this.resyncPromise = null
      this.generation = null
      this.sequence = 0
      this.bufferedDeltas.length = 0
      this.updateSnapshot(SqliteLiveStatus.CONNECTING)
    }
  }

  private readonly handleLogout = (): void => {
    if (!this.stopped) {
      this.connectionEpoch += 1
      this.startPromise = null
      this.resyncPromise = null
      this.generation = null
      this.sequence = 0
      this.ordered = false
      this.rowsByKey.clear()
      this.orderedRows = []
      this.bufferedDeltas.length = 0
      this.updateSnapshot(SqliteLiveStatus.CONNECTING)
    }
  }

  private fail(error: unknown): void {
    const normalized =
      error instanceof Error ? error : new Error(String(error))

    this.snapshot = {
      status: SqliteLiveStatus.ERROR,
      rows: this.currentRows(),
      error: normalized,
    }
    this.notify()
  }

  private updateSnapshot(status: SqliteLiveViewStatus): void {
    this.snapshot = {
      status,
      rows: this.currentRows(),
      error: null,
    }
    this.notify()
  }

  private currentRows(): readonly SqliteLiveRowOf<TDescriptor>[] {
    return this.ordered
      ? [...this.orderedRows]
      : [...this.rowsByKey.values()]
  }

  private notify(): void {
    for (const listener of this.listeners) {
      listener()
    }
  }
}

/**
 * Creates one typed framework-independent SQLite live view.
 */
export function createSqliteLiveView<
  TDescriptor extends SqliteLivePublicationDescriptor<
    string,
    unknown,
    SqliteLiveRow
  >,
>(
  options: CreateSqliteLiveViewOptions<TDescriptor>,
): SqliteLiveView<TDescriptor> {
  return new SqliteLiveView(options)
}
