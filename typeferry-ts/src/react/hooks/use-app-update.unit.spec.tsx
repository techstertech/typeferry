// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { DEFAULT_SERVICE_WORKER_UPDATE_READY_EVENT } from '../../pwa'
import { useAppUpdate } from './use-app-update'

describe('useAppUpdate', () => {
  it('subscribes to update availability, dismissal, and applyUpdate actions', async () => {
    const activateAndReload = vi.fn(async () => {})
    const checkForUpdate = vi.fn(async () => ({
      available: true,
      versionKey: 'build-10',
    }))

    const { result, unmount } = renderHook(() =>
      useAppUpdate({
        checkServiceWorkerRegistration: false,
        checkForUpdate,
        activateAndReload,
      }),
    )

    await waitFor(() => {
      expect(result.current.updateAvailable).toBe(true)
    })
    expect(result.current.visible).toBe(true)
    expect(result.current.availableVersionKey).toBe('build-10')

    act(() => {
      result.current.dismiss()
    })
    expect(result.current.dismissed).toBe(true)
    expect(result.current.visible).toBe(false)

    await act(async () => {
      await result.current.applyUpdate()
    })
    expect(activateAndReload).toHaveBeenCalledTimes(1)

    act(() => {
      window.dispatchEvent(new Event(DEFAULT_SERVICE_WORKER_UPDATE_READY_EVENT))
    })
    expect(result.current.reason).toBe('service-worker')

    unmount()
  })
})
