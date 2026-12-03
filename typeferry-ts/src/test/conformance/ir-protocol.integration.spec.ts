/**
 * Shared `TFTest IR v1` protocol-scenario runner.
 *
 * Executes every `docs/conformance/specs/protocol/**\/*.ir.json` scenario
 * against each target listed in `TYPEFERRY_CONFORMANCE_TARGET` (`ts`, `py`,
 * `go`, or `all`, defaulting to `ts`) over real loopback HTTP and WebSocket
 * sockets. Never skips a requested target silently.
 */

import fs from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, it } from 'vitest'

import {
  type ProtocolScenarioDocument,
  ProtocolScenarioDocumentSchema,
} from './ir-schema'
import {
  type RunningConformanceTarget,
  executeProtocolScenario,
  resolveRequestedTargets,
  startConformanceTarget,
} from './wire-driver'

const PROTOCOL_SPECS_ROOT = path.resolve(
  import.meta.dirname,
  '../../../../docs/conformance/specs/protocol',
)

interface LoadedScenario {
  filePath: string
  relativePath: string
  document: ProtocolScenarioDocument
}

function loadProtocolScenarios(dir: string): LoadedScenario[] {
  if (!fs.existsSync(dir)) return []

  const results: LoadedScenario[] = []

  const walk = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name)

      if (entry.isDirectory()) {
        walk(full)
      } else if (entry.name.endsWith('.ir.json')) {
        const raw = JSON.parse(fs.readFileSync(full, 'utf8')) as unknown
        const parsed = ProtocolScenarioDocumentSchema.parse(raw)

        results.push({
          filePath: full,
          relativePath: path.relative(PROTOCOL_SPECS_ROOT, full),
          document: parsed,
        })
      }
    }
  }

  walk(dir)
  results.sort((a, b) => a.relativePath.localeCompare(b.relativePath))

  return results
}

const SCENARIOS = loadProtocolScenarios(PROTOCOL_SPECS_ROOT)
const TARGETS = resolveRequestedTargets()

const RESET_MUTATOR_SCENARIO: ProtocolScenarioDocument = {
  schemaVersion: 1,
  kind: 'protocol-scenario',
  id: 'driver.reset.mutate',
  title: 'Mutate cache, rate-limit, and room state before reset',
  protocolRefs: ['PROTOCOL.md#2'],
  requires: ['http', 'ws', 'cache', 'rooms'],
  setup: {
    serverOptions: { rateLimitMax: 1, rateLimitWindowMs: 60_000 },
    methods: [
      {
        name: 'cached_count',
        handler: { kind: 'increment_counter' },
        cache: true,
      },
    ],
    events: [{ name: 'reset.ev' }],
  },
  steps: [
    {
      op: 'http.rpc',
      method: 'cached_count',
      expectStatus: 200,
      expectDecoded: { type: 'result', method: 'cached_count', result: 1 },
    },
    {
      op: 'ws.connect',
      as: 'stale',
      expectFrame: { t: 'auth', authenticated: false },
    },
    {
      op: 'ws.send',
      client: 'stale',
      frame: {
        t: 'rpc',
        id: 'sub',
        method: 'rpc:on',
        params: { events: ['reset.ev'], channel: 'dirty' },
      },
    },
    {
      op: 'ws.expectFrame',
      client: 'stale',
      match: { t: 'rpc:res', id: 'sub', result: { 'reset.ev': true } },
    },
    {
      op: 'server.inspect',
      query: { kind: 'roomSize', channel: 'dirty', event: 'reset.ev' },
      match: { roomSize: 1 },
    },
  ],
}

const RESET_VERIFY_SCENARIO: ProtocolScenarioDocument = {
  schemaVersion: 1,
  kind: 'protocol-scenario',
  id: 'driver.reset.verify',
  title: 'Verify POST /__test/configure resets prior rooms, caches, and rate limits',
  protocolRefs: ['PROTOCOL.md#2'],
  requires: ['http', 'ws', 'cache', 'rooms'],
  setup: {
    serverOptions: { rateLimitMax: 1, rateLimitWindowMs: 60_000 },
    methods: [
      {
        name: 'cached_count',
        handler: { kind: 'increment_counter' },
        cache: true,
      },
    ],
    events: [{ name: 'reset.ev' }],
  },
  steps: [
    {
      op: 'server.inspect',
      query: { kind: 'roomSize', channel: 'dirty', event: 'reset.ev' },
      match: { roomSize: 0 },
    },
    {
      op: 'http.rpc',
      method: 'cached_count',
      expectStatus: 200,
      expectDecoded: { type: 'result', method: 'cached_count', result: 1 },
    },
  ],
}

for (const target of TARGETS) {
  describe(`TFTest IR v1 protocol scenarios [${target}]`, () => {
    let running: RunningConformanceTarget

    beforeAll(async () => {
      running = await startConformanceTarget(target)
    }, 60_000)

    afterAll(async () => {
      if (running) {
        await running.close()
      }
    })

    it('isolates state across consecutive POST /__test/configure calls', async () => {
      await executeProtocolScenario(
        running.controlBaseUrl,
        running.capabilities,
        RESET_MUTATOR_SCENARIO,
        'inline:reset-mutator',
      )
      await executeProtocolScenario(
        running.controlBaseUrl,
        running.capabilities,
        RESET_VERIFY_SCENARIO,
        'inline:reset-verify',
      )
    })

    for (const scenario of SCENARIOS) {
      const needsRedis = scenario.document.requires.includes('redis')
      const hasRedis = Boolean(
        process.env.REDIS_URL ?? process.env.TYPEFERRY_TEST_REDIS_URL,
      )
      const shouldSkipRedis = needsRedis && !hasRedis && process.env.CI !== 'true'
      const registerCase = shouldSkipRedis ? it.skip : it

      registerCase(`${scenario.document.id} (${scenario.relativePath})`, async () => {
        await executeProtocolScenario(
          running.controlBaseUrl,
          running.capabilities,
          scenario.document,
          scenario.relativePath,
        )
      })
    }
  })
}
