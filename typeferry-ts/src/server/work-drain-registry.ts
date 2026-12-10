import { Presentation } from '../utils'

/** Active unit of work registered with {@link WorkDrainRegistry}. */
export interface TrackedWork {
  readonly id: string
  readonly label?: string
  readonly startedAt: number
  readonly abortController?: AbortController
  readonly meta?: Readonly<Record<string, unknown>>
}

/** Configuration accepted when registering a tracked operation. */
export interface RegisterWorkOptions {
  readonly id?: string
  readonly label?: string
  readonly startedAt?: number
  readonly abortController?: AbortController
  readonly meta?: Readonly<Record<string, unknown>>
}

/**
 * Coordinates in-flight asynchronous work so graceful server shutdown can wait
 * up to a deadline before aborting remaining tasks cleanly.
 */
export class WorkDrainRegistry {
  private readonly active = new Map<string, TrackedWork>()
  private completionWaiters = new Set<() => void>()

  /**
   * Registers an in-flight operation and returns an idempotent disposer that
   * unregisters it upon completion.
   */
  register(work: RegisterWorkOptions = {}): () => void {
    const id = work.id ?? Presentation.uuid()
    const entry: TrackedWork = {
      id,
      startedAt: work.startedAt ?? Date.now(),
      ...(work.label !== undefined ? { label: work.label } : {}),
      ...(work.abortController !== undefined
        ? { abortController: work.abortController }
        : {}),
      ...(work.meta !== undefined ? { meta: work.meta } : {}),
    }

    this.active.set(id, entry)

    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      this.unregister(id)
    }
  }

  /**
   * Unregisters a tracked operation by ID and resolves waiting drain calls
   * once no active operations remain.
   */
  unregister(id: string): boolean {
    const removed = this.active.delete(id)
    if (removed && this.active.size === 0) {
      this.notifyDrainWaiters()
    }
    return removed
  }

  /**
   * Tracks a promise for its lifetime and unregisters it whether it fulfills or
   * rejects.
   */
  track<T>(
    promise: Promise<T>,
    options?: RegisterWorkOptions | string,
  ): Promise<T> {
    const normalized: RegisterWorkOptions =
      typeof options === 'string' ? { label: options } : (options ?? {})
    const finish = this.register(normalized)

    return promise.finally(() => {
      finish()
    })
  }

  /** Returns the count of currently active operations. */
  getActiveCount(): number {
    return this.active.size
  }

  /** Alias matching standard collection sizing. */
  get size(): number {
    return this.active.size
  }

  /** Returns a snapshot of currently active operations. */
  listActive(): readonly TrackedWork[] {
    return Array.from(this.active.values())
  }

  /** Looks up an active operation by ID. */
  findById(id: string): TrackedWork | undefined {
    return this.active.get(id)
  }

  /**
   * Waits until all registered work finishes or `timeoutMs` elapses.
   *
   * @returns `true` if all work drained before the deadline, otherwise `false`.
   */
  waitForCompletion(timeoutMs: number): Promise<boolean> {
    if (this.active.size === 0) {
      return Promise.resolve(true)
    }

    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      return Promise.resolve(false)
    }

    return new Promise((resolve) => {
      let settled = false

      const finish = (completed: boolean) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.completionWaiters.delete(onEmpty)
        resolve(completed)
      }

      const onEmpty = () => finish(true)
      const timer = setTimeout(() => finish(false), timeoutMs)
      if (typeof timer.unref === 'function') timer.unref()

      this.completionWaiters.add(onEmpty)
    })
  }

  /** Signals abort on every active operation with an attached controller. */
  abortAll(): void {
    for (const work of this.active.values()) {
      work.abortController?.abort()
    }
  }

  /** Clears all tracked entries and releases waiting drain listeners. */
  clear(): void {
    this.active.clear()
    this.notifyDrainWaiters()
  }

  private notifyDrainWaiters(): void {
    if (this.completionWaiters.size === 0) return
    const waiters = Array.from(this.completionWaiters)
    this.completionWaiters.clear()
    for (const waiter of waiters) {
      waiter()
    }
  }
}
