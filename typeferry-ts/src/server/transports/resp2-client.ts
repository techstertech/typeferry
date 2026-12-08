import net from 'node:net'
import tls from 'node:tls'

const DEFAULT_REDIS_URL = 'redis://localhost:6379'
const DEFAULT_PORT = 6379
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000
const QUIT_TIMEOUT_MS = 1_000

const REDIS_SCHEME_PREFIX = 'redis://'
const REDISS_SCHEME_PREFIX = 'rediss://'
const VALKEY_SCHEME_LENGTH = 'valkey://'.length
const VALKEYS_SCHEME_LENGTH = 'valkeys://'.length

// Non-Unicode `/i` in ECMAScript folds only ASCII `A-Z` <-> `a-z`, preventing
// non-ASCII characters such as Unicode Kelvin sign (`U+212A`) from matching.
const VALKEY_SCHEME_PATTERN = /^valkey:\/\//i
const VALKEYS_SCHEME_PATTERN = /^valkeys:\/\//i
const INTEGER_PATTERN = /^-?\d+$/
const DB_PATH_PATTERN = /^\/\d+$/

const MAX_BUFFER_BYTES = 16 * 1024 * 1024
const MAX_ARRAY_ELEMENTS = 1_000_000
const MAX_NESTING_DEPTH = 16

const CRLF_BUFFER = Buffer.from('\r\n', 'ascii')

/**
 * Normalizes Valkey connection URL schemes (`valkey://` and `valkeys://`) to
 * the `redis://` and `rediss://` schemes expected by Redis URL parsers
 * (`PROTOCOL.md` section 2.3).
 *
 * Matches only an ASCII case-insensitive prefix at index `0` and preserves
 * credentials, IPv6 host literals, ports, database paths, query parameters,
 * and fragments byte-for-byte. Leaves unrecognized or malformed inputs
 * unmodified so connection setup still fails closed.
 */
export function normalizeRedisUrl(url: string): string {
  if (VALKEYS_SCHEME_PATTERN.test(url)) {
    return `${REDISS_SCHEME_PREFIX}${url.slice(VALKEYS_SCHEME_LENGTH)}`
  }

  if (VALKEY_SCHEME_PATTERN.test(url)) {
    return `${REDIS_SCHEME_PREFIX}${url.slice(VALKEY_SCHEME_LENGTH)}`
  }

  return url
}

/**
 * Socket-level options for {@link Resp2ClientOptions}.
 */
export interface Resp2SocketOptions {
  readonly host?: string
  readonly port?: number
  readonly tls?: boolean
  readonly connectTimeout?: number
  readonly rejectUnauthorized?: boolean
}

/**
 * Connection configuration accepted by {@link createResp2RedisClient}.
 */
export interface Resp2ClientOptions {
  readonly url?: string
  readonly username?: string
  readonly password?: string
  readonly database?: number
  readonly socket?: Resp2SocketOptions
}

/**
 * Callback invoked for each inbound pub/sub message.
 */
export type Resp2PubSubListener = (message: string, channel: string) => void

/**
 * Error returned by the Redis/Valkey server in a `-ERR` RESP2 reply.
 */
export class Resp2ServerError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'Resp2ServerError'
  }
}

/**
 * Internal RESP2 client surface consumed by TypeFerry transports, tests, and
 * WorkOS Redis helpers.
 */
export interface Resp2RedisClient {
  readonly isOpen: boolean
  connect(): Promise<void>
  duplicate(): Resp2RedisClient
  publish(channel: string, message: string): Promise<number>
  del(key: string | string[]): Promise<number>
  sRem(key: string, member: string): Promise<number>
  sMembers(key: string): Promise<string[]>
  sCard(key: string): Promise<number>
  keys(pattern: string): Promise<string[]>
  get(key: string): Promise<string | null>
  set(
    key: string,
    value: string,
    options?: { readonly PX?: number },
  ): Promise<string | null>
  getDel(key: string): Promise<string | null>
  eval(
    script: string,
    options: { readonly keys: string[]; readonly arguments: string[] },
  ): Promise<unknown>
  pSubscribe(pattern: string, listener: Resp2PubSubListener): Promise<void>
  pUnsubscribe(pattern?: string): Promise<void>
  subscribe(channel: string, listener: Resp2PubSubListener): Promise<void>
  unsubscribe(channel?: string): Promise<void>
  quit(): Promise<void>
}

