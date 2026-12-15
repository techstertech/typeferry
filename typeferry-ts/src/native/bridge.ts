import type {
  WebAuthnAuthenticationCredentialJSON,
  WebAuthnRegistrationCredentialJSON,
  WebAuthnUserVerificationRequirement,
} from '../auth/webauthn-types'

export interface NativeHTTPRequest {
  url: string
  method: string
  headers: Record<string, string>
  body?: string
}

export interface NativeHTTPResponse {
  status: number
  statusText: string
  headers: Record<string, string>
  body: string
}

export interface NativeAppState {
  isActive: boolean
}

export interface NativePluginListenerHandle {
  remove(): Promise<void>
}

/**
 * Optional iOS bridge. Origins and callback schemes are pinned by generated native
 * configuration; JavaScript cannot expand the native trust boundary.
 */
export interface TypeFerryNativePlugin {
  request(options: NativeHTTPRequest): Promise<NativeHTTPResponse>
  getSession(): Promise<{ value: string | null }>
  setSession(options: { value: string }): Promise<void>
  clearSession(): Promise<void>
  authenticate(options: { url: string; callbackScheme: string }): Promise<{ url: string }>
  acquireWakeLock(): Promise<{ id: string }>
  releaseWakeLock(options: { id: string }): Promise<void>
  getState(): Promise<NativeAppState>
  addListener(eventName: 'appStateChange', listener: (state: NativeAppState) => void): Promise<NativePluginListenerHandle>
  beginFile(options: { fileName: string; size: number }): Promise<{ id: string }>
  appendFile(options: { id: string; offset: number; base64: string }): Promise<void>
  finishFile(options: { id: string }): Promise<{ completed: boolean }>
  cancelFile(options: { id: string }): Promise<void>
  shareFile(options: { url: string; fileName: string; headers?: Record<string, string> }): Promise<{ completed: boolean }>
}

export type NativePasskeyUserVerification = WebAuthnUserVerificationRequirement

export interface NativePasskeyAvailabilityResult {
  readonly available: boolean
}

export interface NativePasskeyAuthenticateOptions {
  readonly challenge: string
  readonly rpId: string
  readonly allowCredentials?: readonly string[]
  readonly userVerification?: NativePasskeyUserVerification
}

export type NativePasskeyAuthenticateResult =
  | {
      readonly status: 'authenticated'
      readonly credential: WebAuthnAuthenticationCredentialJSON
    }
  | { readonly status: 'cancelled' }

export interface NativePasskeyRegisterOptions {
  readonly challenge: string
  readonly rpId: string
  readonly userId: string
  readonly userName: string
  readonly excludeCredentials?: readonly string[]
  readonly userVerification?: NativePasskeyUserVerification
}

export type NativePasskeyRegisterResult =
  | {
      readonly status: 'registered'
      readonly credential: WebAuthnRegistrationCredentialJSON
    }
  | { readonly status: 'cancelled' }

export interface TypeFerryPasskeyPlugin {
  isAvailable(): Promise<NativePasskeyAvailabilityResult>
  authenticate(options: NativePasskeyAuthenticateOptions): Promise<NativePasskeyAuthenticateResult>
  register(options: NativePasskeyRegisterOptions): Promise<NativePasskeyRegisterResult>
}

export const TYPEFERRY_NATIVE_PLUGIN_NAME = 'TypeFerryNative'
export const TYPEFERRY_PASSKEY_PLUGIN_NAME = 'TypeFerryPasskey'

const cachedPlugins = new Map<string, unknown>()

/**
 * Capacitor's `registerPlugin` returns a Proxy whose `get` trap has no `.then`
 * guard, so Promise resolution would invoke `.then()` as a native plugin method.
 * Wrapping the handle in `{ plugin }` keeps `@capacitor/core` lazy and safe.
 */
async function loadCapacitorPlugin<T>(name: string): Promise<{ readonly plugin: T }> {
  let existing = cachedPlugins.get(name) as T | undefined

  if (!existing) {
    const { registerPlugin } = await import('@capacitor/core')
    existing = registerPlugin<T>(name)
    cachedPlugins.set(name, existing)
  }

  return { plugin: existing }
}

/**
 * Clears cached lazy plugin handles. Intended for deterministic unit testing.
 */
export function resetLazyNativePluginsForTesting(): void {
  cachedPlugins.clear()
}

/**
 * Creates a lazy Capacitor plugin proxy whose methods return Promises and load
 * `@capacitor/core` only when a plugin method is first invoked.
 *
 * Traps `then`, `catch`, `finally`, and symbol reads so returning or awaiting
 * the proxy never triggers native registration.
 */
