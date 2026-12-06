/**
 * Unit self-tests for the stateful cross-runtime differential fuzzer,
 * security & differential oracles, delta-minimizer, and IR reproducer.
 */

import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  type DifferentialTargetExecutor,
  FUZZ_STATEFUL_SETUP,
  type FuzzAction,
  type NormalizedStepObservation,
  type TraceExecutionResult,
  createSeededRng,
  evaluateSecurityInvariants,
  exportTraceToIrScenario,
  generateStatefulFuzzTrace,
  runDifferentialFuzzSeed,
} from './differential-fuzzer'
import { ProtocolScenarioDocumentSchema } from './ir-schema'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true })
    }
  }
})

function simulateCompliantExecution(
  actions: readonly FuzzAction[],
  options: {
    readonly leakAfterLogout?: boolean
    readonly allowEvilHttpOrigin?: boolean
    readonly leakClients?: number
  } = {},
): TraceExecutionResult {
  const slots = new Map<
    string,
    { connected: boolean; authenticated: boolean; rooms: Set<string> }
  >()
  const anonCache = new Map<string, number>()
  let counter = 0
  const observations: NormalizedStepObservation[] = []

  for (const action of actions) {
    switch (action.kind) {
      case 'http.rpc': {
        if (action.origin !== 'allowed') {
          observations.push({
            kind: 'http.rpc',
            status: options.allowEvilHttpOrigin ? 200 : 403,
            envelopeType: options.allowEvilHttpOrigin
              ? 'result'
              : 'transport_rejection',
            ...(options.allowEvilHttpOrigin ? { resultSummary: 'leaked' } : {}),
          })
          break
        }
        if (action.method === 'priv.whoami' && action.token !== 'valid') {
          observations.push({
            kind: 'http.rpc',
            status: 200,
            envelopeType: action.voidCall ? 'empty' : 'error',
            ...(action.voidCall ? {} : { errorMessage: 'Method Forbidden' }),
          })
          break
        }
        if (action.method === 'pub.cached') {
          if (action.token === 'valid') {
            counter += 1
            observations.push({
              kind: 'http.rpc',
              status: 200,
              envelopeType: 'result',
              resultSummary: counter,
            })
          } else {
            let val = anonCache.get(action.payloadTag)
            if (val === undefined) {
              counter += 1
              val = counter
              anonCache.set(action.payloadTag, val)
            }
            observations.push({
              kind: 'http.rpc',
              status: 200,
              envelopeType: 'result',
              resultSummary: val,
            })
          }
          break
        }
        observations.push({
          kind: 'http.rpc',
          status: 200,
          envelopeType: 'result',
          resultSummary: 'ok',
        })
        break
      }

      case 'http.raw':
        observations.push({
          kind: 'http.raw',
          status:
            action.origin !== 'allowed'
              ? 403
              : action.variant === 'oversized_body'
                ? 413
                : 200,
          envelopeType:
            action.origin === 'allowed' && action.variant !== 'oversized_body'
              ? 'error'
              : 'non_ejson',
        })
        break

      case 'ws.connect':
        if (action.origin !== 'allowed') {
          observations.push({
            kind: 'ws.connect',
            upgradeRejected: true,
            upgradeStatus: 403,
          })
          break
        }
        slots.set(action.slot, {
          connected: true,
          authenticated: action.token === 'valid',
          rooms: new Set(),
        })
        observations.push({
          kind: 'ws.connect',
          upgradeRejected: false,
          authenticated: action.token === 'valid',
        })
        break

      case 'ws.rpc': {
        const s = slots.get(action.slot)
        if (!s?.connected) {
          observations.push({ kind: 'ws.rpc', skipped: true })
          break
        }
        if (action.method === 'priv.whoami' && !s.authenticated) {
          observations.push({
            kind: 'ws.rpc',
            skipped: false,
            outcome: 'error',
            errorMessage: 'Method Forbidden',
          })
          break
        }
        observations.push({
          kind: 'ws.rpc',
          skipped: false,
          outcome: 'result',
          resultSummary: 'ok',
        })
        break
      }

      case 'ws.subscribe': {
        const s = slots.get(action.slot)
        if (!s?.connected) {
          observations.push({ kind: 'ws.subscribe', skipped: true })
          break
        }
        const protectedEv =
          action.event === 'secret.alert' || action.event === 'user.notice'
        const ok = !protectedEv || s.authenticated
        if (ok) s.rooms.add(`${action.channel}\0${action.event}`)
        observations.push({
          kind: 'ws.subscribe',
          skipped: false,
          subscribed: ok,
        })
        break
      }

      case 'ws.logout': {
        const s = slots.get(action.slot)
        if (!s?.connected) {
          observations.push({ kind: 'ws.logout', skipped: true })
          break
        }
        s.authenticated = false
        if (!options.leakAfterLogout) {
          s.rooms.clear()
        }
        observations.push({
          kind: 'ws.logout',
          skipped: false,
          acknowledged: true,
        })
        break
      }

      case 'ws.malformed': {
        const s = slots.get(action.slot)
        if (!s?.connected) {
          observations.push({ kind: 'ws.malformed', skipped: true })
          break
        }
        observations.push({
          kind: 'ws.malformed',
          skipped: false,
          survivedFence: true,
        })
        break
      }

      case 'ws.oversized': {
        const s = slots.get(action.slot)
        if (!s?.connected) {
          observations.push({ kind: 'ws.oversized', skipped: true })
          break
        }
        s.connected = false
        s.authenticated = false
        s.rooms.clear()
        observations.push({
          kind: 'ws.oversized',
          skipped: false,
          closed: true,
          closeCode: 1009,
        })
        break
      }

      case 'server.emit': {
        const key = `${action.channel}\0${action.event}`
        const delivered = (['c0', 'c1', 'c2'] as const).filter(slot =>
          slots.get(slot)?.rooms.has(key),
        )
        observations.push({
          kind: 'server.emit',
          deliveredToSlots: delivered,
        })
        break
      }

      case 'ws.disconnect': {
        const s = slots.get(action.slot)
        if (!s?.connected) {
          observations.push({ kind: 'ws.disconnect', skipped: true })
          break
        }
        s.connected = false
        s.authenticated = false
        s.rooms.clear()
        observations.push({ kind: 'ws.disconnect', skipped: false })
        break
      }
    }
  }

  return {
    observations,
    cleanup: {
      clientCount: options.leakClients ?? 0,
      leakedRooms: [],
    },
  }
}