export type Resp2Value =
  | string
  | number
  | null
  | Resp2ServerError
  | Resp2Value[]

/**
 * Encodes a Redis command array into a RESP2 multibulk payload using exact
 * UTF-8 byte lengths.
 */
export function encodeResp2Command(args: readonly string[]): Buffer {
  const parts: Buffer[] = [Buffer.from(`*${args.length}\r\n`, 'ascii')]

  for (const arg of args) {
    const payload = Buffer.from(arg, 'utf8')
    parts.push(Buffer.from(`$${payload.length}\r\n`, 'ascii'))
    parts.push(payload)
    parts.push(CRLF_BUFFER)
  }

  return Buffer.concat(parts)
}

interface ParseResult {
  readonly value: Resp2Value
  readonly nextOffset: number
}

/**
 * Incremental streaming RESP2 frame parser operating on `Buffer` slices.
 */
export class Resp2Parser {
  private buffer: Buffer = Buffer.alloc(0)

  feed(chunk: Buffer): Resp2Value[] {
    if (chunk.length === 0) {
      return []
    }

    if (this.buffer.length + chunk.length > MAX_BUFFER_BYTES) {
      this.buffer = Buffer.alloc(0)
      throw new Error('RESP2 buffer size limit exceeded')
    }

    this.buffer =
      this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])

    const frames: Resp2Value[] = []
    let offset = 0

    while (offset < this.buffer.length) {
      const parsed = this.parseAt(offset, 0)
      if (!parsed) {
        break
      }
      frames.push(parsed.value)
      offset = parsed.nextOffset
    }

    if (offset > 0) {
      this.buffer =
        offset >= this.buffer.length
          ? Buffer.alloc(0)
          : Buffer.from(this.buffer.subarray(offset))
    }

    return frames
  }

  reset(): void {
    this.buffer = Buffer.alloc(0)
  }

  private findLineEnd(offset: number): number {
    return this.buffer.indexOf('\r\n', offset, 'ascii')
  }

  private parseLine(offset: number): { line: string; nextOffset: number } | null {
    const lineEnd = this.findLineEnd(offset)
    if (lineEnd === -1) {
      return null
    }

    return {
      line: this.buffer.toString('utf8', offset, lineEnd),
      nextOffset: lineEnd + 2,
    }
  }

  private parseAt(offset: number, depth: number): ParseResult | null {
    if (depth > MAX_NESTING_DEPTH) {
      throw new Error('RESP2 nesting depth exceeded')
    }

    if (offset >= this.buffer.length) {
      return null
    }

    const prefix = this.buffer[offset]
    const header = this.parseLine(offset + 1)
    if (!header) {
      return null
    }

    switch (prefix) {
      case 0x2b: // '+'
        return { value: header.line, nextOffset: header.nextOffset }

      case 0x2d: // '-'
        return {
          value: new Resp2ServerError(header.line),
          nextOffset: header.nextOffset,
        }

      case 0x3a: { // ':'
        if (!INTEGER_PATTERN.test(header.line)) {
          throw new Error(`Invalid RESP2 integer: ${header.line}`)
        }
        return {
          value: Number(header.line),
          nextOffset: header.nextOffset,
        }
      }

      case 0x24: // '$'
        return this.parseBulkString(header.line, header.nextOffset)

      case 0x2a: // '*'
        return this.parseArray(header.line, header.nextOffset, depth)

      default:
        throw new Error(`Unsupported RESP2 reply prefix: 0x${(prefix ?? 0).toString(16)}`)
    }
  }

  private parseBulkString(lengthLine: string, bodyOffset: number): ParseResult | null {
    if (!INTEGER_PATTERN.test(lengthLine)) {
      throw new Error(`Invalid RESP2 bulk length: ${lengthLine}`)
    }

    const byteLength = Number(lengthLine)
    if (byteLength === -1) {
      return { value: null, nextOffset: bodyOffset }
    }

    if (byteLength < -1 || byteLength > MAX_BUFFER_BYTES) {
      throw new Error(`Invalid RESP2 bulk string size: ${byteLength}`)
    }

    const frameEnd = bodyOffset + byteLength + 2
    if (this.buffer.length < frameEnd) {
      return null
    }

    if (this.buffer[bodyOffset + byteLength] !== 0x0d || this.buffer[bodyOffset + byteLength + 1] !== 0x0a) {
      throw new Error('RESP2 bulk string missing CRLF terminator')
    }

    return {
      value: this.buffer.toString('utf8', bodyOffset, bodyOffset + byteLength),
      nextOffset: frameEnd,
    }
  }

  private parseArray(
    lengthLine: string,
    elementsOffset: number,
    depth: number,
  ): ParseResult | null {
    if (!INTEGER_PATTERN.test(lengthLine)) {
      throw new Error(`Invalid RESP2 array length: ${lengthLine}`)
    }

    const count = Number(lengthLine)
    if (count === -1) {
      return { value: null, nextOffset: elementsOffset }
    }

    if (count < -1 || count > MAX_ARRAY_ELEMENTS) {
      throw new Error(`Invalid RESP2 array size: ${count}`)
    }

    const items: Resp2Value[] = []
    let cursor = elementsOffset

    for (let index = 0; index < count; index += 1) {
      const element = this.parseAt(cursor, depth + 1)
      if (!element) {
        return null
      }
      items.push(element.value)
      cursor = element.nextOffset
    }

    return { value: items, nextOffset: cursor }
  }
}

