/**
 * Thin native in-process runner for Tier 2 TypeScript-only `TFTest IR v1`
 * `unit-table` specs under `docs/conformance/specs/unit-ts/`.
 */

import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

import { resolveBackendOrigins } from '../../client/backend-origin'
import { ContextManager } from '../../client/context-manager'
import { EJSON } from '../../ejson'
import { Matcher } from '../../minimongo/matcher'
import { modifyDocument } from '../../minimongo/modifier'
import { compileProjection } from '../../minimongo/projection'
import { Sorter } from '../../minimongo/sorter'
import type { CollationOptions } from '../../minimongo/types'
import {
  applyMongoLiveWindowSplice,
  createMongoLiveWindowSplice,
  normalizeMongoLiveWindow,
} from '../../mongodb/live/window'
import { ClientEvents } from '../../utils'

import { type UnitTableDocument, UnitTableDocumentSchema } from './ir-schema'

type MinimongoDoc = { _id: string; [key: string]: unknown }

function createMemoryStorage(initial?: Record<string, unknown>): Storage {
  const store = new Map<string, string>()

  if (initial !== undefined) {
    store.set('context', EJSON.stringify(initial))
  }

  return {
    get length() {
      return store.size
    },
    clear() {
      store.clear()
    },
    getItem(key: string) {
      return store.get(key) ?? null
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null
    },
    removeItem(key: string) {
      store.delete(key)
    },
    setItem(key: string, value: string) {
      store.set(key, value)
    },
  }
}

const TIER2_SPECS_ROOT = path.resolve(
  import.meta.dirname,
  '../../../../docs/conformance/specs/unit-ts',
)

function loadTier2Tables(dir: string): Array<{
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
          relativePath: path.relative(TIER2_SPECS_ROOT, full),
          document: parsed,
        })
      }
    }
  }

  walk(dir)
  results.sort((a, b) => a.relativePath.localeCompare(b.relativePath))

  return results
}