describe('differential-fuzzer unit self-tests', () => {
  it('generates identical traces for identical seeds and distinct traces for different seeds', () => {
    const rngA = createSeededRng(42)
    const rngB = createSeededRng(42)
    expect(Array.from({ length: 8 }, () => rngA.next())).toEqual(
      Array.from({ length: 8 }, () => rngB.next()),
    )

    const trace1 = generateStatefulFuzzTrace(101, 20)
    const trace2 = generateStatefulFuzzTrace(101, 20)
    const trace3 = generateStatefulFuzzTrace(202, 20)
    expect(trace1).toEqual(trace2)
    expect(trace1).not.toEqual(trace3)
  })

  it('detects synthetic post-logout room leak, minimizes trace, and exports schema-valid TFTest IR v1', async () => {
    const trace: FuzzAction[] = [
      { kind: 'http.rpc', method: 'pub.echo', origin: 'allowed', token: 'none', payloadTag: 'alpha' },
      { kind: 'ws.connect', slot: 'c1', origin: 'allowed', token: 'none', uuidMode: 'fresh' },
      { kind: 'ws.connect', slot: 'c0', origin: 'allowed', token: 'valid', uuidMode: 'fresh' },
      { kind: 'ws.rpc', slot: 'c1', method: 'pub.echo', payloadTag: 'beta' },
      { kind: 'ws.subscribe', slot: 'c0', event: 'secret.alert', channel: 'vip' },
      { kind: 'ws.malformed', slot: 'c1', variant: 'invalid_json' },
      { kind: 'ws.logout', slot: 'c0' },
      { kind: 'http.rpc', method: 'pub.cached', origin: 'allowed', token: 'none', payloadTag: 'gamma' },
      { kind: 'server.emit', event: 'secret.alert', channel: 'vip', payloadTag: 'alpha' },
      { kind: 'ws.disconnect', slot: 'c1' },
    ]

    const leakyExecutor: DifferentialTargetExecutor = {
      name: 'leaky-mock',
      async executeTrace(_setup, actions) {
        return simulateCompliantExecution(actions, { leakAfterLogout: true })
      },
    }

    const result = await runDifferentialFuzzSeed({
      seed: 9001,
      executors: [leakyExecutor],
      actions: trace,
    })

    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('expected failure')

    expect(result.violations.some(v => v.includes('protected event'))).toBe(true)
    expect(result.minimizedActions.length).toBeLessThanOrEqual(4)
    expect(
      ProtocolScenarioDocumentSchema.safeParse(result.reproducerDocument).success,
    ).toBe(true)
    expect(result.reproducerDocument.id).toBe('security.fuzz.seed-9001')

    const parsedDoc = exportTraceToIrScenario({
      seed: 9001,
      setup: FUZZ_STATEFUL_SETUP,
      actions: result.minimizedActions,
      summary: 'post-logout leak',
    })
    expect(ProtocolScenarioDocumentSchema.parse(parsedDoc).steps.length).toBeGreaterThan(0)
  })

  it('catches cross-runtime parity divergences, writes minimized reproducer file, and flags leaked clients', async () => {
    const outDir = await fs.mkdtemp(path.join(tmpdir(), 'typeferry-fuzz-unit-'))
    tempDirs.push(outDir)

    const trace: FuzzAction[] = [
      { kind: 'ws.connect', slot: 'c0', origin: 'allowed', token: 'valid', uuidMode: 'fresh' },
      { kind: 'http.rpc', method: 'pub.echo', origin: 'evil', token: 'none', payloadTag: 'alpha' },
      { kind: 'ws.disconnect', slot: 'c0' },
    ]

    const strictExecutor: DifferentialTargetExecutor = {
      name: 'ts-mock',
      async executeTrace(_setup, actions) {
        return simulateCompliantExecution(actions)
      },
    }
    const permissiveExecutor: DifferentialTargetExecutor = {
      name: 'py-mock',
      async executeTrace(_setup, actions) {
        return simulateCompliantExecution(actions, { allowEvilHttpOrigin: true })
      },
    }

    const result = await runDifferentialFuzzSeed({
      seed: 77,
      executors: [strictExecutor, permissiveExecutor],
      actions: trace,
      outputDir: outDir,
    })

    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('expected failure')

    expect(result.minimizedActions).toEqual([
      { kind: 'http.rpc', method: 'pub.echo', origin: 'evil', token: 'none', payloadTag: 'alpha' },
    ])
    expect(result.reproducerPath).toBeTruthy()
    const written = JSON.parse(
      await fs.readFile(result.reproducerPath!, 'utf8'),
    ) as unknown
    expect(ProtocolScenarioDocumentSchema.safeParse(written).success).toBe(true)

    // Verify cleanup oracle independently.
    const leaked = simulateCompliantExecution([], { leakClients: 2 })
    expect(evaluateSecurityInvariants([], leaked, 'leak-check')).toEqual([
      '[leak-check] leaked active clientCount=2 after disconnect',
    ])
  })
})