interface ResolvedConnectionConfig {
  readonly host: string
  readonly port: number
  readonly useTls: boolean
  readonly rejectUnauthorized: boolean
  readonly connectTimeoutMs: number
  readonly username: string | undefined
  readonly password: string | undefined
  readonly database: number
}

function resolveConnectionConfig(
  options: Resp2ClientOptions,
): ResolvedConnectionConfig {
  const rawUrl = options.url ?? DEFAULT_REDIS_URL
  const normalizedUrl = normalizeRedisUrl(rawUrl)
  const parsed = new URL(normalizedUrl)

  if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
    throw new Error(`Unsupported Redis URL protocol: ${parsed.protocol}`)
  }

  const urlHost = parsed.hostname.replace(/^\[|\]$/g, '')
  const host = options.socket?.host ?? (urlHost || 'localhost')

  let port = DEFAULT_PORT
  if (options.socket?.port !== undefined) {
    port = options.socket.port
  } else if (parsed.port) {
    port = Number(parsed.port)
  }

  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`Invalid Redis port: ${String(port)}`)
  }

  const useTls = options.socket?.tls ?? parsed.protocol === 'rediss:'
  const rejectUnauthorized = options.socket?.rejectUnauthorized ?? true
  const connectTimeoutMs =
    options.socket?.connectTimeout ?? DEFAULT_CONNECT_TIMEOUT_MS

  if (!Number.isFinite(connectTimeoutMs) || connectTimeoutMs <= 0) {
    throw new Error(
      `Invalid Redis connectTimeout: ${String(connectTimeoutMs)}`,
    )
  }

  const username =
    options.username ??
    (parsed.username ? decodeURIComponent(parsed.username) : undefined)
  const password =
    options.password ??
    (parsed.password ? decodeURIComponent(parsed.password) : undefined)

  let database = 0
  if (options.database !== undefined) {
    database = options.database
  } else if (parsed.pathname && parsed.pathname !== '/') {
    if (!DB_PATH_PATTERN.test(parsed.pathname)) {
      throw new Error(`Invalid Redis database path: ${parsed.pathname}`)
    }
    database = Number(parsed.pathname.slice(1))
  }

  if (!Number.isInteger(database) || database < 0) {
    throw new Error(`Invalid Redis database index: ${String(database)}`)
  }

  return {
    host,
    port,
    useTls,
    rejectUnauthorized,
    connectTimeoutMs,
    username,
    password,
    database,
  }
}

