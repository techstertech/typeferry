import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  BrowserCiCompletionReporter,
  getBrowserTestExitCode,
} from './browser-ci-reporter'

describe('BrowserCiCompletionReporter', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('computes zero only for clean passed runs', () => {
    expect(getBrowserTestExitCode('passed', 0)).toBe(0)
    expect(getBrowserTestExitCode('passed', 1)).toBe(1)
    expect(getBrowserTestExitCode('failed', 0)).toBe(1)
    expect(getBrowserTestExitCode('interrupted', 0)).toBe(1)
  })

  it('schedules process exit after reporting completes', () => {
    vi.useFakeTimers()
    const exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as never)

    const reporter = new BrowserCiCompletionReporter()
    reporter.onTestRunEnd([], [], 'passed')

    expect(exitSpy).not.toHaveBeenCalled()
    vi.advanceTimersByTime(100)
    expect(exitSpy).toHaveBeenCalledWith(0)

    reporter.onTestRunEnd(
      [],
      [{ message: 'boom', name: 'Error', stack: '' }],
      'passed',
    )
    vi.advanceTimersByTime(100)
    expect(exitSpy).toHaveBeenCalledWith(1)
  })
})
