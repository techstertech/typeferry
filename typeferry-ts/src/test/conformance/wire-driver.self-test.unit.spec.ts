/**
 * Negative and positive self-tests for the shared `TFTest IR v1` wire driver.
 *
 * Uses a deliberately misbehaving local mock server to prove every negative
 * assertion (`ws.expectNoFrame`, `ws.expectClose`, HTTP mismatches, matcher
 * mismatches, capability gating, and configure failures) fails loudly rather
 * than passing silently.
 */

import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { WebSocketServer } from 'ws'

import { Presentation, TYPEFERRY_WS_PATH } from '../../utils'

import {
  type ProtocolScenarioDocument,
  TFTEST_IR_SCHEMA_VERSION,
} from './ir-schema'
import {
  type TargetCapabilitiesResponse,
  executeProtocolScenario,
  resolveRequestedTargets,
} from './wire-driver'

interface MockBehavior {
  configureStatus: number
  httpStatus: number
  httpHeaders: Record<string, string>
  httpBody: string
  emitUnexpectedFrameAfterMs: number | null
  closeCodeAfterConnect: number | null
}

describe('TFTest IR wire driver negative self-tests', () => {
  let server: http.Server
  let wss: WebSocketServer
  let baseUrl: string
  let behavior: MockBehavior

  const capabilities: TargetCapabilitiesResponse = {
    target: 'mock',
    schemaVersion: TFTEST_IR_SCHEMA_VERSION,
    capabilities: ['http', 'ws'],
  }

  beforeAll(async () => {
    behavior = {
      configureStatus: 200,
      httpStatus: 200,
      httpHeaders: { 'x-mock': 'actual' },
      httpBody: Presentation.encode({ type: 'result', method: 'm', result: 1 }),
      emitUnexpectedFrameAfterMs: null,
      closeCodeAfterConnect: null,
    }

    server = http.createServer((req, res) => {
      if (req.url === '/__test/configure') {
        res.statusCode = behavior.configureStatus
        res.setHeader('content-type', 'application/json')
        res.end(
          behavior.configureStatus === 200
            ? JSON.stringify({ ok: true })
            : JSON.stringify({ ok: false, error: 'forced failure' }),
        )
        return
      }

      if (req.url === '/__h') {
        res.statusCode = behavior.httpStatus
        for (const [k, v] of Object.entries(behavior.httpHeaders)) {
          res.setHeader(k, v)
        }
        res.end(behavior.httpBody)
        return
      }

      res.statusCode = 404
      res.end('not found')
    })

    wss = new WebSocketServer({ server, path: TYPEFERRY_WS_PATH })
    wss.on('connection', ws => {
      ws.send(Presentation.encode({ t: 'auth', authenticated: false }))

      if (behavior.emitUnexpectedFrameAfterMs !== null) {
        const delay = behavior.emitUnexpectedFrameAfterMs
        setTimeout(() => {
          if (ws.readyState === ws.OPEN) {
            ws.send(Presentation.encode({ t: 'event', event: 'leak', params: 1 }))
          }
        }, delay)
      }

      if (behavior.closeCodeAfterConnect !== null) {
        const code = behavior.closeCodeAfterConnect
        setTimeout(() => {
          if (ws.readyState === ws.OPEN) {
            ws.close(code, 'mock close')
          }
        }, 15)
      }
    })

    await new Promise<void>(resolve => {
      server.listen(0, '127.0.0.1', () => resolve())
    })

    const addr = server.address() as AddressInfo
    baseUrl = `http://127.0.0.1:${addr.port}`
  })

  afterAll(async () => {
    wss.close()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })

  it('rejects invalid TYPEFERRY_CONFORMANCE_TARGET values', () => {
    expect(resolveRequestedTargets('ts')).toEqual(['ts'])
    expect(resolveRequestedTargets('all')).toEqual(['ts', 'py', 'go'])
    expect(resolveRequestedTargets('py,go')).toEqual(['py', 'go'])
    expect(() => resolveRequestedTargets('ruby')).toThrow(
      /Invalid TYPEFERRY_CONFORMANCE_TARGET/,
    )
  })

  it('fails closed when a scenario requires an unsupported capability', async () => {
    const scenario: ProtocolScenarioDocument = {
      schemaVersion: 1,
      kind: 'protocol-scenario',
      id: 'self.missing-capability',
      title: 'Capability gate',
      protocolRefs: ['PROTOCOL.md#5'],
      requires: ['ws', 'redis'],
      setup: {},
      steps: [{ op: 'ws.disconnect', client: 'c1' }],
    }

    await expect(
      executeProtocolScenario(baseUrl, capabilities, scenario, 'self-test.ir.json'),
    ).rejects.toThrow(/requires unsupported capabilities.*redis/)
  })

  it('fails when ws.expectNoFrame observes an unexpected frame during the quiet window', async () => {
    behavior.configureStatus = 200
    behavior.emitUnexpectedFrameAfterMs = 20
    behavior.closeCodeAfterConnect = null

    const scenario: ProtocolScenarioDocument = {
      schemaVersion: 1,
      kind: 'protocol-scenario',
      id: 'self.unexpected-frame',
      title: 'Quiet window must detect leaked frames',
      protocolRefs: ['PROTOCOL.md#5'],
      requires: ['ws'],
      setup: {},
      steps: [
        {
          op: 'ws.connect',
          as: 'c1',
          expectFrame: { t: 'auth', authenticated: false },
        },
        {
          op: 'ws.expectNoFrame',
          client: 'c1',
          withinMs: 120,
        },
      ],
    }

    await expect(
      executeProtocolScenario(baseUrl, capabilities, scenario, 'self-test.ir.json'),
    ).rejects.toThrow(/self\.unexpected-frame.*step #2 \(ws\.expectNoFrame\).*unexpected server frame/s)
  })

  it('fails when ws.expectClose receives a different close code', async () => {
    behavior.configureStatus = 200
    behavior.emitUnexpectedFrameAfterMs = null
    behavior.closeCodeAfterConnect = 1000

    const scenario: ProtocolScenarioDocument = {
      schemaVersion: 1,
      kind: 'protocol-scenario',
      id: 'self.wrong-close-code',
      title: 'Close code mismatch fails loudly',
      protocolRefs: ['PROTOCOL.md#5'],
      requires: ['ws'],
      setup: {},
      steps: [
        {
          op: 'ws.connect',
          as: 'c1',
          expectFrame: { t: 'auth', authenticated: false },
        },
        {
          op: 'ws.expectClose',
          client: 'c1',
          code: 1009,
        },
      ],
    }

    await expect(
      executeProtocolScenario(baseUrl, capabilities, scenario, 'self-test.ir.json'),
    ).rejects.toThrow(/expected close code 1009, got 1000/)
  })

  it('fails with provenance on HTTP status, header, and matcher mismatches', async () => {
    behavior.configureStatus = 200
    behavior.httpStatus = 418
    behavior.httpHeaders = { 'x-mock': 'actual' }
    behavior.httpBody = Presentation.encode({
      type: 'result',
      method: 'm',
      result: 'alpha',
    })

    const statusScenario: ProtocolScenarioDocument = {
      schemaVersion: 1,
      kind: 'protocol-scenario',
      id: 'self.http-status-mismatch',
      title: 'Status mismatch',
      protocolRefs: ['PROTOCOL.md#2.1'],
      requires: ['http'],
      setup: {},
      steps: [
        {
          op: 'http.request',
          method: 'POST',
          path: '/__h',
          body: '{}',
          expectStatus: 200,
        },
      ],
    }

    await expect(
      executeProtocolScenario(baseUrl, capabilities, statusScenario, 'self-test.ir.json'),
    ).rejects.toThrow(/self\.http-status-mismatch.*Expected HTTP status 200, got 418/s)

    behavior.httpStatus = 200

    const matcherScenario: ProtocolScenarioDocument = {
      schemaVersion: 1,
      kind: 'protocol-scenario',
      id: 'self.matcher-mismatch',
      title: 'Matcher mismatch',
      protocolRefs: ['PROTOCOL.md#2.1'],
      requires: ['http'],
      setup: {},
      steps: [
        {
          op: 'http.request',
          method: 'POST',
          path: '/__h',
          body: '{}',
          expectStatus: 200,
          expectHeaders: { 'x-mock': { $ne: 'actual' } },
        },
      ],
    }

    await expect(
      executeProtocolScenario(baseUrl, capabilities, matcherScenario, 'self-test.ir.json'),
    ).rejects.toThrow(/headers\.x-mock: expected value not equal to "actual"/)
  })

  it('fails cleanly when control plane configure returns non-200', async () => {
    behavior.configureStatus = 500

    const scenario: ProtocolScenarioDocument = {
      schemaVersion: 1,
      kind: 'protocol-scenario',
      id: 'self.configure-error',
      title: 'Configure error',
      protocolRefs: ['PROTOCOL.md#2.1'],
      requires: ['http'],
      setup: {},
      steps: [
        {
          op: 'http.request',
          method: 'POST',
          path: '/__h',
          body: '{}',
          expectStatus: 200,
        },
      ],
    }

    await expect(
      executeProtocolScenario(baseUrl, capabilities, scenario, 'self-test.ir.json'),
    ).rejects.toThrow(/Control plane POST \/__test\/configure failed \(500\)/)
  })
})