interface PendingCommand {
  resolve(value: Resp2Value): void
  reject(error: Error): void
}

type PubSubAckKind = 'psubscribe' | 'punsubscribe' | 'subscribe' | 'unsubscribe'

interface PendingPubSubAck {
  readonly kind: PubSubAckKind
  remaining: number
  resolve(): void
  reject(error: Error): void
}

class SocketResp2RedisClient implements Resp2RedisClient {
  private readonly options: Resp2ClientOptions
  private socket: net.Socket | tls.TLSSocket | undefined
  private readonly parser = new Resp2Parser()
  private readonly pendingCommands: PendingCommand[] = []
  private readonly pendingPubSubAcks: PendingPubSubAck[] = []
  private readonly patternListeners = new Map<string, Set<Resp2PubSubListener>>()
  private readonly channelListeners = new Map<string, Set<Resp2PubSubListener>>()
  private connectPromise: Promise<void> | undefined
  private open = false
  private closed = false

  constructor(options: Resp2ClientOptions = {}) {
    this.options = options
  }

  get isOpen(): boolean {
    return this.open
  }

  duplicate(): Resp2RedisClient {
    return new SocketResp2RedisClient({
      ...this.options,
      ...(this.options.socket ? { socket: { ...this.options.socket } } : {}),
    })
  }

  connect(): Promise<void> {
    if (this.open) {
      return Promise.resolve()
    }
    if (this.connectPromise) {
      return this.connectPromise
    }

    const promise = this.connectInternal().finally(() => {
      if (this.connectPromise === promise) {
        this.connectPromise = undefined
      }
    })
    this.connectPromise = promise
    return promise
  }

  private async connectInternal(): Promise<void> {
    const config = resolveConnectionConfig(this.options)
    this.closed = false
    this.parser.reset()

    const socket = await this.openSocket(config)
    if (this.closed) {
      socket.on('error', () => undefined)
      socket.destroy()
      throw new Error('Redis connection closed during initialization')
    }

    this.socket = socket

    socket.on('data', (chunk: Buffer) => {
      this.handleChunk(chunk)
    })
    socket.on('error', (error: Error) => {
      this.failAll(error)
    })
    socket.on('close', () => {
      this.open = false
      this.socket = undefined
      this.failAll(new Error('Redis connection closed'))
    })

    try {
      if (config.password !== undefined || config.username !== undefined) {
        const authArgs =
          config.username !== undefined && config.username.length > 0
            ? ['AUTH', config.username, config.password ?? '']
            : ['AUTH', config.password ?? '']
        await this.sendRawCommand(authArgs)
      }

      if (config.database > 0) {
        await this.sendRawCommand(['SELECT', String(config.database)])
      }

      if (this.closed || this.socket !== socket) {
        throw new Error('Redis connection closed during initialization')
      }

      this.open = true
    } catch (error) {
      this.destroySocket()
      throw error
    }
  }

  async publish(channel: string, message: string): Promise<number> {
    return this.expectNumber(await this.sendCommand(['PUBLISH', channel, message]))
  }

  async del(key: string | string[]): Promise<number> {
    const keys = Array.isArray(key) ? key : [key]
    if (keys.length === 0) {
      return 0
    }
    return this.expectNumber(await this.sendCommand(['DEL', ...keys]))
  }

