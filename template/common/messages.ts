/**
 * Both tabs use one demo account. A real app must get its channel from
 * the signed-in session. The server checks ownership for every subscription.
 */
export const SAMPLE_USER_ID = 'sample-user'

/** Event emitted to an owner's private channel after their messages change. */
export const MESSAGES_CHANGED_EVENT = 'messages:changed'

export interface Message {
  id: string
  text: string
  createdAt: string
}

export interface CreateMessageInput {
  text: string
}

export interface MessagesChangedEvent {
  messageId: string
  operation: 'created'
}
