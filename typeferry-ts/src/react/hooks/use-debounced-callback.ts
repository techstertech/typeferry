import { useCallback, useEffect, useMemo, useRef } from 'react'

/**
 * Debounced callback handle with an explicit cancellation method.
 */
export type DebouncedCallback<TArgs extends unknown[]> = ((
  ...args: TArgs
) => void) & {
  cancel(): void
}

/**
 * Returns a trailing-edge debounced wrapper around `callback` that always
 * invokes the latest callback reference and cancels pending timers on unmount.
 */
export function useDebouncedCallback<TArgs extends unknown[]>(
  callback: (...args: TArgs) => void,
  delayMs: number,
): DebouncedCallback<TArgs> {
  const callbackRef = useRef(callback)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    callbackRef.current = callback
  }, [callback])

  const cancel = useCallback((): void => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [])

  useEffect(() => cancel, [cancel])

  return useMemo(() => {
    const debounced = (...args: TArgs): void => {
      cancel()
      timerRef.current = setTimeout(() => {
        timerRef.current = null
        callbackRef.current(...args)
      }, delayMs)
    }

    return Object.assign(debounced, { cancel })
  }, [cancel, delayMs])
}
