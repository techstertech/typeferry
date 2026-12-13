import { act, cleanup, render } from '@testing-library/react'
import { type JSX } from 'react'
import { afterEach, describe, expect, it } from 'vitest'

import { createOfflineAccessStore } from '../../offline'
import { useOfflineAccessProfile } from './use-offline-access-profile'

describe('useOfflineAccessProfile in Chromium', () => {
  const store = createOfflineAccessStore({
    profileKey: 'test:offline-profile',
    tombstoneKey: 'test:offline-tombstones',
    changedEventName: 'test:offline-changed',
  })

  afterEach(() => {
    window.localStorage.removeItem(store.profileKey)
    window.localStorage.removeItem(store.tombstoneKey)
    cleanup()
  })

  it('reactively updates across grant and revoke transitions', async () => {
    function ProfileView(): JSX.Element {
      const profile = useOfflineAccessProfile(store)
      return (
        <span data-testid='profile'>{profile?.userId ?? 'signed-out'}</span>
      )
    }

    const { getByTestId } = render(<ProfileView />)
    expect(getByTestId('profile').textContent).toBe('signed-out')

    await act(async () => {
      store.grantProfile({
        userId: 'reader-99',
        name: 'Grace Hopper',
        email: 'grace@example.test',
      })
    })
    expect(getByTestId('profile').textContent).toBe('reader-99')

    await act(async () => {
      store.revokeProfile()
    })
    expect(getByTestId('profile').textContent).toBe('signed-out')
  })
})
