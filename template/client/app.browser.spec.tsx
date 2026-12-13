import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it } from 'typeferry/test'

import {
  type CreateMessageInput,
  type Message,
  MESSAGES_CHANGED_EVENT,
} from '@/common/messages'

const mocks = vi.hoisted(() => ({
  list: vi.fn<() => Promise<readonly Message[]>>(),
  create: vi.fn<(input: CreateMessageInput) => Promise<Message>>(),
  remoteEventHandler: undefined as (() => void) | undefined,
  remoteEventOptions: undefined as
    { active?: boolean; channel?: string; event: string } | undefined,
}))

vi.mock('typeferry/react', () => {
  const client = {
    context: { user: { _id: 'sample-user' } },
    rpc: { messages: { create: mocks.create, list: mocks.list } },
  }

  return {
    useAuth: () => ({ authenticated: true }),
    useClient: () => client,
    useConnectionState: () => ({ isOnline: true }),
    useRemoteEvent: (
      options: { active?: boolean; channel?: string; event: string },
      handler: () => void,
    ): boolean => {
      mocks.remoteEventOptions = options
      mocks.remoteEventHandler = handler
      return true
    },
  }
})

const firstMessage: Message = {
  id: 'message-1',
  text: 'Hello, TypeFerry!',
  createdAt: '2026-08-30T12:00:00.000Z',
}
const secondMessage: Message = {
  id: 'message-2',
  text: 'Updated remotely',
  createdAt: '2026-08-30T12:01:00.000Z',
}

describe('App', () => {
  beforeEach(() => {
    mocks.list.mockReset().mockResolvedValue([firstMessage])
    mocks.create.mockReset().mockResolvedValue(firstMessage)
    mocks.remoteEventHandler = undefined
    mocks.remoteEventOptions = undefined
  })

  it('refetches canonical state after an owner-scoped remote event', async () => {
    const { App } = await import('@/client/app')
    render(<App />)

    expect(
      await screen.findByRole('heading', { name: 'Real-time messages' }),
    ).toBeVisible()
    expect(await screen.findByText('Hello, TypeFerry!')).toBeVisible()
    expect(mocks.remoteEventOptions).toEqual({
      active: true,
      channel: 'sample-user',
      event: MESSAGES_CHANGED_EVENT,
    })

    mocks.list.mockResolvedValue([secondMessage, firstMessage])
    await act(async () => {
      mocks.remoteEventHandler?.()
    })

    await waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(2))
    expect(await screen.findByText('Updated remotely')).toBeVisible()
  })

  it('creates a message through the typed client', async () => {
    const { App } = await import('@/client/app')

    render(<App />)
    await screen.findByText(firstMessage.text)

    const input = screen.getByRole('textbox', { name: 'New message' })

    fireEvent.change(input, { target: { value: '  Hello!  ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))

    await waitFor(() => expect(input).toHaveValue(''))
    expect(mocks.create).toHaveBeenCalledWith({ text: 'Hello!' })
  })
})
