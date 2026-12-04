/**
 * Shared TypeScript black-box wire driver for `TFTest IR v1` protocol scenarios.
 *
 * Drives real loopback HTTP and WebSocket connections against any backend
 * exposing the `/__test/*` test-only control plane (`ts`, `py`, or `go`).
 */

import { execFile, spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { createClient as createRedisClient } from 'redis'
import WebSocket from 'ws'

import { EJSON } from '../../ejson'
import {
  buildRedisEnvelope,
  normalizeRedisUrl,
} from '../../server/transports/redis-transport'
import { Presentation, RedisListeners, TYPEFERRY_WS_PATH } from '../../utils'

import { rehydrate } from './harness'
import {
  CONFORMANCE_TARGETS,
  type ConformanceCapability,
  type ConformanceTarget,
  type ProtocolScenarioDocument,
  type ProtocolSetup,
  type ProtocolStep,
  type TaggedEjsonNode,
  expandProceduralValue,
} from './ir-schema'
import { startTsConformanceServer } from './ts-conformance-server'

const execFileAsync = promisify(execFile)

const REPO_ROOT = path.resolve(import.meta.dirname, '../../../..')
const PY_DIR = path.join(REPO_ROOT, 'typeferry-py')
const PY_VENV_PYTHON = path.join(PY_DIR, '.venv/bin/python')
const PY_SERVER_SCRIPT = path.join(PY_DIR, 'scripts/conformance_server.py')
const GO_DIR = path.join(REPO_ROOT, 'typeferry-go')

const DEFAULT_FRAME_TIMEOUT_MS = 3_000
const DEFAULT_START_TIMEOUT_MS = 30_000
const DEFAULT_STOP_TIMEOUT_MS = 2_000
const MAX_TRANSCRIPT_ENTRIES = 30

export const CONTROL_PATHS = {
  CAPABILITIES: '/__test/capabilities',
  CONFIGURE: '/__test/configure',
  EMIT: '/__test/emit',
  INSPECT: '/__test/inspect',
} as const

export interface TargetCapabilitiesResponse {
  target: string
  schemaVersion: number
  capabilities: string[]
}

export interface RunningConformanceTarget {
  target: ConformanceTarget
  controlPort: number
  controlBaseUrl: string
  capabilities: TargetCapabilitiesResponse
  close(): Promise<void>
}

interface ConfigureResponse {
  ok: boolean
  wirePort?: number
  error?: string
}

interface TranscriptEntry {
  kind: 'connect' | 'send' | 'recv' | 'close'
  detail: string
}

/**
 * Resolves the requested conformance target list from
 * `TYPEFERRY_CONFORMANCE_TARGET` (`ts`, `py`, `go`, or `all`).
 */
export function resolveRequestedTargets(
  rawValue = process.env.TYPEFERRY_CONFORMANCE_TARGET ?? 'ts',
): ConformanceTarget[] {
  const normalized = rawValue.trim().toLowerCase()

  if (normalized === 'all') {
    return [...CONFORMANCE_TARGETS]
  }

  const targets = normalized
    .split(',')
    .map(part => part.trim())
    .filter(Boolean)

  if (targets.length === 0) {
    throw new Error('TYPEFERRY_CONFORMANCE_TARGET must specify ts, py, go, or all')
  }

  for (const target of targets) {
    if (!CONFORMANCE_TARGETS.includes(target as ConformanceTarget)) {
      throw new Error(
        `Invalid TYPEFERRY_CONFORMANCE_TARGET value "${target}". Expected ts, py, go, or all.`,
      )
    }
  }

  return targets as ConformanceTarget[]
}

// ---------------------------------------------------------------------------
// Structured matcher and capture evaluation
// ---------------------------------------------------------------------------

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isSingleKeyOperator(
  value: unknown,
): value is { key: string; operand: unknown } {
  if (!isPlainRecord(value)) return false

  const keys = Object.keys(value)

  if (keys.length !== 1) return false

  const key = keys[0]!

  return key.startsWith('$')
}

function readJsonPath(root: unknown, jsonPath: string): unknown {
  const segments = jsonPath.slice(2).split('.').filter(Boolean)
  let current: unknown = root

  for (const segment of segments) {
    if (Array.isArray(current)) {
      const index = Number.parseInt(segment, 10)
      current = Number.isNaN(index) ? undefined : current[index]
    } else if (isPlainRecord(current)) {
      current = current[segment]
    } else {
      return undefined
    }
  }

  return current
}

function applyCaptures(
  root: unknown,
  captures: Record<string, string> | undefined,
  variables: Record<string, unknown>,
): void {
  if (!captures) return

  for (const [name, jsonPath] of Object.entries(captures)) {
    const captured = readJsonPath(root, jsonPath)

    if (captured === undefined) {
      throw new Error(
        `Capture "${name}" at path "${jsonPath}" resolved to undefined in ${JSON.stringify(root)}`,
      )
    }

    variables[name] = captured
  }
}

/**
 * Recursively asserts that `actual` satisfies `expected`, supporting
 * `$eq`, `$ne`, `$regex`, `$exists`, `$contains`, `$length`, and `$ejson`.
 */
export function assertMatches(
  actual: unknown,
  expected: unknown,
  variables: Readonly<Record<string, unknown>>,
  pathLabel = '$',
): void {
  if (isPlainRecord(expected)) {
    const keys = Object.keys(expected)

    if (keys.length === 1 && keys[0]!.startsWith('$')) {
      const op = keys[0]!
      const operand = expected[op]

      switch (op) {
        case '$eq': {
          const resolved = expandProceduralValue(operand, variables)

          if (!EJSON.equals(actual as never, resolved as never)) {
            throw new Error(
              `${pathLabel}: expected $eq ${JSON.stringify(resolved)}, got ${JSON.stringify(actual)}`,
            )
          }
          return
        }

        case '$ne': {
          const resolved = expandProceduralValue(operand, variables)

          if (EJSON.equals(actual as never, resolved as never)) {
            throw new Error(
              `${pathLabel}: expected value not equal to ${JSON.stringify(resolved)}, got ${JSON.stringify(actual)}`,
            )
          }
          return
        }

        case '$regex': {
          const pattern = String(operand)
          const regex = new RegExp(pattern)

          if (typeof actual !== 'string' || !regex.test(actual)) {
            throw new Error(
              `${pathLabel}: expected string matching /${pattern}/, got ${JSON.stringify(actual)}`,
            )
          }
          return
        }

        case '$exists': {
          const shouldExist = Boolean(operand)
          const exists = actual !== undefined

          if (exists !== shouldExist) {
            throw new Error(
              `${pathLabel}: expected exists=${shouldExist}, got ${JSON.stringify(actual)}`,
            )
          }
          return
        }

        case '$contains': {
          const resolved = expandProceduralValue(operand, variables)

          if (typeof actual === 'string' && typeof resolved === 'string') {
            if (!actual.includes(resolved)) {
              throw new Error(
                `${pathLabel}: expected string ${JSON.stringify(actual)} to contain ${JSON.stringify(resolved)}`,
              )
            }
            return
          }

          if (Array.isArray(actual)) {
            const matched = actual.some(item =>
              EJSON.equals(item as never, resolved as never),
            )

            if (!matched) {
              throw new Error(
                `${pathLabel}: expected array ${JSON.stringify(actual)} to contain ${JSON.stringify(resolved)}`,
              )
            }
            return
          }

          throw new Error(
            `${pathLabel}: $contains requires string or array, got ${JSON.stringify(actual)}`,
          )
        }

        case '$length': {
          const expectedLength = Number(operand)
          const actualLength =
            typeof actual === 'string' || Array.isArray(actual)
              ? actual.length
              : isPlainRecord(actual)
                ? Object.keys(actual).length
                : -1

          if (actualLength !== expectedLength) {
            throw new Error(
              `${pathLabel}: expected length ${expectedLength}, got ${actualLength} (${JSON.stringify(actual)})`,
            )
          }
          return
        }

        case '$ejson': {
          const expectedValue = rehydrate(operand as TaggedEjsonNode)

          if (!EJSON.equals(actual as never, expectedValue as never)) {
            throw new Error(
              `${pathLabel}: expected EJSON value ${EJSON.stringify(expectedValue)}, got ${EJSON.stringify(actual)}`,
            )
          }
          return
        }

        default:
          throw new Error(`${pathLabel}: unknown matcher operator ${op}`)
      }
    }

    if (!isPlainRecord(actual)) {
      throw new Error(
        `${pathLabel}: expected object ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
      )
    }

    for (const [key, expectedChild] of Object.entries(expected)) {
      if (isSingleKeyOperator(expectedChild)) {
        assertMatches(actual[key], expectedChild, variables, `${pathLabel}.${key}`)
        continue
      }

      if (!(key in actual)) {
        throw new Error(
          `${pathLabel}.${key}: missing expected property (actual keys: ${JSON.stringify(Object.keys(actual))})`,
        )
      }

      assertMatches(actual[key], expectedChild, variables, `${pathLabel}.${key}`)
    }

    // Strict key check when expected object contains no operator-only partial
    // fields, preserving exact protocol frame verification.
    const actualKeys = Object.keys(actual)
    const expectedKeys = new Set(Object.keys(expected))

    for (const actualKey of actualKeys) {
      if (!expectedKeys.has(actualKey)) {
        throw new Error(
          `${pathLabel}: unexpected property "${actualKey}" in ${JSON.stringify(actual)}`,
        )
      }
    }

    return
  }

  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) {
      throw new Error(
        `${pathLabel}: expected array ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
      )
    }

    if (actual.length !== expected.length) {
      throw new Error(
        `${pathLabel}: expected array length ${expected.length}, got ${actual.length} (${JSON.stringify(actual)})`,
      )
    }

    for (let index = 0; index < expected.length; index++) {
      assertMatches(
        actual[index],
        expected[index],
        variables,
        `${pathLabel}[${index}]`,
      )
    }

    return
  }

  const resolvedExpected = expandProceduralValue(expected, variables)

  if (!EJSON.equals(actual as never, resolvedExpected as never)) {
    throw new Error(
      `${pathLabel}: expected ${JSON.stringify(resolvedExpected)}, got ${JSON.stringify(actual)}`,
    )
  }
}

// ---------------------------------------------------------------------------
// Named WebSocket client wrapper with bounded wire transcript
// ---------------------------------------------------------------------------

class DriverSocket {
  readonly alias: string
  private readonly ws: WebSocket
  private readonly queue: unknown[] = []
  private readonly frameWaiters: Array<(frame: unknown) => void> = []
  private readonly transcript: TranscriptEntry[] = []
  private closeEvent: { code: number; reason: string } | null = null
  private readonly closeWaiters: Array<(info: { code: number; reason: string }) => void> = []
  private unexpectedStatus: number | null = null
  private readonly readyPromise: Promise<void>

  constructor(
    alias: string,
    wireBaseUrl: string,
    query: Record<string, string>,
    headers: Record<string, string>,
    expectUpgradeStatus?: number,
  ) {
    this.alias = alias

    const params = new URLSearchParams()

    for (const [key, value] of Object.entries(query)) {
      params.set(key, value)
    }

    const queryText = params.toString()
    const wsBase = wireBaseUrl.replace(/^http/, 'ws')
    const url = `${wsBase}${TYPEFERRY_WS_PATH}${queryText ? `?${queryText}` : ''}`

    this.record('connect', `${url} headers=${JSON.stringify(headers)}`)

    this.ws = new WebSocket(url, { headers })

    this.readyPromise = new Promise<void>((resolve, reject) => {
      this.ws.once('open', () => {
        if (expectUpgradeStatus !== undefined) {
          reject(
            new Error(
              `Client "${alias}": expected upgrade rejection status ${expectUpgradeStatus}, but WebSocket opened`,
            ),
          )
          return
        }

        resolve()
      })

      this.ws.once('unexpected-response', (_req, res) => {
        this.unexpectedStatus = res.statusCode ?? 0
        this.record('close', `upgrade-rejected status=${this.unexpectedStatus}`)
        res.resume()

        if (expectUpgradeStatus !== undefined) {
          if (this.unexpectedStatus === expectUpgradeStatus) {
            resolve()
          } else {
            reject(
              new Error(
                `Client "${alias}": expected upgrade status ${expectUpgradeStatus}, got ${this.unexpectedStatus}`,
              ),
            )
          }
          return
        }

        reject(
          new Error(
            `Client "${alias}": unexpected HTTP upgrade status ${this.unexpectedStatus}`,
          ),
        )
      })

      this.ws.once('error', error => {
        if (expectUpgradeStatus !== undefined && this.unexpectedStatus !== null) {
          return
        }
        reject(error)
      })
    })

    this.ws.on('message', raw => {
      const text = typeof raw === 'string' ? raw : raw.toString('utf8')
      let decoded: unknown

      try {
        decoded = Presentation.decode(text)
      } catch {
        decoded = text
      }

      if (isPlainRecord(decoded) && decoded.t === 'ping') {
        return
      }

      this.record('recv', text.slice(0, 300))

      const waiter = this.frameWaiters.shift()

      if (waiter) {
        waiter(decoded)
      } else {
        this.queue.push(decoded)
      }
    })

    this.ws.on('close', (code, reasonBuffer) => {
      const reason = reasonBuffer.toString('utf8')
      this.closeEvent = { code, reason }
      this.record('close', `code=${code} reason=${reason}`)

      while (this.closeWaiters.length > 0) {
        this.closeWaiters.shift()!(this.closeEvent)
      }
    })
  }

  private record(kind: TranscriptEntry['kind'], detail: string): void {
    this.transcript.push({ kind, detail })

    if (this.transcript.length > MAX_TRANSCRIPT_ENTRIES) {
      this.transcript.shift()
    }
  }

  formatTranscript(): string {
    if (this.transcript.length === 0) return `  [${this.alias}] (no events)`

    return this.transcript
      .map(entry => `  [${this.alias}] ${entry.kind}: ${entry.detail}`)
      .join('\n')
  }

  async waitReady(): Promise<void> {
    await this.readyPromise
  }

  sendFrame(frame: unknown): void {
    const encoded = Presentation.encode(frame)
    this.record('send', encoded.slice(0, 300))
    this.ws.send(encoded)
  }

  sendRaw(text: string): void {
    this.record('send', text.length > 200 ? `<raw len=${text.length}>` : text)
    this.ws.send(text)
  }

  async nextFrame(timeoutMs = DEFAULT_FRAME_TIMEOUT_MS): Promise<unknown> {
    if (this.queue.length > 0) {
      return this.queue.shift()
    }

    if (this.closeEvent !== null) {
      throw new Error(
        `Client "${this.alias}": socket closed (code=${this.closeEvent.code}) while waiting for server frame`,
      )
    }

    return await new Promise<unknown>((resolve, reject) => {
      let settled = false

      const finish = (fn: () => void): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        fn()
      }

      const waiter = (frame: unknown): void => {
        finish(() => resolve(frame))
      }

      const onClose = (info: { code: number; reason: string }): void => {
        const idx = this.frameWaiters.indexOf(waiter)
        if (idx >= 0) this.frameWaiters.splice(idx, 1)
        finish(() =>
          reject(
            new Error(
              `Client "${this.alias}": socket closed (code=${info.code}) while waiting for server frame`,
            ),
          ),
        )
      }

      const timer = setTimeout(() => {
        const idx = this.frameWaiters.indexOf(waiter)
        if (idx >= 0) this.frameWaiters.splice(idx, 1)
        const closeIdx = this.closeWaiters.indexOf(onClose)
        if (closeIdx >= 0) this.closeWaiters.splice(closeIdx, 1)
        finish(() =>
          reject(
            new Error(
              `Client "${this.alias}": timed out after ${timeoutMs}ms waiting for server frame`,
            ),
          ),
        )
      }, timeoutMs)

      this.frameWaiters.push(waiter)
      this.closeWaiters.push(onClose)
    })
  }

  async expectNoFrame(withinMs: number): Promise<void> {
    if (this.queue.length > 0) {
      throw new Error(
        `Client "${this.alias}": unexpected buffered server frame: ${JSON.stringify(this.queue[0])}`,
      )
    }

    await new Promise<void>((resolve, reject) => {
      let settled = false

      const waiter = (frame: unknown): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(
          new Error(
            `Client "${this.alias}": unexpected server frame within ${withinMs}ms: ${JSON.stringify(frame)}`,
          ),
        )
      }

      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        const idx = this.frameWaiters.indexOf(waiter)
        if (idx >= 0) this.frameWaiters.splice(idx, 1)
        resolve()
      }, withinMs)

      this.frameWaiters.push(waiter)
    })
  }

  async expectClose(
    expectedCode?: number,
    timeoutMs = DEFAULT_FRAME_TIMEOUT_MS,
  ): Promise<void> {
    const info =
      this.closeEvent ??
      (await new Promise<{ code: number; reason: string }>((resolve, reject) => {
        const waiter = (event: { code: number; reason: string }): void => {
          clearTimeout(timer)
          resolve(event)
        }
        const timer = setTimeout(() => {
          const idx = this.closeWaiters.indexOf(waiter)
          if (idx >= 0) this.closeWaiters.splice(idx, 1)
          reject(
            new Error(
              `Client "${this.alias}": timed out after ${timeoutMs}ms waiting for socket close`,
            ),
          )
        }, timeoutMs)

        this.closeWaiters.push(waiter)
      }))

    if (expectedCode !== undefined && info.code !== expectedCode) {
      throw new Error(
        `Client "${this.alias}": expected close code ${expectedCode}, got ${info.code}`,
      )
    }
  }

  close(): void {
    if (
      this.ws.readyState === WebSocket.OPEN ||
      this.ws.readyState === WebSocket.CONNECTING
    ) {
      this.ws.close()
    }
  }
}

