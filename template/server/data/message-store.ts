import { randomUUID } from 'node:crypto'

export interface StoredMessage {
  readonly id: string
  readonly ownerId: string
  readonly text: string
  readonly createdAt: Date
}

export interface CreateStoredMessageInput {
  readonly ownerId: string
  readonly text: string
  readonly createdAt: Date
}

/**
 * Persistence seam for message records.
 *
 * The template ships an in-memory implementation so local development,
 * tests, and starter containers run without external database setup.
 * Replace this seam with your chosen database adapter before production.
 */
export interface MessageStore {
  listByOwner(ownerId: string): Promise<readonly StoredMessage[]>
  create(input: CreateStoredMessageInput): Promise<StoredMessage>
  checkHealth(): Promise<boolean>
  clear(): Promise<void>
}

function cloneStoredMessage(message: StoredMessage): StoredMessage {
  return {
    id: message.id,
    ownerId: message.ownerId,
    text: message.text,
    createdAt: new Date(message.createdAt.getTime()),
  }
}

/**
 * Ephemeral process-local message store for template development and tests.
 */
export class InMemoryMessageStore implements MessageStore {
  private readonly messages: StoredMessage[] = []

  listByOwner(ownerId: string): Promise<readonly StoredMessage[]> {
    const owned = this.messages
      .filter(message => message.ownerId === ownerId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .map(cloneStoredMessage)

    return Promise.resolve(owned)
  }

  create(input: CreateStoredMessageInput): Promise<StoredMessage> {
    const stored: StoredMessage = {
      id: randomUUID(),
      ownerId: input.ownerId,
      text: input.text,
      createdAt: new Date(input.createdAt.getTime()),
    }

    this.messages.push(stored)
    return Promise.resolve(cloneStoredMessage(stored))
  }

  checkHealth(): Promise<boolean> {
    return Promise.resolve(true)
  }

  clear(): Promise<void> {
    this.messages.length = 0
    return Promise.resolve()
  }
}

let activeStore: MessageStore = new InMemoryMessageStore()

/** Returns the active process-wide message store. */
export function getMessageStore(): MessageStore {
  return activeStore
}

/** Replaces the active process-wide message store with a custom adapter. */
export function setMessageStore(store: MessageStore): void {
  activeStore = store
}

/** Restores the active process-wide message store to a fresh in-memory store. */
export function resetMessageStore(): void {
  activeStore = new InMemoryMessageStore()
}