export function createLazyNativePlugin<T extends object>(name: string): T {
  return new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === 'then' || prop === 'catch' || prop === 'finally') {
          return undefined
        }
        if (prop === Symbol.toStringTag) {
          return 'LazyNativePlugin'
        }
        if (typeof prop === 'symbol') {
          return undefined
        }

        return async (...args: unknown[]) => {
          const { plugin } = await loadCapacitorPlugin<T>(name)
          const member = Reflect.get(plugin, prop, plugin)

          if (typeof member !== 'function') {
            throw new TypeError(
              `Native plugin "${name}" does not expose method "${prop}".`,
            )
          }

          return Reflect.apply(member, plugin, args)
        }
      },
    },
  ) as T
}

export const TypeFerryNative: TypeFerryNativePlugin = {
  async request(options) {
    const { plugin } = await loadCapacitorPlugin<TypeFerryNativePlugin>(TYPEFERRY_NATIVE_PLUGIN_NAME)
    return plugin.request(options)
  },
  async getSession() {
    const { plugin } = await loadCapacitorPlugin<TypeFerryNativePlugin>(TYPEFERRY_NATIVE_PLUGIN_NAME)
    return plugin.getSession()
  },
  async setSession(options) {
    const { plugin } = await loadCapacitorPlugin<TypeFerryNativePlugin>(TYPEFERRY_NATIVE_PLUGIN_NAME)
    return plugin.setSession(options)
  },
  async clearSession() {
    const { plugin } = await loadCapacitorPlugin<TypeFerryNativePlugin>(TYPEFERRY_NATIVE_PLUGIN_NAME)
    return plugin.clearSession()
  },
  async authenticate(options) {
    const { plugin } = await loadCapacitorPlugin<TypeFerryNativePlugin>(TYPEFERRY_NATIVE_PLUGIN_NAME)
    return plugin.authenticate(options)
  },
  async acquireWakeLock() {
    const { plugin } = await loadCapacitorPlugin<TypeFerryNativePlugin>(TYPEFERRY_NATIVE_PLUGIN_NAME)
    return plugin.acquireWakeLock()
  },
  async releaseWakeLock(options) {
    const { plugin } = await loadCapacitorPlugin<TypeFerryNativePlugin>(TYPEFERRY_NATIVE_PLUGIN_NAME)
    return plugin.releaseWakeLock(options)
  },
  async getState() {
    const { plugin } = await loadCapacitorPlugin<TypeFerryNativePlugin>(TYPEFERRY_NATIVE_PLUGIN_NAME)
    return plugin.getState()
  },
  async addListener(eventName, listener) {
    const { plugin } = await loadCapacitorPlugin<TypeFerryNativePlugin>(TYPEFERRY_NATIVE_PLUGIN_NAME)
    return plugin.addListener(eventName, listener)
  },
  async beginFile(options) {
    const { plugin } = await loadCapacitorPlugin<TypeFerryNativePlugin>(TYPEFERRY_NATIVE_PLUGIN_NAME)
    return plugin.beginFile(options)
  },
  async appendFile(options) {
    const { plugin } = await loadCapacitorPlugin<TypeFerryNativePlugin>(TYPEFERRY_NATIVE_PLUGIN_NAME)
    return plugin.appendFile(options)
  },
  async finishFile(options) {
    const { plugin } = await loadCapacitorPlugin<TypeFerryNativePlugin>(TYPEFERRY_NATIVE_PLUGIN_NAME)
    return plugin.finishFile(options)
  },
  async cancelFile(options) {
    const { plugin } = await loadCapacitorPlugin<TypeFerryNativePlugin>(TYPEFERRY_NATIVE_PLUGIN_NAME)
    return plugin.cancelFile(options)
  },
  async shareFile(options) {
    const { plugin } = await loadCapacitorPlugin<TypeFerryNativePlugin>(TYPEFERRY_NATIVE_PLUGIN_NAME)
    return plugin.shareFile(options)
  },
}

export const TypeFerryPasskey: TypeFerryPasskeyPlugin = {
  async isAvailable() {
    const { plugin } = await loadCapacitorPlugin<TypeFerryPasskeyPlugin>(TYPEFERRY_PASSKEY_PLUGIN_NAME)
    return plugin.isAvailable()
  },
  async authenticate(options) {
    const { plugin } = await loadCapacitorPlugin<TypeFerryPasskeyPlugin>(TYPEFERRY_PASSKEY_PLUGIN_NAME)
    return plugin.authenticate(options)
  },
  async register(options) {
    const { plugin } = await loadCapacitorPlugin<TypeFerryPasskeyPlugin>(TYPEFERRY_PASSKEY_PLUGIN_NAME)
    return plugin.register(options)
  },
}