// ---------------------------------------------------------------------------
// Scenario executor
// ---------------------------------------------------------------------------

function normalizeSetupPayload(setup: ProtocolSetup): Record<string, unknown> {
  const events = [...(setup.events ?? [])]

  for (const bulk of setup.bulkEvents ?? []) {
    const names = expandProceduralValue(bulk.names, {}) as string[]

    for (const name of names) {
      events.push({
        name,
        ...(bulk.protected === undefined ? {} : { protected: bulk.protected }),
      })
    }
  }

  return {
    ...(setup.serverOptions === undefined
      ? {}
      : { serverOptions: setup.serverOptions }),
    ...(setup.methods === undefined ? {} : { methods: setup.methods }),
    ...(events.length === 0 ? {} : { events }),
    ...(setup.auth === undefined ? {} : { auth: setup.auth }),
  }
}

async function configureTargetServer(
  controlBaseUrl: string,
  setup: ProtocolSetup,
): Promise<string> {
  const response = await fetch(`${controlBaseUrl}${CONTROL_PATHS.CONFIGURE}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(normalizeSetupPayload(setup)),
  })

  if (!response.ok) {
    const detail = await response.text()
    throw new Error(
      `Control plane POST ${CONTROL_PATHS.CONFIGURE} failed (${response.status}): ${detail}`,
    )
  }

  const parsed = (await response.json()) as ConfigureResponse

  if (!parsed.ok) {
    throw new Error(
      `Control plane configure returned ok=false: ${parsed.error ?? 'unknown error'}`,
    )
  }

  if (parsed.wirePort !== undefined) {
    return `http://127.0.0.1:${parsed.wirePort}`
  }

  return controlBaseUrl
}