describe('TFTest IR v1 Tier 2 unit tables [ts]', () => {
  const tables = loadTier2Tables(TIER2_SPECS_ROOT)

  it('discovers Tier 2 TypeScript unit-table IR files', () => {
    expect(tables.length).toBeGreaterThan(0)
  })

  for (const { relativePath, document } of tables) {
    describe(`${document.id} (${relativePath})`, () => {
      switch (document.operation) {
        case 'minimongo.matcher':
          for (const testCase of document.cases) {
            it(testCase.name, () => {
              if (testCase.expectErrorContains !== undefined) {
                expect(() => new Matcher(testCase.selector as never)).toThrow(
                  testCase.expectErrorContains,
                )
                return
              }

              const matcher = new Matcher<MinimongoDoc>(
                testCase.selector as never,
              )
              const result = matcher.documentMatches(
                testCase.document as MinimongoDoc,
              )

              expect(result.result).toBe(testCase.expectMatch)

              if (testCase.expectArrayIndices !== undefined) {
                expect(result.arrayIndices).toEqual(testCase.expectArrayIndices)
              }
            })
          }
          break

        case 'minimongo.sorter':
          for (const testCase of document.cases) {
            it(testCase.name, () => {
              const collation: CollationOptions | undefined =
                testCase.collation === undefined
                  ? undefined
                  : {
                      locale: testCase.collation.locale,
                      ...(testCase.collation.strength === undefined
                        ? {}
                        : {
                            strength: testCase.collation.strength as
                              | 1
                              | 2
                              | 3
                              | 4
                              | 5,
                          }),
                    }
              const sorter = new Sorter<MinimongoDoc>(
                testCase.spec as never,
                collation,
              )
              const comparator = sorter.getComparator()
              const sorted = [...testCase.documents]
                .sort(comparator as never)
                .map(doc => String(doc._id))

              expect(sorted).toEqual(testCase.expectedIds)
            })
          }
          break

        case 'minimongo.projection':
          for (const testCase of document.cases) {
            it(testCase.name, () => {
              if (testCase.expectErrorContains !== undefined) {
                expect(() =>
                  compileProjection(testCase.fields as never),
                ).toThrow(testCase.expectErrorContains)
                return
              }

              const project = compileProjection<MinimongoDoc>(
                testCase.fields as never,
              )

              expect(project(testCase.document as MinimongoDoc)).toEqual(
                testCase.expected,
              )
            })
          }
          break

        case 'minimongo.modifier':
          for (const testCase of document.cases) {
            it(testCase.name, () => {
              const target = structuredClone(testCase.document) as MinimongoDoc
              const options =
                testCase.arrayIndices === undefined
                  ? undefined
                  : { arrayIndices: testCase.arrayIndices }

              if (testCase.expectErrorContains !== undefined) {
                expect(() =>
                  modifyDocument(target, testCase.modifier as never, options),
                ).toThrow(testCase.expectErrorContains)
                return
              }

              modifyDocument(target, testCase.modifier as never, options)
              expect(target).toEqual(testCase.expected)
            })
          }
          break

        case 'mongodb.live_window':
          for (const testCase of document.cases) {
            it(testCase.name, () => {
              if (testCase.mode === 'normalize') {
                if (testCase.expectErrorContains !== undefined) {
                  expect(() =>
                    normalizeMongoLiveWindow(
                      testCase.window as never,
                      testCase.maxDocuments,
                      testCase.maxSkip,
                    ),
                  ).toThrow(testCase.expectErrorContains)
                  return
                }

                expect(
                  normalizeMongoLiveWindow(
                    testCase.window as never,
                    testCase.maxDocuments,
                    testCase.maxSkip,
                  ),
                ).toEqual(testCase.expected)
                return
              }

              const previous = testCase.previous as MinimongoDoc[]
              const current = testCase.current as MinimongoDoc[]
              const splice = createMongoLiveWindowSplice(previous, current)

              expect(splice).toEqual(testCase.expectedSplice)

              if (splice !== null) {
                expect(applyMongoLiveWindowSplice(previous, splice)).toEqual(
                  current,
                )
              }
            })
          }
          break

        case 'client.backend_origin':
          for (const testCase of document.cases) {
            it(testCase.name, () => {
              const input = {
                httpOrigin: testCase.httpOrigin,
                ...(testCase.webSocketOrigin === undefined
                  ? {}
                  : { webSocketOrigin: testCase.webSocketOrigin }),
              }

              if (testCase.expectErrorContains !== undefined) {
                expect(() => resolveBackendOrigins(input)).toThrow(
                  testCase.expectErrorContains,
                )
                return
              }

              expect(resolveBackendOrigins(input)).toEqual(testCase.expected)
            })
          }
          break

        case 'client.context_transitions':
          for (const testCase of document.cases) {
            it(testCase.name, () => {
              const storage = createMemoryStorage(testCase.initialStorage)
              const manager = new ContextManager(storage)
              let changeEvents = 0

              manager.on(ClientEvents.CONTEXT_CHANGED, () => {
                changeEvents += 1
              })

              for (const step of testCase.actions) {
                switch (step.action) {
                  case 'set':
                    manager.setContext(step.value)
                    break
                  case 'update':
                    manager.updateContext(step.value)
                    break
                  case 'load':
                    manager.loadContext()
                    break
                  case 'clear':
                    manager.clearContext()
                    break
                }
              }

              expect(manager.context).toEqual(testCase.expectedContext)
              const rawStored = storage.getItem('context')
              const parsedStored =
                rawStored === null ? null : EJSON.parse(rawStored)

              expect(parsedStored).toEqual(testCase.expectedStoredContext)
              expect(changeEvents).toBe(testCase.expectedChangeEvents)
            })
          }
          break

        default:
          throw new Error(`Unsupported Tier 2 operation: ${document.operation}`)
      }
    })
  }
})