  async sRem(key: string, member: string): Promise<number> {
    return this.expectNumber(await this.sendCommand(['SREM', key, member]))
  }

  async sMembers(key: string): Promise<string[]> {
    return this.expectStringArray(await this.sendCommand(['SMEMBERS', key]))
  }

  async sCard(key: string): Promise<number> {
    return this.expectNumber(await this.sendCommand(['SCARD', key]))
  }

  async keys(pattern: string): Promise<string[]> {
    return this.expectStringArray(await this.sendCommand(['KEYS', pattern]))
  }

  async get(key: string): Promise<string | null> {
    return this.expectNullableString(await this.sendCommand(['GET', key]))
  }

  async set(
    key: string,
    value: string,
    options?: { readonly PX?: number },
  ): Promise<string | null> {
    const args = ['SET', key, value]
    if (options?.PX !== undefined) {
      args.push('PX', String(options.PX))
    }
    return this.expectNullableString(await this.sendCommand(args))
  }

  async getDel(key: string): Promise<string | null> {
    return this.expectNullableString(await this.sendCommand(['GETDEL', key]))
  }

  async eval(
    script: string,
    options: { readonly keys: string[]; readonly arguments: string[] },
  ): Promise<unknown> {
    return this.sendCommand([
      'EVAL',
      script,
      String(options.keys.length),
      ...options.keys,
      ...options.arguments,
    ])
  }

  async pSubscribe(
    pattern: string,
    listener: Resp2PubSubListener,
  ): Promise<void> {
    this.addListener(this.patternListeners, pattern, listener)
    try {
      await this.sendPubSubCommand(['PSUBSCRIBE', pattern], 'psubscribe', 1)
    } catch (error) {
      this.removeListener(this.patternListeners, pattern, listener)
      throw error
    }
  }

  async pUnsubscribe(pattern?: string): Promise<void> {
    const targets = pattern !== undefined ? [pattern] : [...this.patternListeners.keys()]
    for (const target of targets) {
      this.patternListeners.delete(target)
    }

    if (targets.length === 0) {
      return
    }

    await this.sendPubSubCommand(
      ['PUNSUBSCRIBE', ...targets],
      'punsubscribe',
      targets.length,
    )
  }

  async subscribe(
    channel: string,
    listener: Resp2PubSubListener,
  ): Promise<void> {
    this.addListener(this.channelListeners, channel, listener)
    try {
      await this.sendPubSubCommand(['SUBSCRIBE', channel], 'subscribe', 1)
    } catch (error) {
      this.removeListener(this.channelListeners, channel, listener)
      throw error
    }
  }

  async unsubscribe(channel?: string): Promise<void> {
    const targets = channel !== undefined ? [channel] : [...this.channelListeners.keys()]
    for (const target of targets) {
      this.channelListeners.delete(target)
    }

    if (targets.length === 0) {
      return
    }

    await this.sendPubSubCommand(
      ['UNSUBSCRIBE', ...targets],
      'unsubscribe',
      targets.length,
    )
  }

  async quit(): Promise<void> {
    this.closed = true
    const activeSocket = this.socket
    if (!activeSocket) {
      this.open = false
      this.failAll(new Error('Redis client closed'))
      return
    }

    try {
      if (this.open && !activeSocket.destroyed) {
        let quitTimer: ReturnType<typeof setTimeout> | undefined
        const timeout = new Promise<void>(resolve => {
          quitTimer = setTimeout(resolve, QUIT_TIMEOUT_MS)
          quitTimer.unref()
        })
        await Promise.race([
          this.sendRawCommand(['QUIT']).then(() => undefined).catch(() => undefined),
          timeout,
        ])
        if (quitTimer) clearTimeout(quitTimer)
      }
    } finally {
      this.open = false
      this.destroySocket()
      this.failAll(new Error('Redis client closed'))
    }
  }

