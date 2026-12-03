/**
 * Thin native in-process runner for Tier 2 TypeScript-only `TFTest IR v1`
 * `unit-table` specs under `docs/conformance/specs/unit-ts/`.
 */

import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

import { Matcher } from '../../minimongo/matcher'
import { modifyDocument } from '../../minimongo/modifier'
import { compileProjection } from '../../minimongo/projection'
import { Sorter } from '../../minimongo/sorter'
import type { CollationOptions } from '../../minimongo/types'

import { type UnitTableDocument, UnitTableDocumentSchema } from './ir-schema'

type MinimongoDoc = { _id: string; [key: string]: unknown }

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

        default:
          throw new Error(`Unsupported Tier 2 operation: ${document.operation}`)
      }
    })
  }
})
