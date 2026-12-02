import { describe, expect, it } from 'vitest'

import { EJSON } from './index'

const FUZZ_SEED = 0x5f3759df
const RANDOM_ITERATIONS = 250
const DEEP_NESTING_LIMIT = 96

function createSeededRandom(seed: number): () => number {
  let state = seed >>> 0

  return () => {
    state = (1664525 * state + 1013904223) >>> 0
    return state / 0x1_0000_0000
  }
}

function randomAdversarialString(next: () => number): string {
  const alphabet = [
    '{',
    '}',
    '[',
    ']',
    '"',
    ':',
    ',',
    '\\',
    '$',
    'd',
    'a',
    't',
    'e',
    'b',
    'r',
    '0',
    '9',
    '-',
    '\u0000',
    '__proto__',
    'constructor',
    'prototype',
    'toString',
    '$date',
    '$binary',
    '$regexp',
    '$InfNaN',
    '$escape',
    '$type',
  ]
  const length = 1 + Math.floor(next() * 24)
  let output = ''

  for (let i = 0; i < length; i += 1) {
    output += alphabet[Math.floor(next() * alphabet.length)]
  }

  return output
}

describe('EJSON deterministic parser fuzzing', () => {
  it('never pollutes Object.prototype or crashes unexpectedly on adversarial wire payloads', () => {
    const next = createSeededRandom(FUZZ_SEED)
    const adversarialInputs = [
      '{"__proto__":{"polluted":true}}',
      '{"constructor":{"prototype":{"polluted":true}}}',
      '{"toString":1,"valueOf":2,"hasOwnProperty":3}',
      '{"$date":"NaN"}',
      '{"$date":9999999999999999999999999}',
      '{"$binary":"!!!not-base64!!!"}',
      '{"$regexp":"[unterminated","flags":"gim"}',
      '{"$regexp":"abc","$flags":"zzzz"}',
      '{"$InfNaN":999}',
      '{"$type":"unknown-type","$value":123}',
      '{"$escape":{"__proto__":{"polluted":true}}}',
      `${'['.repeat(DEEP_NESTING_LIMIT)}1${']'.repeat(DEEP_NESTING_LIMIT)}`,
      `${'{"a":'.repeat(DEEP_NESTING_LIMIT)}1${'}'.repeat(DEEP_NESTING_LIMIT)}`,
    ]

    for (let i = 0; i < RANDOM_ITERATIONS; i += 1) {
      adversarialInputs.push(randomAdversarialString(next))
    }

    for (const payload of adversarialInputs) {
      try {
        EJSON.parse(payload)
      } catch (error) {
        expect(error).toBeInstanceOf(Error)
      }
    }

    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })

  it('round-trips procedurally generated mixed EJSON structures', () => {
    const next = createSeededRandom(FUZZ_SEED ^ 0x12345678)

    for (let i = 0; i < 60; i += 1) {
      const sample = {
        id: i,
        flag: next() > 0.5,
        text: `msg-${Math.floor(next() * 10_000)}`,
        when: new Date(Math.floor((next() - 0.5) * 1e12)),
        bytes: new Uint8Array([
          Math.floor(next() * 256),
          Math.floor(next() * 256),
          Math.floor(next() * 256),
        ]),
        special: i % 3 === 0 ? Number.NaN : i % 3 === 1 ? Number.POSITIVE_INFINITY : -0,
        nested: {
          toString: `safe-${i}`,
          items: [null, i, true],
        },
      }

      const encoded = EJSON.stringify(sample)
      const decoded = EJSON.parse(encoded)

      expect(EJSON.equals(decoded, sample)).toBe(true)
    }
  })
})
