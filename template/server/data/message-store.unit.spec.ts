import { afterEach, describe, expect, it } from 'typeferry/test'

import {
  getMessageStore,
  InMemoryMessageStore,
  type MessageStore,
  resetMessageStore,
  setMessageStore,
} from '@/server/data/message-store'

describe('InMemoryMessageStore', () => {
  it('isolates messages by owner and sorts newest first', async () => {
    const store = new InMemoryMessageStore()
    const earlier = new Date('2026-08-30T12:00:00.000Z')
    const later = new Date('2026-08-30T12:05:00.000Z')

    await store.create({
      ownerId: 'owner-a',
      text: 'Older',
      createdAt: earlier,
    })
    await store.create({
      ownerId: 'owner-b',
      text: 'Private',
      createdAt: later,
    })
    await store.create({
      ownerId: 'owner-a',
      text: 'Newer',
      createdAt: later,
    })

    const ownerAMessages = await store.listByOwner('owner-a')

    expect(ownerAMessages.map(message => message.text)).toEqual([
      'Newer',
      'Older',
    ])
    expect(ownerAMessages.every(message => message.ownerId === 'owner-a')).toBe(
      true,
    )
  })

  it('defensively copies createdAt dates on write and read', async () => {
    const store = new InMemoryMessageStore()
    const inputDate = new Date('2026-08-30T12:00:00.000Z')
    const created = await store.create({
      ownerId: 'owner-a',
      text: 'Immutable timestamp',
      createdAt: inputDate,
    })

    inputDate.setUTCFullYear(2000)
    created.createdAt.setUTCFullYear(2001)

    const listed = await store.listByOwner('owner-a')

    expect(listed).toHaveLength(1)
    expect(listed[0]?.createdAt.toISOString()).toBe('2026-08-30T12:00:00.000Z')
  })

  it('reports healthy and clears stored messages', async () => {
    const store = new InMemoryMessageStore()
    await store.create({
      ownerId: 'owner-a',
      text: 'Temporary',
      createdAt: new Date('2026-08-30T12:00:00.000Z'),
    })

    expect(await store.checkHealth()).toBe(true)

    await store.clear()

    expect(await store.listByOwner('owner-a')).toEqual([])
  })
})

describe('message store seam', () => {
  afterEach(() => {
    resetMessageStore()
  })

  it('supports replacing and resetting the active store', async () => {
    const customStore: MessageStore = {
      listByOwner: () => Promise.resolve([]),
      create: input =>
        Promise.resolve({
          id: 'custom-id',
          ownerId: input.ownerId,
          text: input.text,
          createdAt: new Date(input.createdAt.getTime()),
        }),
      checkHealth: () => Promise.resolve(false),
      clear: () => Promise.resolve(),
    }

    setMessageStore(customStore)
    expect(getMessageStore()).toBe(customStore)
    expect(await getMessageStore().checkHealth()).toBe(false)

    resetMessageStore()
    expect(getMessageStore()).not.toBe(customStore)
    expect(await getMessageStore().checkHealth()).toBe(true)
  })
})
