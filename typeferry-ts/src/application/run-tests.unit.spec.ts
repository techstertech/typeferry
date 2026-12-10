import { afterEach, describe, expect, it, vi } from 'vitest'

import { inferTestProjectFromArguments, prepareTestEnvironment } from './run-tests'

describe('application test environment', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('uses the conventional test environment when none is configured', () => {
    vi.stubEnv('NODE_ENV', '')

    prepareTestEnvironment()

    expect(process.env['NODE_ENV']).toBe('test')
  })

  it('preserves an explicitly configured environment', () => {
    vi.stubEnv('NODE_ENV', 'custom-test')

    prepareTestEnvironment()

    expect(process.env['NODE_ENV']).toBe('custom-test')
  })

  it('infers a single Vitest project from homogeneous spec suffixes', () => {
    expect(inferTestProjectFromArguments(['server/a.unit.spec.ts'])).toBe('unit')
    expect(
      inferTestProjectFromArguments([
        'server/a.integration.spec.ts',
        '--bail=1',
      ]),
    ).toBe('integration')
    expect(
      inferTestProjectFromArguments(['client/a.browser.spec.tsx']),
    ).toBe('browser')
    expect(
      inferTestProjectFromArguments([
        'server/a.unit.spec.ts',
        'server/b.integration.spec.ts',
      ]),
    ).toBeUndefined()
    expect(inferTestProjectFromArguments(['test/config/'])).toBeUndefined()
    expect(inferTestProjectFromArguments([])).toBeUndefined()
  })
})
