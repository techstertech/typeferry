import EventEmitter2 from '../../utils/event-emitter'
import { describe, expect, it } from 'vitest'

import type { Client, DispatchRequest } from '../../client'
import { ClientEvents, Methods } from '../../utils'
import {
  awaitSessionReadiness,
  createSessionDispatchGate,
  publishVerifiedSession,
} from './session-admission'

function createFakeClient(initialToken?: string): Client & {
  initialized: boolean
  authenticated: boolean
  context: { token?: string }
  emitEvent: (event: string) => void
} {
  const emitter = new EventEmitter2()
  const fake = {
    initialized: false,
    authenticated: false,
    context: initialToken ? { token: initialToken } : {},
    on: emitter.on.bind(emitter),
    off: emitter.off.bind(emitter),
    emit: emitter.emit.bind(emitter),
    emitEvent: (event: string) => {
      emitter.emit(event)
    },
  }
  return fake as unknown as Client & {
    initialized: boolean
    authenticated: boolean
    context: { token?: string }
    emitEvent: (event: string) => void
  }
}

describe('SessionAdmission', () => {
  it('admits anonymous requests without waiting when no token or owner exists', async () => {
    const client = createFakeClient()
    const controller = new AbortController()

    const admission = await awaitSessionReadiness(client, {
      deadline: Date.now() + 1_000,
      signal: controller.signal,
    })

    expect(admission.signal.aborted).toBe(false)
  })

  it('buffers non-control calls behind publishVerifiedSession and admits control methods immediately', async () => {
    const client = createFakeClient('access-token')
    client.initialized = true
    client.authenticated = true

    const gate = createSessionDispatchGate({
      controlMethods: ['custom.bootstrap', Methods.RPC_LOGIN],
    })
    const controller = new AbortController()

    const controlAdmission = await gate({
      client,
      method: 'custom.bootstrap',
      kind: 'call',
      deadline: Date.now() + 1_000,
      signal: controller.signal,
    } as DispatchRequest)
    expect(controlAdmission.signal?.aborted).toBe(false)

    let resolved = false
    const businessPromise = gate({
      client,
      method: 'workspace.list',
      kind: 'call',
      deadline: Date.now() + 1_000,
      signal: controller.signal,
    } as DispatchRequest).then((result) => {
      resolved = true
      return result
    })

    await Promise.resolve()
    expect(resolved).toBe(false)

    publishVerifiedSession(client, 'user-1')
    const admitted = await businessPromise
    expect(resolved).toBe(true)
    expect(admitted.signal?.aborted).toBe(false)
  })

  it('aborts prior admitted signals when owner changes or client logs out', async () => {
    const client = createFakeClient('token-a')
    client.initialized = true
    client.authenticated = true

    publishVerifiedSession(client, 'user-a')
    const first = await awaitSessionReadiness(client, {
      deadline: Date.now() + 1_000,
    })
    expect(first.signal.aborted).toBe(false)

    publishVerifiedSession(client, 'user-b')
    expect(first.signal.aborted).toBe(true)

    const second = await awaitSessionReadiness(client, {
      deadline: Date.now() + 1_000,
    })
    expect(second.signal.aborted).toBe(false)

    client.emitEvent(ClientEvents.LOGOUT)
    expect(second.signal.aborted).toBe(true)
  })

  it('honors expired deadlines and pre-aborted caller signals', async () => {
    const client = createFakeClient('token-a')
    const aborted = new AbortController()
    aborted.abort(new Error('caller cancelled'))

    await expect(
      awaitSessionReadiness(client, {
        deadline: Date.now() + 1_000,
        signal: aborted.signal,
      }),
    ).rejects.toThrow('caller cancelled')

    await expect(
      awaitSessionReadiness(client, {
        deadline: Date.now() - 1,
      }),
    ).rejects.toMatchObject({ name: 'TimeoutError' })
  })
})
