/**
 * Browser-safe event emitter used across TypeFerry runtime paths.
 *
 * This replaces `eventemitter2` in source-first builds so consumers do not
 * depend on CommonJS interop at runtime, while keeping the listener cleanup
 * semantics TypeFerry relies on to avoid subscription leaks.
 */
export type EventListener = (...args: any[]) => void

type AnyEventListener = (event: string, ...args: any[]) => void

type EventEntry = EventListener | EventListener[]

type EventEmitterOptions = {
  maxListeners?: number
}

type OnceListener = EventListener & {
  originalListener?: EventListener
}

function createEventRecord(): Record<string, EventEntry | undefined> {
  return Object.create(null) as Record<string, EventEntry | undefined>
}

export default class EventEmitter2 {
  // Null-prototype mirror kept for callers that inspect `_events` directly;
  // dispatch reads from `eventListeners` so prototype keys cannot be invoked.
  _events: Record<string, EventEntry | undefined> = createEventRecord()
  private eventListeners = new Map<string, EventListener[]>()
  private anyListeners = new Set<AnyEventListener>()
  private maxListeners = Number.POSITIVE_INFINITY

  constructor(options: EventEmitterOptions = {}) {
    this.maxListeners = options.maxListeners ?? Number.POSITIVE_INFINITY
  }

  on(event: string, listener: EventListener): this {
    this.setListeners(event, [...this.listeners(event), listener])
    this.warnMaxListeners(event)
    return this
  }

  off(event: string, listener: EventListener): this {
    const listeners = this.listeners(event).filter(
      current => !this.matchesListener(current, listener),
    )

    this.setListeners(event, listeners)
    return this
  }

  once(event: string, listener: EventListener): this {
    const wrapped: OnceListener = (...args: unknown[]) => {
      this.off(event, wrapped)
      listener(...args)
    }

    wrapped.originalListener = listener
    return this.on(event, wrapped)
  }

  emit(event: string, ...args: any[]): boolean {
    const rawListeners = this.eventListeners.get(event)
    const anySize = this.anyListeners.size

    if ((!rawListeners || rawListeners.length === 0) && anySize === 0) {
      return false
    }

    if (rawListeners && rawListeners.length > 0) {
      if (rawListeners.length === 1) {
        rawListeners[0]?.(...args)
      } else {
        const snapshot = [...rawListeners]
        for (let i = 0; i < snapshot.length; i++) {
          snapshot[i]?.(...args)
        }
      }
    }

    if (anySize > 0) {
      if (anySize === 1) {
        for (const listener of this.anyListeners) {
          listener(event, ...args)
          break
        }
      } else {
        const anySnapshot = [...this.anyListeners]
        for (let i = 0; i < anySnapshot.length; i++) {
          anySnapshot[i]?.(event, ...args)
        }
      }
    }

    return true
  }

  onAny(listener: AnyEventListener): this {
    this.anyListeners.add(listener)
    return this
  }

  offAny(listener: AnyEventListener): this {
    this.anyListeners.delete(listener)
    return this
  }

  removeAllListeners(event?: string): this {
    if (event !== undefined) {
      this.eventListeners.delete(event)
      delete this._events[event]
    } else {
      this.reset()
    }

    return this
  }

  listenerCount(event: string): number {
    return this.eventListeners.get(event)?.length ?? 0
  }

  /** Number of wildcard `onAny` listeners currently registered. */
  get anyListenerCount(): number {
    return this.anyListeners.size
  }

  protected hasAnyListener(listener: AnyEventListener): boolean {
    return this.anyListeners.has(listener)
  }

  setMaxListeners(maxListeners: number): this {
    this.maxListeners = maxListeners
    return this
  }

  waitFor(event: string, timeout?: number): Promise<any[]> {
    return new Promise((resolve, reject) => {
      const listener = (...args: any[]) => {
        this.clearTimer(timer)
        resolve(args)
      }
      const timer = this.createTimer(timeout, event, listener, reject)

      this.once(event, listener)
    })
  }

  private listeners(event: string): EventListener[] {
    const entry = this.eventListeners.get(event)

    if (!entry) return []
    return [...entry]
  }

  private setListeners(event: string, listeners: EventListener[]): void {
    if (listeners.length === 0) {
      this.eventListeners.delete(event)
      delete this._events[event]
      return
    }

    this.eventListeners.set(event, listeners)

    const mirroredEntry = listeners.length === 1 ? listeners[0] : listeners

    // Use defineProperty so keys such as "__proto__" stay ordinary own properties.
    Object.defineProperty(this._events, event, {
      value: mirroredEntry,
      writable: true,
      enumerable: true,
      configurable: true,
    })
  }

  private matchesListener(current: EventListener, target: EventListener): boolean {
    const onceListener = current as OnceListener

    return current === target || onceListener.originalListener === target
  }

  private warnMaxListeners(event: string): void {
    if (this.listenerCount(event) <= this.maxListeners) return
    console.warn(`[TypeFerry] Listener count exceeded for "${event}"`)
  }

  private createTimer(
    timeout: number | undefined,
    event: string,
    listener: EventListener,
    reject: (error: Error) => void,
  ): ReturnType<typeof setTimeout> | null {
    if (!timeout || timeout <= 0) return null
    return setTimeout(() => {
      this.off(event, listener)
      reject(new Error(`Timed out waiting for "${event}"`))
    }, timeout)
  }

  private clearTimer(timer: ReturnType<typeof setTimeout> | null): void {
    if (timer) clearTimeout(timer)
  }

  private reset(): void {
    this.eventListeners.clear()
    this._events = createEventRecord()
    this.anyListeners.clear()
  }
}
