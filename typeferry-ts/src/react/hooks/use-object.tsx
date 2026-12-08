import { useEffect, useRef, useState } from 'react'

import { deepEqual } from '../../utils/deep-equal'
import { useCreation } from './use-creation'

export function useLastChangedTimestamp(obj: unknown): number {
  const [timestamp, setTimestamp] = useState(() => Date.now())

  const previousObj = useRef(obj)
  const lastTimestamp = useRef(timestamp)

  useEffect(() => {
    if (!deepEqual(previousObj.current, obj)) {
      previousObj.current = obj
      const nextTimestamp = Math.max(Date.now(), lastTimestamp.current + 1)
      lastTimestamp.current = nextTimestamp
      setTimestamp(nextTimestamp)
    }
  }, [obj])

  return timestamp
}

export function useObject<T extends object>(currentObject: T): T {
  const timestamp = useLastChangedTimestamp(currentObject)

  return useCreation(() => currentObject, [timestamp])
}
