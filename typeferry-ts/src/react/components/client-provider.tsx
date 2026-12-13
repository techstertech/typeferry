import type { PropsWithChildren } from 'react'
import React, { useEffect, useRef } from 'react'

import type { ClientOptions } from '../../client'
import { Client } from '../../client'
import { useCreation } from '../hooks/use-creation'

export const ClientContext = React.createContext<Client | undefined>(undefined)

ClientContext.displayName = 'TypeFerryClientContext'

interface PendingClientClose {
  cancel: () => void
}

export const ClientProvider = ({
  clientInstance,
  clientOptions,
  children,
}: PropsWithChildren<{
  clientOptions?: ClientOptions
  clientInstance?: Client
}>) => {
  const client = useCreation(() => {
    return clientInstance ?? new Client(clientOptions)
  }, [])

  const pendingCloseRef = useRef<PendingClientClose | null>(null)

  /**
   * Defer client shutdown across synchronous React StrictMode unmount/remount
   * replays while still closing orphaned sockets on real unmounts and HMR.
   */
  useEffect(() => {
    pendingCloseRef.current?.cancel()
    pendingCloseRef.current = null

    return () => {
      if (!client) return

      let cancelled = false
      const pending: PendingClientClose = {
        cancel: () => {
          cancelled = true
        },
      }
      pendingCloseRef.current = pending

      queueMicrotask(() => {
        if (pendingCloseRef.current === pending) {
          pendingCloseRef.current = null
        }
        if (!cancelled) {
          void client.close()
        }
      })
    }
  }, [client])

  return (
    <ClientContext.Provider value={client}>
      {client ? children : null}
    </ClientContext.Provider>
  )
}
