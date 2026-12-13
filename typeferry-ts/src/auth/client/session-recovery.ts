import type { Client } from '../../client'

/** Minimal transport contract needed by {@link reauthenticateSession}. */
export type ReauthenticateClient = Pick<
  Client,
  'authenticated' | 'context' | 'setContextAndReInit'
>

/** Single-flight executor that coalesces concurrent invocations and drains one trailing rerun. */
export interface CoalescingExecutor {
  readonly run: () => Promise<void>
}

/**
 * Builds an awaitable single-flight executor for bursty authentication events.
 * Every caller shares the active drain promise; if triggered again while
 * running, one trailing execution runs before any caller settles.
 */
export function createCoalescingExecutor(
  execute: () => Promise<void>,
): CoalescingExecutor {
  let active: Promise<void> | null = null
  let pending = false

  const drain = async (): Promise<void> => {
    let finalError: unknown

    do {
      pending = false
      try {
        await execute()
        finalError = undefined
      } catch (error) {
        finalError = error
      }
    } while (pending)

    if (finalError !== undefined) {
      throw finalError
    }
  }

  const run = (): Promise<void> => {
    if (active) {
      pending = true
      return active
    }

    const operation = drain()
    active = operation
    const clearActive = (): void => {
      if (active === operation) active = null
    }
    void operation.then(clearActive, clearActive)
    return operation
  }

  return { run }
}

const activeReauthentication = new WeakMap<
  ReauthenticateClient,
  Promise<void>
>()

/**
 * Reinitializes `client` single-flight with its current access-token generation
 * so stale unauthenticated sockets cannot persist across concurrent recovery events.
 */
export function reauthenticateSession(
  client: ReauthenticateClient,
): Promise<void> {
  const existing = activeReauthentication.get(client)
  if (existing) return existing

  const operation = (async (): Promise<void> => {
    await client.setContextAndReInit(client.context)

    if (!client.authenticated) {
      throw new Error('Socket reauthentication completed without a session')
    }
  })()

  activeReauthentication.set(client, operation)
  const clearActive = (): void => {
    if (activeReauthentication.get(client) === operation) {
      activeReauthentication.delete(client)
    }
  }
  void operation.then(clearActive, clearActive)
  return operation
}