function collectResponseHeaders(response: Response): Record<string, string | string[]> {
  const collected: Record<string, string | string[]> = {}
  const getSetCookie = (
    response.headers as Headers & { getSetCookie?: () => string[] }
  ).getSetCookie

  if (typeof getSetCookie === 'function') {
    const cookies = getSetCookie.call(response.headers)

    if (cookies.length > 0) {
      collected['set-cookie'] = cookies
    }
  }

  response.headers.forEach((value, key) => {
    const lower = key.toLowerCase()

    if (lower === 'set-cookie' && 'set-cookie' in collected) {
      return
    }

    collected[lower] = value
  })

  return collected
}

async function assertHttpResponse(
  response: Response,
  expectation: {
    expectStatus: number
    expectHeaders?: Record<string, unknown> | undefined
    expectBody?: unknown
    expectDecoded?: unknown
    capture?: Record<string, string> | undefined
  },
  variables: Record<string, unknown>,
): Promise<void> {
  if (response.status !== expectation.expectStatus) {
    const bodyText = await response.text()
    throw new Error(
      `Expected HTTP status ${expectation.expectStatus}, got ${response.status} (body: ${bodyText.slice(0, 300)})`,
    )
  }

  if (expectation.expectHeaders) {
    const headers = collectResponseHeaders(response)

    for (const [name, matcher] of Object.entries(expectation.expectHeaders)) {
      const lower = name.toLowerCase()
      assertMatches(headers[lower], matcher, variables, `headers.${lower}`)
    }
  }

  const rawBody = await response.text()

  if (expectation.expectBody !== undefined) {
    assertMatches(rawBody, expectation.expectBody, variables, 'body')
  }

  if (expectation.expectDecoded !== undefined || expectation.capture) {
    const decoded = Presentation.decode<unknown>(rawBody)

    if (expectation.expectDecoded !== undefined) {
      assertMatches(decoded, expectation.expectDecoded, variables, 'decoded')
    }

    applyCaptures(decoded, expectation.capture, variables)
  }
}

