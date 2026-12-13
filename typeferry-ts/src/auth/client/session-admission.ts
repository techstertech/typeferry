import type { Client, DispatchAdmission, DispatchRequest } from '../../client'
import { ClientEvents, Methods } from '../../utils'

interface SessionAdmissionState {
  owner: string | null
  verified: boolean
  hadToken: boolean
  controller: AbortController
  readonly changed: Set<() => void>
}

/** Input deadline and cancellation signal evaluated before RPC dispatch. */
export interface ReadinessOptions {
  readonly deadline: number
  readonly signal?: AbortSignal | undefined
}

/** Admitted session lifetime handle returned to TypeFerry's client pipeline. */
export interface AdmittedSession {
  readonly signal: AbortSignal
}

/** Configuration options accepted by {@link createSessionDispatchGate}. */
export interface SessionDispatchOptions {
  /** Methods allowed to execute without waiting for verified session identity. */
  readonly controlMethods?: Iterable<string>
}

/** Baseline protocol methods needed to authenticate, refresh, or manage streams. */
export const DEFAULT_SESSION_CONTROL_METHODS: ReadonlySet<string> = new Set([
  Methods.RPC_LOGIN,
  Methods.RPC_LOGOUT,
  Methods.RPC_ON,
  Methods.RPC_OFF,
  Methods.LIST_METHODS,
  'auth.refresh',
  'auth.logout',
])

const sessions = new WeakMap<Client, SessionAdmissionState>()

function notify(session: SessionAdmissionState): void {
  for (const changed of session.changed) {
    changed()
  }
}

function retireSession(session: SessionAdmissionState): void {
  session.controller.abort(
    new DOMException('The session changed', 'AbortError'),
  )
  session.controller = new AbortController()
  session.owner = null
  session.verified = false
  session.hadToken = false
  notify(session)
}

function getSession(client: Client): SessionAdmissionState {
  const existing = sessions.get(client)
  if (existing) return existing

  const session: SessionAdmissionState = {
    owner: null,
    verified: false,
    hadToken: Boolean(client.context.token),
    controller: new AbortController(),
    changed: new Set(),
  }
  sessions.set(client, session)

  const onContextChanged = (): void => {
    const hasToken = Boolean(client.context.token)
    if (hasToken !== session.hadToken) {
      retireSession(session)
    }
    session.hadToken = hasToken
    session.verified = false
    notify(session)
  }

  const onLogout = (): void => {
    if (session.owner || session.hadToken) {
      retireSession(session)
    }
  }

  const onInitialized = (): void => {
    notify(session)
  }

  const onSocketClosed = (): void => {
    session.verified = false
    notify(session)
  }

  const onClose = (): void => {
    session.controller.abort(
      new DOMException('The client closed', 'AbortError'),
    )
    client.off(ClientEvents.CONTEXT_CHANGED, onContextChanged)
    client.off(ClientEvents.LOGOUT, onLogout)
    client.off(ClientEvents.INITIALIZED, onInitialized)
    client.off(ClientEvents.WEBSOCKET_CLOSED, onSocketClosed)
    client.off(ClientEvents.CLOSE, onClose)
    sessions.delete(client)
  }

  client.on(ClientEvents.CONTEXT_CHANGED, onContextChanged)
  client.on(ClientEvents.LOGOUT, onLogout)
  client.on(ClientEvents.INITIALIZED, onInitialized)
  client.on(ClientEvents.WEBSOCKET_CLOSED, onSocketClosed)
  client.on(ClientEvents.CLOSE, onClose)

  return session
}

function isSessionReady(client: Client, session: SessionAdmissionState): boolean {
  if (!client.context.token && !session.owner) return true
  return session.verified && client.initialized && client.authenticated
}

function assertSignalsActive(signals: readonly AbortSignal[]): void {
  for (const signal of signals) {
    if (signal.aborted) {
      throw signal.reason ?? new DOMException('Request canceled', 'AbortError')
    }
  }
}

/**
 * Publishes verified account ownership for `client`, unlocking pending non-control
 * requests and retiring obsolete requests if the account changed.
 */
export function publishVerifiedSession(
  client: Client,
  owner: string | null,
): void {
  const session = getSession(client)
  const sessionChanged =
    session.owner !== null
      ? owner !== session.owner
      : Boolean(owner) !== session.hadToken

  if (sessionChanged) {
    retireSession(session)
  }

  session.owner = owner
  session.verified = owner !== null
  session.hadToken = Boolean(client.context.token)
  notify(session)
}

/**
 * Waits before RPC dispatch until the active session identity is verified (or
 * anonymous without a bearer token), respecting caller deadlines and signals.
 */
export async function awaitSessionReadiness(
  client: Client,
  { deadline, signal }: ReadinessOptions,
): Promise<AdmittedSession> {
  const session = getSession(client)
  const sessionSignal = session.controller.signal
  const cancellationSignals = signal ? [signal, sessionSignal] : [sessionSignal]

  assertSignalsActive(cancellationSignals)
  if (deadline <= Date.now()) {
    throw new DOMException('Request timed out', 'TimeoutError')
  }
  if (isSessionReady(client, session)) {
    return { signal: sessionSignal }
  }

  await new Promise<void>((resolve, reject) => {
    const cleanup = (): void => {
      clearTimeout(timeout)
      session.changed.delete(check)
      for (const cancellation of cancellationSignals) {
        cancellation.removeEventListener('abort', onAbort)
      }
    }

    const check = (): void => {
      if (!isSessionReady(client, session)) return
      cleanup()
      resolve()
    }

    const onAbort = (): void => {
      cleanup()
      const cancellation = cancellationSignals.find(
        (candidate) => candidate.aborted,
      )
      reject(
        cancellation?.reason ??
          new DOMException('Request canceled', 'AbortError'),
      )
    }

    const timeout = setTimeout(() => {
      cleanup()
      reject(new DOMException('Request timed out', 'TimeoutError'))
    }, deadline - Date.now())

    session.changed.add(check)
    for (const cancellation of cancellationSignals) {
      cancellation.addEventListener('abort', onAbort, { once: true })
    }
    check()
  })

  assertSignalsActive(cancellationSignals)
  return { signal: sessionSignal }
}

/**
 * Builds a `ClientOptions.beforeDispatch` policy that admits configured
 * authentication/control RPCs immediately while gating ordinary calls until
 * {@link publishVerifiedSession} confirms the session owner.
 */
export function createSessionDispatchGate(
  options: SessionDispatchOptions = {},
): (request: DispatchRequest) => Promise<DispatchAdmission> {
  const controlMethods = new Set(
    options.controlMethods ?? DEFAULT_SESSION_CONTROL_METHODS,
  )

  return async function beforeSessionDispatch({
    client,
    method,
    deadline,
    signal,
  }: DispatchRequest): Promise<DispatchAdmission> {
    if (controlMethods.has(method)) {
      return { signal: getSession(client).controller.signal }
    }
    return awaitSessionReadiness(client, { deadline, signal })
  }
}
