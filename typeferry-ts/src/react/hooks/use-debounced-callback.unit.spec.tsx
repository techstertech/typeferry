// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { useDebouncedCallback } from './use-debounced-callback'

afterEach(() => {
  vi.useRealTimers()
})

describe('useDebouncedCallback', () => {
  it('delays invocation until delayMs elapses and forwards latest args', () => {
    vi.useFakeTimers()
    const spy = vi.fn()

    const { result } = renderHook(() => useDebouncedCallback(spy, 150))

    act(() => {
      result.current('first')
      vi.advanceTimersByTime(100)
      result.current('second')
      vi.advanceTimersByTime(149)
    })

    expect(spy).not.toHaveBeenCalled()

    act(() => {
      vi.advanceTimersByTime(1)
    })

    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy).toHaveBeenCalledWith('second')
  })

  it('invokes the latest callback closure without resetting a pending timer', () => {
    vi.useFakeTimers()
    const calls: string[] = []

    const { result, rerender } = renderHook(
      ({ label }) =>
        useDebouncedCallback((arg: string) => {
          calls.push(`${label}:${arg}`)
        }, 200),
      { initialProps: { label: 'v1' } },
    )

    act(() => {
      result.current('x')
      vi.advanceTimersByTime(100)
    })

    rerender({ label: 'v2' })

    act(() => {
      vi.advanceTimersByTime(100)
    })

    expect(calls).toEqual(['v2:x'])
  })

  it('cancels a scheduled invocation via cancel()', () => {
    vi.useFakeTimers()
    const spy = vi.fn()

    const { result } = renderHook(() => useDebouncedCallback(spy, 100))

    act(() => {
      result.current('pending')
      result.current.cancel()
      vi.advanceTimersByTime(200)
    })

    expect(spy).not.toHaveBeenCalled()
  })

  it('cancels pending timers automatically on unmount', () => {
    vi.useFakeTimers()
    const spy = vi.fn()

    const { result, unmount } = renderHook(() => useDebouncedCallback(spy, 100))

    act(() => {
      result.current('unmount-call')
    })

    unmount()

    act(() => {
      vi.advanceTimersByTime(200)
    })

    expect(spy).not.toHaveBeenCalled()
  })
})
