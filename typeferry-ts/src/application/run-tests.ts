import { startVitest } from 'vitest/node'

import type { TestProjectName } from './cli-arguments'
import type { ResolvedApplicationConfig } from './config'
import { createTestConfig } from './test-config'

const SUFFIX_TO_PROJECT: readonly (readonly [RegExp, TestProjectName])[] = [
  [/\.browser\.spec\.[cm]?[jt]sx?$/iu, 'browser'],
  [/\.integration\.spec\.[cm]?[jt]sx?$/iu, 'integration'],
  [/\.unit\.spec\.[cm]?[jt]sx?$/iu, 'unit'],
]

/**
 * Infers a single Vitest project when explicit positional spec paths in
 * `testArguments` share a `.unit.spec.*`, `.integration.spec.*`, or
 * `.browser.spec.*` convention. Returns `undefined` when paths span multiple
 * projects or include non-file patterns.
 */
export function inferTestProjectFromArguments(
  testArguments: readonly string[],
): TestProjectName | undefined {
  let matchedProject: TestProjectName | undefined

  for (const argument of testArguments) {
    if (argument.startsWith('-')) continue

    const entry = SUFFIX_TO_PROJECT.find(([pattern]) => pattern.test(argument))
    if (entry === undefined) {
      return undefined
    }

    const project = entry[1]
    if (matchedProject !== undefined && matchedProject !== project) {
      return undefined
    }
    matchedProject = project
  }

  return matchedProject
}

export async function runTests(
  config: ResolvedApplicationConfig,
  project: TestProjectName | undefined,
  watch: boolean,
  testArguments: readonly string[],
): Promise<void> {
  prepareTestEnvironment()

  const resolvedProject = project ?? inferTestProjectFromArguments(testArguments)

  const vitest = await startVitest(
    'test',
    [...testArguments],
    {
      ...(resolvedProject === undefined ? {} : { project: [resolvedProject] }),
      root: config.root,
      run: !watch,
      watch,
    },
    createTestConfig(config),
  )

  if (!watch) await vitest.close()
}

export function prepareTestEnvironment(): void {
  if (!process.env['NODE_ENV']) process.env['NODE_ENV'] = 'test'
}