  private openSocket(
    config: ResolvedConnectionConfig,
  ): Promise<net.Socket | tls.TLSSocket> {
    return new Promise((resolve, reject) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined

      const cleanup = (socket: net.Socket | tls.TLSSocket): void => {
        if (timer) {
          clearTimeout(timer)
          timer = undefined
        }
        socket.removeListener('error', onError)
        socket.removeListener('close', onClose)
      }

      const fail = (socket: net.Socket | tls.TLSSocket, error: Error): void => {
        if (settled) return
        settled = true
        cleanup(socket)
        // Guard against late async stream errors after synchronous destroy().
        socket.on('error', () => undefined)
        socket.destroy()
        reject(error)
      }

      const onError = (error: Error): void => {
        fail(socket, error)
      }

      const onClose = (): void => {
        fail(socket, new Error('Redis socket closed before connecting'))
      }

      const onConnected = (): void => {
        if (settled) return
        settled = true
        cleanup(socket)
        resolve(socket)
      }

      const socket: net.Socket | tls.TLSSocket = config.useTls
        ? tls.connect(
            {
              host: config.host,
              port: config.port,
              rejectUnauthorized: config.rejectUnauthorized,
              ...(net.isIP(config.host) === 0 ? { servername: config.host } : {}),
            },
            onConnected,
          )
        : net.createConnection(
            { host: config.host, port: config.port },
            onConnected,
          )

      socket.setNoDelay(true)
      socket.once('error', onError)
      socket.once('close', onClose)

      timer = setTimeout(() => {
        fail(
          socket,
          new Error(
            `Redis connection timed out after ${config.connectTimeoutMs}ms`,
          ),
        )
      }, config.connectTimeoutMs)
      timer.unref()
    })
  }

  private sendCommand(args: readonly string[]): Promise<Resp2Value> {
    if (!this.open || !this.socket || this.socket.destroyed) {
      return Promise.reject(new Error('Redis client is not connected'))
    }
    return this.sendRawCommand(args)
  }

  private sendRawCommand(args: readonly string[]): Promise<Resp2Value> {
    const socket = this.socket
    if (!socket || socket.destroyed) {
      return Promise.reject(new Error('Redis socket is closed'))
    }

    return new Promise((resolve, reject) => {
      this.pendingCommands.push({ resolve, reject })
      socket.write(encodeResp2Command(args), error => {
        if (error) {
          const index = this.pendingCommands.findIndex(
            entry => entry.reject === reject,
          )
          if (index !== -1) {
            this.pendingCommands.splice(index, 1)
          }
          reject(error)
        }
      })
    })
  }

  private sendPubSubCommand(
    args: readonly string[],
    kind: PubSubAckKind,
    expectedCount: number,
  ): Promise<void> {
    const socket = this.socket
    if (!this.open || !socket || socket.destroyed) {
      return Promise.reject(new Error('Redis client is not connected'))
    }

    return new Promise((resolve, reject) => {
      const ack: PendingPubSubAck = {
        kind,
        remaining: expectedCount,
        resolve,
        reject,
      }
      this.pendingPubSubAcks.push(ack)
      socket.write(encodeResp2Command(args), error => {
        if (error) {
          const index = this.pendingPubSubAcks.indexOf(ack)
          if (index !== -1) {
            this.pendingPubSubAcks.splice(index, 1)
          }
          reject(error)
        }
      })
    })
  }

  private handleChunk(chunk: Buffer): void {
    let frames: Resp2Value[]
    try {
      frames = this.parser.feed(chunk)
    } catch (error) {
      this.destroySocket()
      this.failAll(
        error instanceof Error ? error : new Error(String(error)),
      )
      return
    }

    for (const frame of frames) {
      this.dispatchFrame(frame)
    }
  }

  private dispatchFrame(frame: Resp2Value): void {
    if (Array.isArray(frame) && frame.length >= 3 && typeof frame[0] === 'string') {
      const kind = frame[0].toLowerCase()

      if (
        kind === 'pmessage' &&
        frame.length >= 4 &&
        this.patternListeners.size > 0
      ) {
        this.emitPubSubMessage(
          this.patternListeners,
          String(frame[1]),
          String(frame[3]),
          String(frame[2]),
        )
        return
      }

      if (kind === 'message' && this.channelListeners.size > 0) {
        this.emitPubSubMessage(
          this.channelListeners,
          String(frame[1]),
          String(frame[2]),
          String(frame[1]),
        )
        return
      }

      if (
        (kind === 'psubscribe' ||
          kind === 'punsubscribe' ||
          kind === 'subscribe' ||
          kind === 'unsubscribe') &&
        this.pendingPubSubAcks.length > 0 &&
        this.pendingPubSubAcks[0]?.kind === kind
      ) {
        const pending = this.pendingPubSubAcks[0]
        pending.remaining -= 1
        if (pending.remaining <= 0) {
          this.pendingPubSubAcks.shift()
          pending.resolve()
        }
        return
      }
    }

    const command = this.pendingCommands.shift()
    if (command) {
      if (frame instanceof Resp2ServerError) {
        command.reject(frame)
      } else {
        command.resolve(frame)
      }
      return
    }

    if (frame instanceof Resp2ServerError && this.pendingPubSubAcks.length > 0) {
      const ack = this.pendingPubSubAcks.shift()
      ack?.reject(frame)
    }
  }

  private emitPubSubMessage(
    map: Map<string, Set<Resp2PubSubListener>>,
    key: string,
    message: string,
    channel: string,
  ): void {
    const listeners = map.get(key)
    if (!listeners) return

    for (const listener of [...listeners]) {
      try {
        listener(message, channel)
      } catch {
        // Isolate subscriber callback errors from parser loop.
      }
    }
  }

  private addListener(
    map: Map<string, Set<Resp2PubSubListener>>,
    key: string,
    listener: Resp2PubSubListener,
  ): void {
    let set = map.get(key)
    if (!set) {
      set = new Set()
      map.set(key, set)
    }
    set.add(listener)
  }

  private removeListener(
    map: Map<string, Set<Resp2PubSubListener>>,
    key: string,
    listener: Resp2PubSubListener,
  ): void {
    const set = map.get(key)
    if (!set) return
    set.delete(listener)
    if (set.size === 0) {
      map.delete(key)
    }
  }

  private failAll(error: Error): void {
    while (this.pendingCommands.length > 0) {
      this.pendingCommands.shift()?.reject(error)
    }
    while (this.pendingPubSubAcks.length > 0) {
      this.pendingPubSubAcks.shift()?.reject(error)
    }
  }

  private destroySocket(): void {
    if (this.socket && !this.socket.destroyed) {
      this.socket.destroy()
    }
    this.socket = undefined
  }

  private expectNumber(value: Resp2Value): number {
    if (typeof value === 'number') {
      return value
    }
    throw new Error(`Expected integer RESP2 reply, got ${typeof value}`)
  }

  private expectNullableString(value: Resp2Value): string | null {
    if (value === null || typeof value === 'string') {
      return value
    }
    throw new Error(`Expected string or null RESP2 reply, got ${typeof value}`)
  }

  private expectStringArray(value: Resp2Value): string[] {
    if (!Array.isArray(value)) {
      throw new Error(`Expected array RESP2 reply, got ${typeof value}`)
    }
    return value.map(item => (item === null ? '' : String(item)))
  }
}

/**
 * Creates a lightweight internal RESP2 client over `node:net` / `node:tls`.
 */
export function createResp2RedisClient(
  options: Resp2ClientOptions = {},
): Resp2RedisClient {
  return new SocketResp2RedisClient(options)
}
