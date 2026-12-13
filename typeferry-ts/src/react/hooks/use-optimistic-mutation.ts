import { useCallback, useEffect, useRef, useState } from 'react'

import type { MutationDefinition, MutationOutbox } from '../../sync'

/** Handle returned by `useOptimisticMutation`. */
export interface UseOptimisticMutationResult<TInput, TResult> {
  readonly mutate: (input: TInput) => Promise<TResult>
  readonly pending: boolean
  readonly error: unknown
  readonly reset: () => void
}

/**
 * Enqueue optimistic mutations against a `MutationOutbox` with scoped
 * `pending` and `error` state.
 */
export function useOptimisticMutation<TInput, TResult>(
  outbox: MutationOutbox,
  definition: MutationDefinition<TInput, TResult>,
): UseOptimisticMutationResult<TInput, TResult> {
  const [inFlightCount, setInFlightCount] = useState(0)
  const [error, setError] = useState<unknown>(null)
  const mountedRef = useRef(true)
  const outboxRef = useRef(outbox)
  const definitionRef = useRef(definition)

  useEffect(() => {
    outboxRef.current = outbox
    definitionRef.current = definition
    outbox.registerDefinition(definition)
  }, [definition, outbox])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const reset = useCallback(() => {
    setError(null)
  }, [])

  const mutate = useCallback(async (input: TInput): Promise<TResult> => {
    if (mountedRef.current) {
      setError(null)
      setInFlightCount(count => count + 1)
    }
    const handle = outboxRef.current.enqueue(definitionRef.current, input)
    try {
      return await handle.completion
    } catch (caught: unknown) {
      if (mountedRef.current) {
        setError(caught)
      }
      throw caught
    } finally {
      if (mountedRef.current) {
        setInFlightCount(count => Math.max(0, count - 1))
      }
    }
  }, [])

  return {
    mutate,
    pending: inFlightCount > 0,
    error,
    reset,
  }
}
