import { afterEach, describe, expect, it, vi } from 'vitest'

import { WorkDrainRegistry } from './work-drain-registry'

describe('WorkDrainRegistry', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('tracks active registrations and resolves waitForCompletion once emptied', async () => {
    const registry = new WorkDrainRegistry()
    expect(await registry.waitForCompletion(50)).toBe(true)

    const releaseFirst = registry.register({
      id: 'job-1',
      label: 'task-one',
      meta: { kind: 'test' },
    })
    const releaseSecond = registry.register({ label: 'task-two' })

    expect(registry.getActiveCount()).toBe(2)
    expect(registry.size).toBe(2)
    expect(registry.findById('job-1')?.label).toBe('task-one')
    expect(registry.listActive()).toHaveLength(2)

    let drained = false
    const waitPromise = registry.waitForCompletion(1_000).then((result) => {
      drained = result
      return result
    })

    releaseFirst()
    releaseFirst()
    expect(registry.getActiveCount()).toBe(1)
    await Promise.resolve()
    expect(drained).toBe(false)

    releaseSecond()
    await expect(waitPromise).resolves.toBe(true)
    expect(registry.getActiveCount()).toBe(0)
  })

  it('tracks promise fulfillment and rejection via track()', async () => {
    const registry = new WorkDrainRegistry()

    await expect(
      registry.track(Promise.resolve('ok'), 'resolve-job'),
    ).resolves.toBe('ok')
    expect(registry.getActiveCount()).toBe(0)

    await expect(
      registry.track(Promise.reject(new Error('boom')), { label: 'fail-job' }),
    ).rejects.toThrow('boom')
    expect(registry.getActiveCount()).toBe(0)
  })

  it('returns false on drain timeout and aborts registered controllers via abortAll()', async () => {
    vi.useFakeTimers()
    const registry = new WorkDrainRegistry()
    const controller = new AbortController()

    registry.register({
      label: 'slow-work',
      abortController: controller,
    })

    const waitPromise = registry.waitForCompletion(100)
    await vi.advanceTimersByTimeAsync(100)

    await expect(waitPromise).resolves.toBe(false)
    expect(controller.signal.aborted).toBe(false)

    registry.abortAll()
    expect(controller.signal.aborted).toBe(true)

    registry.clear()
    expect(registry.getActiveCount()).toBe(0)
  })
})
