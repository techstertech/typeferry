import { isEmpty } from '../utils/lodash'
import EventEmitter2 from '../utils/event-emitter'

import { TypeFerryEvents, createIterator, Methods } from '../utils'
import type { Client } from './client'
import { LogLevel } from './logger'
import { DEFAULT_REQUEST_TIMEOUT_MS } from './request-lifetime'

const SUBSCRIPTION_DEBOUNCE_MS = 100
const SUBSCRIPTION_COMMIT_TIMEOUT_MS = DEFAULT_REQUEST_TIMEOUT_MS
const CHANNEL_CLOSED_REASON = Symbol('TypeFerryChannelClosed')

export class ClientChannel extends EventEmitter2 {
  client: Client | undefined
  name: string
  events: Set<string> = new Set()

  constructor(name: string) {
    super({
      maxListeners: 512,
    })

    if (typeof name !== 'string' || !name)
      throw new Error('the channel name needs to be a string')

    this.name = name
  }

  setClient(client: Client) {
    this.client = client
  }
  private pendingSubscriptions: Set<string> = new Set()
  private subscribeDebounceTimeout?: ReturnType<typeof setTimeout> | undefined
  private pendingSubscribeResolvers: Array<
    (result: Record<string, boolean>) => void
  > = []

  private pendingUnsubscriptions: Set<string> = new Set()
  private unsubscribeDebounceTimeout?: ReturnType<typeof setTimeout> | undefined
  private pendingUnsubscribeResolvers: Array<
    (result: Record<string, boolean>) => void
  > = []

  private activeCommitControllers: Set<AbortController> = new Set()

  private async commitPending(
    kind: 'subscribe' | 'unsubscribe',
  ): Promise<void> {
    const client = this.requireClient()
    const channel = this.name
    const isSubscribe = kind === 'subscribe'

    if (isSubscribe) {
      if (this.subscribeDebounceTimeout) {
        clearTimeout(this.subscribeDebounceTimeout)
        this.subscribeDebounceTimeout = undefined
      }
    } else if (this.unsubscribeDebounceTimeout) {
      clearTimeout(this.unsubscribeDebounceTimeout)
      this.unsubscribeDebounceTimeout = undefined
    }

    const pendingSet = isSubscribe
      ? this.pendingSubscriptions
      : this.pendingUnsubscriptions
    const resolverQueue = isSubscribe
      ? this.pendingSubscribeResolvers
      : this.pendingUnsubscribeResolvers
    const eventName = isSubscribe
      ? TypeFerryEvents.COMMIT_PENDING_SUBSCRIPTIONS
      : TypeFerryEvents.COMMIT_PENDING_UNSUBSCRIPTIONS
    const method = isSubscribe ? Methods.RPC_ON : Methods.RPC_OFF

    const allEvents = Array.from(pendingSet)
    pendingSet.clear()
    const resolvers = resolverQueue.splice(0, resolverQueue.length)

    if (isEmpty(allEvents)) {
      for (const resolve of resolvers) resolve({})
      return
    }

    const controller = new AbortController()
    this.activeCommitControllers.add(controller)

    const timeoutTimer = setTimeout(() => {
      controller.abort(new Error(`Timed out waiting for "${eventName}"`))
    }, SUBSCRIPTION_COMMIT_TIMEOUT_MS)

    const aborted = new Promise<never>((_resolve, reject) => {
      const onAbort = (): void => reject(controller.signal.reason)
      if (controller.signal.aborted) onAbort()
      else controller.signal.addEventListener('abort', onAbort, { once: true })
    })
    aborted.catch(() => undefined)

    let result: Record<string, boolean> = {}
    try {
      const callPromise = client.call<unknown, Record<string, boolean>>(
        method,
        { events: allEvents, channel },
        {
          httpFallback: false,
          timeout: SUBSCRIPTION_COMMIT_TIMEOUT_MS,
          signal: controller.signal,
        },
      )
      callPromise.catch(() => undefined)
      result = (await Promise.race([callPromise, aborted])) ?? {}
    } catch (error) {
      result = {}
      const closed =
        error === CHANNEL_CLOSED_REASON ||
        controller.signal.reason === CHANNEL_CLOSED_REASON
      if (!closed && controller.signal.aborted) {
        client.logger.subscription(
          LogLevel.ERROR,
          isSubscribe
            ? 'Failed to commit subscriptions'
            : 'Failed to commit unsubscriptions',
          { channel: this.name, events: Array.from(this.events) },
          error instanceof Error ? error : new Error(String(error)),
        )
      }
    } finally {
      clearTimeout(timeoutTimer)
      this.activeCommitControllers.delete(controller)
    }

    this.emit(eventName, result)
    for (const resolve of resolvers) resolve(result)
  }

