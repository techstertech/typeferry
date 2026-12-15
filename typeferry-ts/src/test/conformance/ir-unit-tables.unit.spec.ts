/**
 * Thin native in-process runner for `TFTest IR v1` `unit-table` specs in
 * `typeferry-ts`.
 */

import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

import {
  getRefreshTokenFromRequest,
  parseDeviceInfo,
  setRefreshTokenCookie,
  signAccessToken,
  verifyAccessToken,
} from '../../auth/server'
import { EJSON } from '../../ejson'
import { getRoomName } from '../../server/methods'
import {
  buildRedisEnvelope,
  formatRedisSigningInput,
  normalizeRedisUrl,
  parseRedisEnvelope,
  signRedisEnvelope,
} from '../../server/transports/redis-transport'
import { Presentation, RedisListeners } from '../../utils'

import { registerCustomTypes, rehydrate } from './harness'
import { type UnitTableDocument, UnitTableDocumentSchema } from './ir-schema'

const UNIT_SPECS_ROOT = path.resolve(
  import.meta.dirname,
  '../../../../docs/conformance/specs/unit',
)

function loadUnitTables(dir: string): Array<{
  relativePath: string
  document: UnitTableDocument
}> {
  if (!fs.existsSync(dir)) return []

  const results: Array<{ relativePath: string; document: UnitTableDocument }> = []

  const walk = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name)

      if (entry.isDirectory()) {
        walk(full)
      } else if (entry.name.endsWith('.ir.json')) {
        const raw = JSON.parse(fs.readFileSync(full, 'utf8')) as unknown
        const parsed = UnitTableDocumentSchema.parse(raw)

        results.push({
          relativePath: path.relative(UNIT_SPECS_ROOT, full),
          document: parsed,
        })
      }
    }
  }

  walk(dir)
  results.sort((a, b) => a.relativePath.localeCompare(b.relativePath))

  return results
}

