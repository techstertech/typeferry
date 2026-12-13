import { describe, expect, it, vi } from 'vitest'

import {
  createCoalescingExecutor,
  reauthenticateSession,
  type ReauthenticateClient,
} from './session-recovery'

describe('createCoalescingExecutor', () => {
  it('shares active promise across concurrent callers and drains exactly one trailing rerun', async () => {
    let calls = 0
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })

    const executor = createCoalescingExecutor(async () => {
      calls += 1
      if (calls === 1) {
        await firstGate
      }
    })

    const p1 = executor.run()
    const p2 = executor.run()
    const p3 = executor.run()

    expect(calls).toBe(1)
    releaseFirst()
    await Promise.all([p1, p2, p3])
    expect(calls).toBe(2)
  })

  it('propagates failure when final drain throws', async () => {
    const executor = createCoalescingExecutor(async () => {
      throw new Error('refresh failed')
    })

    await expect(executor.run()).rejects.toThrow('refresh failed')
  })
})

describe('reauthenticateSession', () => {
  it('deduplicates concurrent reauthentication per client instance', async () => {
    let resolveInit!: () => void
    const client: ReauthenticateClient = {
      authenticated: false,
      context: { token: 't1' },
      setContextAndReInit: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveInit = () => {
              client.authenticated = true
              resolve()
            }
          }),
      ),
    }

    const first = reauthenticateSession(client)
    const second = reauthenticateSession(client)
    expect(first).toBe(second)

    resolveInit()
    await Promise.all([first, second])
    expect(client.setContextAndReInit).toHaveBeenCalledTimes(1)
  })

  it('throws when reauthentication finishes unauthenticated', async () => {
    const client: ReauthenticateClient = {
      authenticated: false,
      context: { token: 'expired' },
      setContextAndReInit: vi.fn(async () => {}),
    }

    await expect(reauthenticateSession(client)).rejects.toThrow(
      'Socket reauthentication completed without a session',
    )
  })
})
