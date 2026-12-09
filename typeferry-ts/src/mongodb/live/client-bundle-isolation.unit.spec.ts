import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'

import ts from 'typescript'
import { describe, expect, it } from 'vitest'

import { canonicalId } from './canonical-id'

const SRC_ROOT = path.resolve(import.meta.dirname, '../..')

function resolveModuleFile(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null

  const basePath = path.resolve(path.dirname(fromFile), specifier)
  const candidates = [
    basePath,
    `${basePath}.ts`,
    `${basePath}.tsx`,
    path.join(basePath, 'index.ts'),
    path.join(basePath, 'index.tsx'),
  ]

  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return candidate
    }
  }

  return null
}

function collectRuntimeSpecifiers(filePath: string): readonly string[] {
  const source = readFileSync(filePath, 'utf8')
  const sourceFile = ts.createSourceFile(
    filePath,
    source,
    ts.ScriptTarget.ES2023,
    true,
    filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  )
  const specifiers: string[] = []

  for (const statement of sourceFile.statements) {
    if (
      ts.isImportDeclaration(statement) &&
      ts.isStringLiteral(statement.moduleSpecifier)
    ) {
      const clause = statement.importClause
      if (clause?.isTypeOnly) continue

      if (
        clause?.namedBindings &&
        ts.isNamedImports(clause.namedBindings) &&
        !clause.name &&
        clause.namedBindings.elements.length > 0 &&
        clause.namedBindings.elements.every(element => element.isTypeOnly)
      ) {
        continue
      }

      specifiers.push(statement.moduleSpecifier.text)
      continue
    }

    if (
      ts.isExportDeclaration(statement) &&
      statement.moduleSpecifier &&
      ts.isStringLiteral(statement.moduleSpecifier)
    ) {
      if (statement.isTypeOnly) continue

      if (
        statement.exportClause &&
        ts.isNamedExports(statement.exportClause) &&
        statement.exportClause.elements.length > 0 &&
        statement.exportClause.elements.every(element => element.isTypeOnly)
      ) {
        continue
      }

      specifiers.push(statement.moduleSpecifier.text)
    }
  }

  return specifiers
}

function walkRuntimeGraph(entryRelativePath: string): {
  readonly files: ReadonlySet<string>
  readonly externalPackages: ReadonlySet<string>
} {
  const entryPath = path.join(SRC_ROOT, entryRelativePath)
  const visited = new Set<string>()
  const externalPackages = new Set<string>()
  const queue = [entryPath]

  while (queue.length > 0) {
    const current = queue.pop()
    if (!current || visited.has(current)) continue
    visited.add(current)

    for (const specifier of collectRuntimeSpecifiers(current)) {
      if (specifier.startsWith('.')) {
        const resolved = resolveModuleFile(current, specifier)
        if (resolved) queue.push(resolved)
      } else {
        externalPackages.add(specifier)
      }
    }
  }

  return { files: visited, externalPackages }
}

describe('mongodb live client bundle isolation', () => {
  it('keeps typeferry/react and live client free of mongodb and server modules', () => {
    const forbiddenFiles = new Set([
      path.join(SRC_ROOT, 'mongodb/live/observer.ts'),
      path.join(SRC_ROOT, 'mongodb/live/source.ts'),
    ])

    for (const entry of ['react/index.ts', 'mongodb/live/client.ts']) {
      const graph = walkRuntimeGraph(entry)

      expect(graph.externalPackages.has('mongodb')).toBe(false)
      for (const forbidden of forbiddenFiles) {
        expect(graph.files.has(forbidden)).toBe(false)
      }
    }
  })

  it('produces distinct canonical EJSON keys for MongoLiveId variants', () => {
    const stringKey = canonicalId('abc')
    const numberKey = canonicalId(42)
    const objectIdKey = canonicalId({ $objectId: '65f0a1b2c3d4e5f60718293a' })

    expect(stringKey).toBe('"abc"')
    expect(numberKey).toBe('42')
    expect(objectIdKey).toContain('$objectId')
    expect(new Set([stringKey, numberKey, objectIdKey]).size).toBe(3)
  })
})
