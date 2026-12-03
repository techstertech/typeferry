/**
 * Positive, negative, and drift-guard unit tests for `TFTest IR v1` schema.
 */

import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

import {
  MAX_REPEAT_COUNT,
  MAX_SEQUENCE_COUNT,
  TFTestIrDocumentSchema,
  expandProceduralValue,
  generateIrJsonSchema,
} from './ir-schema'

const CONFORMANCE_ROOT = path.resolve(
  import.meta.dirname,
  '../../../../docs/conformance',
)
const SCHEMA_FILE = path.join(
  CONFORMANCE_ROOT,
  'schema/tftest-ir-v1.schema.json',
)
const SPECS_ROOT = path.join(CONFORMANCE_ROOT, 'specs')

function collectIrFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return []

  const results: string[] = []

  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)

    if (entry.isDirectory()) {
      results.push(...collectIrFiles(full))
    } else if (entry.name.endsWith('.ir.json')) {
      results.push(full)
    }
  }

  return results.sort()
}

describe('TFTest IR v1 schema', () => {
  it('matches the checked-in JSON Schema file byte-for-byte', () => {
    expect(fs.existsSync(SCHEMA_FILE)).toBe(true)

    const expected = `${JSON.stringify(generateIrJsonSchema(), null, 2)}\n`
    const actual = fs.readFileSync(SCHEMA_FILE, 'utf8')

    expect(actual).toBe(expected)
  })

  it('accepts valid protocol-scenario and unit-table documents', () => {
    const protocolSpec = {
      schemaVersion: 1,
      kind: 'protocol-scenario',
      id: 'ws.example.basic',
      title: 'Connect and call ping',
      protocolRefs: ['PROTOCOL.md#5'],
      requires: ['ws'],
      setup: {
        methods: [
          {
            name: 'ping',
            handler: { kind: 'const', value: 'pong' },
          },
        ],
      },
      steps: [
        {
          op: 'ws.connect',
          as: 'c1',
          expectFrame: { t: 'auth', authenticated: false },
        },
        {
          op: 'ws.send',
          client: 'c1',
          frame: { t: 'rpc', id: 'r1', method: 'ping' },
        },
        {
          op: 'ws.expectFrame',
          client: 'c1',
          match: { t: 'rpc:res', id: 'r1', result: 'pong' },
        },
      ],
    }

    const unitSpec = {
      schemaVersion: 1,
      kind: 'unit-table',
      id: 'room.name.utf8',
      title: 'Length-prefixed UTF-8 room naming',
      protocolRefs: ['PROTOCOL.md#8.1'],
      requires: ['room_name'],
      operation: 'room_name.format',
      cases: [
        {
          name: 'prevents delimiter collision',
          channel: 'user:42',
          event: 'alert',
          expected: 'typeferry:7:user:42:alert',
        },
      ],
    }

    expect(TFTestIrDocumentSchema.safeParse(protocolSpec).success).toBe(true)
    expect(TFTestIrDocumentSchema.safeParse(unitSpec).success).toBe(true)
  })

  it('rejects unknown fields, unknown operations, unknown handlers, and unbounded generators', () => {
    const baseValid = {
      schemaVersion: 1,
      kind: 'protocol-scenario',
      id: 'ws.invalid.test',
      title: 'Invalid test cases',
      protocolRefs: ['PROTOCOL.md#5'],
      requires: ['ws'],
      setup: {},
      steps: [{ op: 'ws.disconnect', client: 'c1' }],
    }

    expect(
      TFTestIrDocumentSchema.safeParse({
        ...baseValid,
        unexpectedKey: true,
      }).success,
    ).toBe(false)

    expect(
      TFTestIrDocumentSchema.safeParse({
        ...baseValid,
        schemaVersion: 2,
      }).success,
    ).toBe(false)

    expect(
      TFTestIrDocumentSchema.safeParse({
        ...baseValid,
        protocolRefs: [],
      }).success,
    ).toBe(false)

    expect(
      TFTestIrDocumentSchema.safeParse({
        ...baseValid,
        steps: [{ op: 'ws.madeUpOp', client: 'c1' }],
      }).success,
    ).toBe(false)

    expect(
      TFTestIrDocumentSchema.safeParse({
        ...baseValid,
        setup: {
          methods: [
            {
              name: 'bad',
              handler: { kind: 'arbitrary_js_eval', code: '1+1' },
            },
          ],
        },
      }).success,
    ).toBe(false)

    expect(
      TFTestIrDocumentSchema.safeParse({
        ...baseValid,
        steps: [
          {
            op: 'ws.sendRaw',
            client: 'c1',
            text: { $repeat: { char: 'x', count: MAX_REPEAT_COUNT + 1 } },
          },
        ],
      }).success,
    ).toBe(false)

    expect(
      TFTestIrDocumentSchema.safeParse({
        ...baseValid,
        setup: {
          bulkEvents: [
            {
              names: {
                $sequence: { prefix: 'e-', count: MAX_SEQUENCE_COUNT + 1 },
              },
            },
          ],
        },
      }).success,
    ).toBe(false)
  })

  it('expands bounded procedural helpers and variable references safely', () => {
    const expanded = expandProceduralValue(
      {
        payload: { $repeat: { char: 'a', count: 5 } },
        events: { $sequence: { prefix: 'ev-', start: 10, count: 3 } },
        nested: [{ id: { $var: 'clientId' } }],
      },
      { clientId: 'c-42' },
    )

    expect(expanded).toEqual({
      payload: 'aaaaa',
      events: ['ev-10', 'ev-11', 'ev-12'],
      nested: [{ id: 'c-42' }],
    })

    expect(() =>
      expandProceduralValue({ id: { $var: 'missingVar' } }, {}),
    ).toThrow('Undefined IR variable reference: missingVar')
  })

  it('validates every checked-in IR spec file and enforces unique ids', () => {
    const files = collectIrFiles(SPECS_ROOT)
    const seenIds = new Set<string>()

    for (const file of files) {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown
      const parsed = TFTestIrDocumentSchema.safeParse(raw)

      if (!parsed.success) {
        throw new Error(
          `Invalid IR spec ${path.relative(CONFORMANCE_ROOT, file)}: ${parsed.error.message}`,
        )
      }

      expect(seenIds.has(parsed.data.id)).toBe(false)
      seenIds.add(parsed.data.id)
    }
  })
})