  /**
   * Commits batched subscription requests via RPC.
   * Emits `{}` (not null) on failure so downstream `result[event]`
   * lookups don't crash with "Cannot read properties of null".
   */
  async commitPendingSubscriptions(): Promise<void> {
    await this.commitPending('subscribe')
  }

  async subscribe(event: string | string[]) {
    const events = Array.isArray(event) ? event : [event]

    if (isEmpty(events)) return {}

    for (const item of events) {
      this.events.add(item)
      this.pendingSubscriptions.add(item)
    }

    if (this.subscribeDebounceTimeout) {
      clearTimeout(this.subscribeDebounceTimeout)
    }

    const promise = new Promise<Record<string, boolean>>(resolve => {
      this.pendingSubscribeResolvers.push(resolve)
    })

    this.subscribeDebounceTimeout = setTimeout(
      this.commitPendingSubscriptions.bind(this),
      SUBSCRIPTION_DEBOUNCE_MS,
    )

    return promise
  }

  async commitPendingUnsubscriptions() {
    await this.commitPending('unsubscribe')
  }

  async unsubscribe(event: string | string[]) {
    const events = Array.isArray(event) ? event : [event]

    if (isEmpty(events)) return {}

    for (const item of events) {
      this.events.delete(item)
      this.pendingUnsubscriptions.add(item)
    }

    if (this.unsubscribeDebounceTimeout) {
      clearTimeout(this.unsubscribeDebounceTimeout)
    }

    const promise = new Promise<Record<string, boolean>>(resolve => {
      this.pendingUnsubscribeResolvers.push(resolve)
    })

    this.unsubscribeDebounceTimeout = setTimeout(
      this.commitPendingUnsubscriptions.bind(this),
      SUBSCRIPTION_DEBOUNCE_MS,
    )

    return promise
  }

  /**
   * Cancels pending debounced and in-flight subscription/unsubscription commits
   * during client teardown without emitting false timeout errors.
   */
  cancelPendingCommits(): void {
    if (this.subscribeDebounceTimeout) {
      clearTimeout(this.subscribeDebounceTimeout)
      this.subscribeDebounceTimeout = undefined
    }
    if (this.unsubscribeDebounceTimeout) {
      clearTimeout(this.unsubscribeDebounceTimeout)
      this.unsubscribeDebounceTimeout = undefined
    }

    this.pendingSubscriptions.clear()
    this.pendingUnsubscriptions.clear()

    for (const resolve of this.pendingSubscribeResolvers.splice(0)) {
      resolve({})
    }
    for (const resolve of this.pendingUnsubscribeResolvers.splice(0)) {
      resolve({})
    }

    for (const controller of Array.from(this.activeCommitControllers)) {
      controller.abort(CHANNEL_CLOSED_REASON)
    }

    this.emit(TypeFerryEvents.COMMIT_PENDING_SUBSCRIPTIONS, {})
    this.emit(TypeFerryEvents.COMMIT_PENDING_UNSUBSCRIPTIONS, {})
  }

  async resubscribe() {
    return this.subscribe(Array.from(this.events))
  }

  /**
   * Wait for an event to fire asynchronously.
   *
   * Returns true if no params are sent.
   */
  wait(event: string, callback?: (...data: any) => any): Promise<any | any[]> {
    return new Promise(resolve => {
      this.once(event, function (data = true) {
        if (callback) {
          resolve(callback(data))
        } else {
          resolve(data)
        }
      })
    })
  }

  /**
   * Returns true if the event was not fired within a given timeout.
   */
  timeout(event: string, timeoutMs = 1000) {
    return new Promise(resolve => {
      const timeout = setTimeout(() => resolve(true), timeoutMs)

      this.wait(event).then(res => {
        if (timeout) {
          clearTimeout(timeout)
        }
        resolve(false)
      })
    })
  }

  iterator(event: string) {
    return createIterator(this, event)
  }

  private requireClient(): Client {
    if (!this.client) throw new Error('the channel needs an attached client')

    return this.client
  }
}