function stripFrameFields(
  frame: unknown,
  match: unknown,
  explicitStrip?: string[],
): unknown {
  if (!isPlainRecord(frame)) return frame

  const toStrip = new Set<string>(explicitStrip ?? [])

  // Preserve conformance rule: event frames carry a server-assigned uuid unless
  // the scenario explicitly matches on `uuid`.
  if (
    frame.t === 'event' &&
    'uuid' in frame &&
    (!isPlainRecord(match) || !('uuid' in match))
  ) {
    toStrip.add('uuid')
  }

  if (toStrip.size === 0) return frame

  const cleaned: Record<string, unknown> = {}

  for (const [key, value] of Object.entries(frame)) {
    if (!toStrip.has(key)) cleaned[key] = value
  }

  return cleaned
}

function expandStringMap(
  record: Record<string, unknown> | undefined,
  variables: Readonly<Record<string, unknown>>,
): Record<string, string> {
  const out: Record<string, string> = {}

  if (!record) return out

  for (const [key, rawValue] of Object.entries(record)) {
    out[key] = String(expandProceduralValue(rawValue, variables))
  }

  return out
}

/**
 * Executes one validated `protocol-scenario` document against a running target
 * control plane, throwing provenance-rich diagnostics on any failure.
 */
export async function executeProtocolScenario(
  controlBaseUrl: string,
  capabilities: TargetCapabilitiesResponse,
  scenario: ProtocolScenarioDocument,
  sourcePath: string,
): Promise<void> {
  const available = new Set<string>(capabilities.capabilities)
  const missing = scenario.requires.filter(cap => !available.has(cap))

  if (missing.length > 0) {
    throw new Error(
      `Scenario "${scenario.id}" (${sourcePath}) requires unsupported capabilities on target "${capabilities.target}": ${missing.join(', ')}`,
    )
  }

  let wireBaseUrl = await configureTargetServer(controlBaseUrl, scenario.setup)
  const sockets = new Map<string, DriverSocket>()
  const variables: Record<string, unknown> = {}

  const formatContext = (stepIndex: number, step: ProtocolStep): string => {
    const transcripts = Array.from(sockets.values())
      .map(socket => socket.formatTranscript())
      .join('\n')

    return [
      `Scenario "${scenario.id}" (${sourcePath}) failed at step #${stepIndex + 1} (${step.op}) on target "${capabilities.target}":`,
      transcripts ? `Wire transcript:\n${transcripts}` : 'Wire transcript: (no WS clients)',
    ].join('\n')
  }

  const getSocket = (alias: string): DriverSocket => {
    const socket = sockets.get(alias)

    if (!socket) {
      throw new Error(`Unknown WebSocket client alias "${alias}"`)
    }

    return socket
  }

  try {
    for (let index = 0; index < scenario.steps.length; index++) {
      const step = scenario.steps[index]!

      try {
        switch (step.op) {
          case 'http.request': {
            const headers = expandStringMap(step.headers, variables)
            const body =
              step.body === undefined
                ? undefined
                : String(expandProceduralValue(step.body, variables))
            const response = await fetch(`${wireBaseUrl}${step.path}`, {
              method: step.method,
              headers,
              ...(body === undefined ? {} : { body }),
            })

            await assertHttpResponse(response, step, variables)
            break
          }

          case 'http.rpc': {
            const headers = {
              'content-type': 'text/plain',
              ...expandStringMap(step.headers, variables),
            }
            const context = expandProceduralValue(
              step.context ?? {},
              variables,
            )
            const payload: Record<string, unknown> = {
              method: step.method,
              ...(step.params === undefined
                ? {}
                : { params: expandProceduralValue(step.params, variables) }),
              ...(step.void === undefined ? {} : { void: step.void }),
            }
            const response = await fetch(`${wireBaseUrl}/__h`, {
              method: 'POST',
              headers,
              body: Presentation.encode({ context, payload }),
            })

            await assertHttpResponse(response, step, variables)
            break
          }

          case 'http.matrix': {
            for (const subCase of step.cases) {
              try {
                if (subCase.serverOptions !== undefined) {
                  wireBaseUrl = await configureTargetServer(controlBaseUrl, {
                    ...scenario.setup,
                    serverOptions: {
                      ...scenario.setup.serverOptions,
                      ...subCase.serverOptions,
                    },
                  })
                }

                const headers = {
                  'content-type': 'text/plain',
                  ...expandStringMap(subCase.headers, variables),
                }
                const body =
                  subCase.body !== undefined
                    ? String(expandProceduralValue(subCase.body, variables))
                    : Presentation.encode({
                        context: {},
                        payload: {
                          method: subCase.method ?? 'ping',
                          ...(subCase.params === undefined
                            ? {}
                            : {
                                params: expandProceduralValue(
                                  subCase.params,
                                  variables,
                                ),
                              }),
                          ...(subCase.void === undefined
                            ? {}
                            : { void: subCase.void }),
                        },
                      })
                const response = await fetch(`${wireBaseUrl}/__h`, {
                  method: 'POST',
                  headers,
                  body,
                })

                await assertHttpResponse(response, subCase, variables)
              } catch (error) {
                const detail =
                  error instanceof Error ? error.message : String(error)
                throw new Error(`Matrix case "${subCase.name}": ${detail}`)
              }
            }
            break
          }

          case 'ws.connect': {
            const query = expandStringMap(step.query, variables)
            const headers = expandStringMap(step.headers, variables)
            const socket = new DriverSocket(
              step.as,
              wireBaseUrl,
              query,
              headers,
              step.expectUpgradeStatus,
            )

            sockets.set(step.as, socket)
            await socket.waitReady()

            if (step.expectFrame !== undefined) {
              const frame = await socket.nextFrame(step.timeoutMs)
              const normalized = stripFrameFields(frame, step.expectFrame)
              assertMatches(normalized, step.expectFrame, variables, 'frame')
              applyCaptures(frame, step.capture, variables)
            }
            break
          }

          case 'ws.send': {
            const socket = getSocket(step.client)
            socket.sendFrame(expandProceduralValue(step.frame, variables))
            break
          }

          case 'ws.sendRaw': {
            const socket = getSocket(step.client)
            socket.sendRaw(String(expandProceduralValue(step.text, variables)))
            break
          }

          case 'ws.expectFrame': {
            const socket = getSocket(step.client)
            const frame = await socket.nextFrame(step.timeoutMs)
            const normalized = stripFrameFields(
              frame,
              step.match,
              step.stripFields,
            )

            assertMatches(normalized, step.match, variables, 'frame')
            applyCaptures(frame, step.capture, variables)
            break
          }

          case 'ws.expectNoFrame': {
            const socket = getSocket(step.client)
            await socket.expectNoFrame(step.withinMs)
            break
          }

          case 'ws.expectClose': {
            const socket = getSocket(step.client)
            await socket.expectClose(step.code, step.timeoutMs)
            break
          }

          case 'ws.disconnect': {
            const socket = getSocket(step.client)
            socket.close()
            break
          }

          case 'server.emit': {
            const response = await fetch(
              `${controlBaseUrl}${CONTROL_PATHS.EMIT}`,
              {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  channel: step.channel,
                  event: step.event,
                  params:
                    step.params === undefined
                      ? null
                      : expandProceduralValue(step.params, variables),
                  ...(step.excludeUuid === undefined
                    ? {}
                    : {
                        excludeUuid: String(
                          expandProceduralValue(step.excludeUuid, variables),
                        ),
                      }),
                }),
              },
            )

            if (!response.ok) {
              throw new Error(
                `Control plane POST ${CONTROL_PATHS.EMIT} failed (${response.status}): ${await response.text()}`,
              )
            }
            break
          }

          case 'server.inspect': {
            const query = expandProceduralValue(step.query, variables)
            const response = await fetch(
              `${controlBaseUrl}${CONTROL_PATHS.INSPECT}`,
              {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(query),
              },
            )

            if (!response.ok) {
              throw new Error(
                `Control plane POST ${CONTROL_PATHS.INSPECT} failed (${response.status}): ${await response.text()}`,
              )
            }

            const result = (await response.json()) as unknown
            assertMatches(result, step.match, variables, 'inspect')
            break
          }

          case 'redis.publishRaw': {
            const redisUrl =
              process.env.REDIS_URL ?? process.env.TYPEFERRY_TEST_REDIS_URL

            if (!redisUrl) {
              throw new Error(
                'redis.publishRaw requires REDIS_URL or TYPEFERRY_TEST_REDIS_URL',
              )
            }

            const publisher = createRedisClient({
              url: normalizeRedisUrl(redisUrl),
            })

            await publisher.connect()
            try {
              const payload = String(
                expandProceduralValue(step.payload, variables),
              )
              await publisher.publish(step.channel, payload)
            } finally {
              await publisher.quit()
            }
            break
          }

          case 'redis.publishEnvelope': {
            const redisUrl =
              process.env.REDIS_URL ?? process.env.TYPEFERRY_TEST_REDIS_URL

            if (!redisUrl) {
              throw new Error(
                'redis.publishEnvelope requires REDIS_URL or TYPEFERRY_TEST_REDIS_URL',
              )
            }

            const publisher = createRedisClient({
              url: normalizeRedisUrl(redisUrl),
            })

            await publisher.connect()
            try {
              const message = String(
                expandProceduralValue(step.message, variables),
              )
              const excludeUuid =
                step.excludeUuid === undefined
                  ? undefined
                  : String(expandProceduralValue(step.excludeUuid, variables))
              const encoded = buildRedisEnvelope(
                step.event,
                step.channel,
                message,
                excludeUuid,
                step.signingSecret,
              )

              await publisher.publish(RedisListeners.EVENTS, encoded)
            } finally {
              await publisher.quit()
            }
            break
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        throw new Error(`${formatContext(index, step)}\n${message}`)
      }
    }
  } finally {
    for (const socket of sockets.values()) {
      socket.close()
    }
  }
}

