import type { Reporter, TestRunEndReason } from 'vitest/reporters'

const FORCED_EXIT_DELAY_MS = 100

/**
 * Maps Vitest's run-end outcome and unhandled error count to a deterministic
 * process exit code for CI completion handling.
 */
export function getBrowserTestExitCode(
  reason: TestRunEndReason,
  unhandledErrorCount: number,
): number {
  return reason === 'passed' && unhandledErrorCount === 0 ? 0 : 1
}

/**
 * Forces process termination shortly after Vitest finishes reporting in CI so
 * lingering Playwright browser handles cannot hang the test runner step.
 */
export class BrowserCiCompletionReporter implements Reporter {
  onTestRunEnd(
    _testModules: Parameters<NonNullable<Reporter['onTestRunEnd']>>[0],
    unhandledErrors: Parameters<NonNullable<Reporter['onTestRunEnd']>>[1],
    reason: TestRunEndReason,
  ): void {
    const exitCode = getBrowserTestExitCode(reason, unhandledErrors.length)
    setTimeout(() => {
      process.exit(exitCode)
    }, FORCED_EXIT_DELAY_MS)
  }
}

export default BrowserCiCompletionReporter
