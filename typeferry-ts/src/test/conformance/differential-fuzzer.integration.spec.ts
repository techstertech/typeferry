/**
 * Stateful cross-runtime differential fuzz smoke suite.
 *
 * Drives randomized multi-client HTTP, WebSocket, room, cache, and malformed
 * frame sequences simultaneously across all targets requested by
 * `TYPEFERRY_CONFORMANCE_TARGET` (`ts`, `py`, `go`, or `all`).
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  type DifferentialTargetExecutor,
  FUZZ_RATE_LIMIT_SETUP,
  FUZZ_STATEFUL_SETUP,
  type FuzzAction,
  createLoopbackTargetExecutor,
  runDifferentialFuzzSeed,
} from './differential-fuzzer'
import {
  type RunningConformanceTarget,
  resolveRequestedTargets,
  startConformanceTarget,
} from './wire-driver'

const DEFAULT_SMOKE_SEEDS = [101, 202, 303, 404, 505]
const DEFAULT_STEP_COUNT = 24

function parseSeeds(raw: string | undefined): number[] {
  if (!raw || raw.trim().length === 0) return DEFAULT_SMOKE_SEEDS

  const parsed = raw
    .split(',')
    .map(part => Number.parseInt(part.trim(), 10))
    .filter(num => Number.isSafeInteger(num))

  if (parsed.length === 0) {
    throw new Error(`Invalid TYPEFERRY_FUZZ_SEEDS value: "${raw}"`)
  }
  return parsed
}

function parseStepCount(raw: string | undefined): number {
  if (!raw || raw.trim().length === 0) return DEFAULT_STEP_COUNT

  const parsed = Number.parseInt(raw.trim(), 10)
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`Invalid TYPEFERRY_FUZZ_STEPS value: "${raw}"`)
  }
  return parsed
}

const TARGETS = resolveRequestedTargets()
const SEEDS = parseSeeds(process.env.TYPEFERRY_FUZZ_SEEDS)
const STEP_COUNT = parseStepCount(process.env.TYPEFERRY_FUZZ_STEPS)

describe(`TFTest IR v1 stateful differential fuzzing [${TARGETS.join(',')}]`, () => {
  const runningTargets: RunningConformanceTarget[] = []
  let executors: DifferentialTargetExecutor[] = []

  beforeAll(async () => {
    for (const target of TARGETS) {
      runningTargets.push(await startConformanceTarget(target))
    }
    executors = runningTargets.map(target => createLoopbackTargetExecutor(target))
  }, 60_000)

  afterAll(async () => {
    await Promise.allSettled(runningTargets.map(target => target.close()))
  })

  for (const seed of SEEDS) {
    it(`passes security, cleanup, and cross-runtime parity oracles for seed ${seed} (${STEP_COUNT} steps)`, async () => {
      const result = await runDifferentialFuzzSeed({
        seed,
        stepCount: STEP_COUNT,
        executors,
        setup: FUZZ_STATEFUL_SETUP,
      })

      if (!result.ok) {
        throw new Error(
          [
            `Differential fuzz seed ${seed} failed (${result.violations.length} violations, minimized to ${result.minimizedActions.length} steps):`,
            ...result.violations.map(v => `  - ${v}`),
            `Minimized TFTest IR v1 reproducer:\n${JSON.stringify(result.reproducerDocument, null, 2)}`,
          ].join('\n'),
        )
      }

      expect(result.ok).toBe(true)
    }, 30_000)
  }

  it('enforces identical rate-limit burst transitions (3x 200 -> 429) across active targets', async () => {
    const burstActions: FuzzAction[] = [
      { kind: 'http.rpc', method: 'pub.echo', origin: 'allowed', token: 'none', payloadTag: 'alpha' },
      { kind: 'http.rpc', method: 'pub.echo', origin: 'allowed', token: 'none', payloadTag: 'beta' },
      { kind: 'http.rpc', method: 'pub.echo', origin: 'allowed', token: 'none', payloadTag: 'gamma' },
      { kind: 'http.rpc', method: 'pub.echo', origin: 'allowed', token: 'none', payloadTag: 'alpha' },
    ]

    const result = await runDifferentialFuzzSeed({
      seed: 9001,
      executors,
      setup: FUZZ_RATE_LIMIT_SETUP,
      actions: burstActions,
    })

    if (!result.ok) {
      throw new Error(`Rate-limit burst failed:\n${result.violations.join('\n')}`)
    }

    for (const [targetName, traceResult] of result.resultsByTarget) {
      const statuses = traceResult.observations.map(obs =>
        obs.kind === 'http.rpc' ? obs.status : -1,
      )
      expect(statuses, targetName).toEqual([200, 200, 200, 429])
    }
  }, 30_000)
})