// ---------------------------------------------------------------------------
// Target conformance server lifecycle launchers
// ---------------------------------------------------------------------------

function readPortFromStderr(
  child: ChildProcess,
  label: string,
): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    let stderrOutput = ''
    const timer = setTimeout(() => {
      reject(
        new Error(
          `${label} startup timed out after ${DEFAULT_START_TIMEOUT_MS}ms (stderr: ${stderrOutput})`,
        ),
      )
    }, DEFAULT_START_TIMEOUT_MS)

    child.stderr?.on('data', (chunk: Buffer) => {
      stderrOutput += chunk.toString('utf8')
      const match = stderrOutput.match(/TYPEFERRY_PORT=(\d+)/)

      if (match?.[1]) {
        clearTimeout(timer)
        resolve(Number.parseInt(match[1], 10))
      }
    })

    child.once('error', error => {
      clearTimeout(timer)
      reject(error)
    })

    child.once('exit', code => {
      clearTimeout(timer)
      reject(
        new Error(
          `${label} exited early with code ${code} (stderr: ${stderrOutput})`,
        ),
      )
    })
  })
}

async function stopOwnedChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return

  const exited = new Promise<void>(resolve => {
    child.once('exit', () => resolve())
    child.once('error', () => resolve())
  })

  child.kill('SIGTERM')

  let timer: ReturnType<typeof setTimeout> | undefined
  const exitedInTime = await Promise.race([
    exited.then(() => true),
    new Promise<false>(resolve => {
      timer = setTimeout(() => resolve(false), DEFAULT_STOP_TIMEOUT_MS)
    }),
  ])

  if (timer) clearTimeout(timer)

  if (!exitedInTime) {
    child.kill('SIGKILL')
    await exited
  }
}

