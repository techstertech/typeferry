import { describe, expect, it, vi } from 'vitest'

import {
  attemptSessionRestore,
  createSessionRestoreHint,
  isTerminalSessionRestoreError,
  shouldAttemptSessionRestore,
  type SessionRestoreStorage,
} from './session-restore-hint'

function createMemoryStorage(): SessionRestoreStorage {
  const map = new Map<string, string>()
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value)
    },
    removeItem: (key) => {
      map.delete(key)
    },
  }
}

describe('SessionRestoreHint', () => {
  it('stores and clears only boolean eligibility under custom keys', () => {
    const storage = createMemoryStorage()
    const hint = createSessionRestoreHint('app:has-refresh')

    expect(hint.has(storage)).toBe(false)
    hint.mark(storage)
    expect(hint.has(storage)).toBe(true)
    hint.clear(storage)
    expect(hint.has(storage)).toBe(false)
    hint.persist(true, storage)
    expect(hint.has(storage)).toBe(true)
  })

  it('classifies terminal HTTP 401/403 and invalid-refresh errors separately from transient failures', () => {
    expect(isTerminalSessionRestoreError({ status: 401 })).toBe(true)
    expect(isTerminalSessionRestoreError({ message: '403 Forbidden' })).toBe(true)
    expect(
      isTerminalSessionRestoreError({ message: 'invalidOrExpiredRefreshToken' }),
    ).toBe(true)
    expect(isTerminalSessionRestoreError(new TypeError('Failed to fetch'))).toBe(
      false,
    )
  })

  it('evaluates restore eligibility from token expiry, restore hint, or fallback indicator', () => {
    expect(shouldAttemptSessionRestore({}, false, false)).toBe(false)
    expect(shouldAttemptSessionRestore({}, true, false)).toBe(true)
    expect(shouldAttemptSessionRestore({}, false, true)).toBe(true)
    expect(
      shouldAttemptSessionRestore(
        { token: 't', exp: Math.floor(Date.now() / 1_000) - 10 },
        false,
        false,
      ),
    ).toBe(true)
  })
})

describe('attemptSessionRestore', () => {
  it('returns skipped or offline without issuing restore RPCs', async () => {
    const storage = createMemoryStorage()
    const restore = vi.fn(async () => {})
    const reauthenticate = vi.fn(async () => {})
    const onTerminalFailure = vi.fn()

    await expect(
      attemptSessionRestore({
        context: {},
        storage,
        onTerminalFailure,
        reauthenticate,
        restore,
      }),
    ).resolves.toEqual({ status: 'skipped' })

    await expect(
      attemptSessionRestore({
        context: {},
        hasFallbackIndicator: true,
        storage,
        isOnline: () => false,
        onTerminalFailure,
        reauthenticate,
        restore,
      }),
    ).resolves.toEqual({ status: 'offline' })

    expect(restore).not.toHaveBeenCalled()
  })

  it('retries transient failures up to the schedule and marks hint on restore', async () => {
    const storage = createMemoryStorage()
    const wait = vi.fn(async () => {})
    const onTerminalFailure = vi.fn()
    const restore = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new TypeError('network down'))
      .mockResolvedValueOnce()
    const reauthenticate = vi.fn(async () => {})

    const result = await attemptSessionRestore({
      context: {},
      hasFallbackIndicator: true,
      storage,
      storageKey: 'app:hint',
      onTerminalFailure,
      reauthenticate,
      restore,
      retryDelaysMs: [10, 20],
      wait,
    })

    expect(result).toEqual({ status: 'restored' })
    expect(wait).toHaveBeenCalledExactlyOnceWith(10)
    expect(storage.getItem('app:hint')).toBe('true')
    expect(onTerminalFailure).not.toHaveBeenCalled()
  })

  it('calls onTerminalFailure immediately for terminal cookie rejection without retrying', async () => {
    const storage = createMemoryStorage()
    const wait = vi.fn(async () => {})
    const onTerminalFailure = vi.fn()
    const restore = vi.fn(async () => {
      throw Object.assign(new Error('401 Unauthorized'), { status: 401 })
    })

    const result = await attemptSessionRestore({
      context: {},
      hasFallbackIndicator: true,
      storage,
      onTerminalFailure,
      reauthenticate: vi.fn(async () => {}),
      restore,
      retryDelaysMs: [10, 20],
      wait,
    })

    expect(result).toEqual({ status: 'terminal-failure' })
    expect(onTerminalFailure).toHaveBeenCalledTimes(1)
    expect(wait).not.toHaveBeenCalled()
  })
})