describe('TFTest IR v1 unit tables [ts]', () => {
  const tables = loadUnitTables(UNIT_SPECS_ROOT)

  it('discovers unit-table IR files', () => {
    expect(tables.length).toBeGreaterThan(0)
  })

  for (const { relativePath, document } of tables) {
    describe(`${document.id} (${relativePath})`, () => {
      switch (document.operation) {
        case 'ejson.roundtrip':
          for (const testCase of document.cases) {
            it(testCase.name, () => {
              registerCustomTypes(testCase.customTypes ?? [])
              const value = rehydrate(testCase.value)
              const canonical = testCase.canonical === true

              expect(EJSON.stringify(value, { canonical })).toEqual(
                testCase.encoded,
              )

              const decoded = EJSON.parse(testCase.encoded)

              expect(EJSON.stringify(decoded, { canonical })).toEqual(
                testCase.encoded,
              )
            })
          }
          break

        case 'ejson.parse_error':
          for (const testCase of document.cases) {
            it(testCase.name, () => {
              expect(() => EJSON.parse(testCase.encoded)).toThrow()
            })
          }
          break

        case 'redis.publish':
          for (const testCase of document.cases) {
            it(testCase.name, () => {
              const encoded = buildRedisEnvelope(
                testCase.event,
                testCase.channel,
                testCase.message,
                testCase.excludeUuid,
                testCase.signingSecret,
              )

              expect(RedisListeners.EVENTS).toBe(testCase.expectedRedisChannel)
              expect(Presentation.decode<unknown>(encoded)).toEqual(
                testCase.expectedPayloadDecoded,
              )
            })
          }
          break

        case 'redis.parse':
          for (const testCase of document.cases) {
            it(testCase.name, () => {
              const parsed = parseRedisEnvelope(
                testCase.raw,
                testCase.signingSecret,
              )

              if (!testCase.expectValid) {
                expect(parsed).toBeNull()
                return
              }

              expect(parsed).not.toBeNull()
              expect({
                channel: parsed!.channel,
                event: parsed!.event,
                message: parsed!.message,
                excludeUuid: parsed!.excludeUuid ?? null,
              }).toEqual(testCase.expected)
            })
          }
          break

        case 'redis.signing_input':
          for (const testCase of document.cases) {
            it(testCase.name, () => {
              const signingInput = formatRedisSigningInput(
                testCase.event,
                testCase.channel,
                testCase.message,
                testCase.excludeUuid,
              )

              expect(signingInput).toBe(testCase.expectedInput)

              if (
                testCase.signingSecret !== undefined &&
                testCase.expectedSig !== undefined
              ) {
                const sig = signRedisEnvelope(
                  testCase.event,
                  testCase.channel,
                  testCase.message,
                  testCase.excludeUuid,
                  testCase.signingSecret,
                )

                expect(sig).toBe(testCase.expectedSig)
              }
            })
          }
          break

        case 'redis.normalize_url':
          for (const testCase of document.cases) {
            it(testCase.name, () => {
              expect(normalizeRedisUrl(testCase.input)).toBe(testCase.expected)
            })
          }
          break

        case 'room_name.format':
          for (const testCase of document.cases) {
            it(testCase.name, () => {
              expect(getRoomName(testCase.channel, testCase.event)).toBe(
                testCase.expected,
              )
            })
          }
          break

        case 'auth.cookie_extract':
          for (const testCase of document.cases) {
            it(testCase.name, () => {
              const extracted = getRefreshTokenFromRequest(
                { headers: { cookie: testCase.header } },
                testCase.cookieName,
              )

              expect(extracted ?? null).toBe(testCase.expected)
            })
          }
          break

        case 'auth.cookie_format':
          for (const testCase of document.cases) {
            it(testCase.name, () => {
              const headers = new Map<string, string>()

              setRefreshTokenCookie(
                {
                  setHeader(name: string, value: string) {
                    headers.set(name, value)
                  },
                },
                testCase.token,
                {
                  name: testCase.cookieName,
                  maxAgeDays: testCase.maxAgeDays,
                  secure: testCase.secure,
                  sameSite: testCase.sameSite,
                  path: testCase.path,
                },
              )

              expect(headers.get('Set-Cookie')).toBe(testCase.expected)
            })
          }
          break

        case 'auth.device_info':
          for (const testCase of document.cases) {
            it(testCase.name, () => {
              const info = parseDeviceInfo({
                headers: { 'user-agent': testCase.userAgent },
              })

              expect(info.deviceType).toBe(testCase.expectedDeviceType)

              if (testCase.expectedBrowserContains !== undefined) {
                expect(info.browser ?? '').toContain(
                  testCase.expectedBrowserContains,
                )
              }

              if (testCase.expectedOsContains !== undefined) {
                expect(info.os ?? '').toContain(testCase.expectedOsContains)
              }
            })
          }
          break

        case 'auth.jwt_roundtrip':
          for (const testCase of document.cases) {
            it(testCase.name, () => {
              const nowSec = Math.floor(Date.now() / 1000)
              let token = signAccessToken(
                {
                  userId: testCase.userId,
                  sessionId: testCase.sessionId,
                  iat: nowSec + testCase.iatOffsetSec,
                  exp: nowSec + testCase.expOffsetSec,
                },
                {
                  secret: testCase.signSecret,
                  algorithm: testCase.signAlg,
                  accessTokenExpiryMinutes: testCase.accessTokenExpiryMinutes,
                },
              )

              if (testCase.tamperPayload) {
                const [h, p, s] = token.split('.')
                const flipped = (p![0] === 'a' ? 'b' : 'a') + p!.slice(1)
                token = `${h}.${flipped}.${s}`
              }

              if (testCase.prefixBearer) {
                token = `Bearer ${token}`
              }

              const verified = verifyAccessToken(token, {
                secret: testCase.verifySecret,
                algorithm: testCase.verifyAlg,
                accessTokenExpiryMinutes: testCase.accessTokenExpiryMinutes,
              })

              if (!testCase.expectValid) {
                expect(verified).toBeNull()
                return
              }

              expect(verified).not.toBeNull()
              expect(verified!.userId).toBe(testCase.userId)
              expect(verified!.sessionId).toBe(testCase.sessionId)
            })
          }
          break
      }
    })
  }
})