async function fetchCapabilities(
  controlBaseUrl: string,
): Promise<TargetCapabilitiesResponse> {
  const response = await fetch(`${controlBaseUrl}${CONTROL_PATHS.CAPABILITIES}`)

  if (!response.ok) {
    throw new Error(
      `Control plane GET ${CONTROL_PATHS.CAPABILITIES} failed (${response.status}): ${await response.text()}`,
    )
  }

  return (await response.json()) as TargetCapabilitiesResponse
}

/**
 * Starts the requested conformance backend (`ts`, `py`, or `go`) on loopback
 * and returns a handle that owns process shutdown and cleanup.
 */
export async function startConformanceTarget(
  target: ConformanceTarget,
): Promise<RunningConformanceTarget> {
  if (target === 'ts') {
    const server = await startTsConformanceServer()
    const controlBaseUrl = `http://127.0.0.1:${server.port}`
    const capabilities = await fetchCapabilities(controlBaseUrl)

    return {
      target,
      controlPort: server.port,
      controlBaseUrl,
      capabilities,
      close: () => server.close(),
    }
  }

  if (target === 'py') {
    if (!fs.existsSync(PY_VENV_PYTHON) || !fs.existsSync(PY_SERVER_SCRIPT)) {
      throw new Error(
        `Python conformance target unavailable: expected ${PY_VENV_PYTHON} and ${PY_SERVER_SCRIPT}`,
      )
    }

    const child = spawn(PY_VENV_PYTHON, ['-m', 'scripts.conformance_server'], {
      cwd: PY_DIR,
      env: { ...process.env, PYTHONUNBUFFERED: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    try {
      const port = await readPortFromStderr(child, 'Python conformance server')
      const controlBaseUrl = `http://127.0.0.1:${port}`
      const capabilities = await fetchCapabilities(controlBaseUrl)

      return {
        target,
        controlPort: port,
        controlBaseUrl,
        capabilities,
        close: () => stopOwnedChild(child),
      }
    } catch (error) {
      await stopOwnedChild(child)
      throw error
    }
  }

  // Go target: build owned executable directly so SIGTERM cleanly stops the server.
  const tempDir = await mkdtemp(
    path.join(tmpdir(), 'typeferry-go-conformance-ir-'),
  )
  const executable = path.join(tempDir, 'conformance-server')

  try {
    await execFileAsync(
      'go',
      ['build', '-o', executable, './cmd/typeferry-conformance-server'],
      { cwd: GO_DIR },
    )
  } catch (error) {
    await rm(tempDir, { recursive: true, force: true })
    throw error
  }

  const child = spawn(executable, [], { stdio: ['ignore', 'pipe', 'pipe'] })

  const close = async (): Promise<void> => {
    await stopOwnedChild(child)
    await rm(tempDir, { recursive: true, force: true })
  }

  try {
    const port = await readPortFromStderr(child, 'Go conformance server')
    const controlBaseUrl = `http://127.0.0.1:${port}`
    const capabilities = await fetchCapabilities(controlBaseUrl)

    return {
      target,
      controlPort: port,
      controlBaseUrl,
      capabilities,
      close,
    }
  } catch (error) {
    await close()
    throw error
  }
}

export type { ConformanceCapability }
