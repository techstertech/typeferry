import { describe, expect, it } from 'vitest'

import { ConnectionLostError, PublicError, isTransportError } from './errors'

describe('ConnectionLostError and isTransportError', () => {
  it('constructs ConnectionLostError with default message and transport marker', () => {
    const error = new ConnectionLostError()

    expect(error).toBeInstanceOf(Error)
    expect(error).toBeInstanceOf(ConnectionLostError)
    expect(error.name).toBe('ConnectionLostError')
    expect(error.message).toBe('Connection lost')
    expect(error.isTransportError).toBe(true)
    expect(isTransportError(error)).toBe(true)
  })

  it('preserves custom disconnect reason on ConnectionLostError', () => {
    const error = new ConnectionLostError('Socket retired')

    expect(error.message).toBe('Socket retired')
    expect(isTransportError(error)).toBe(true)
  })

  it('distinguishes structural transport errors from generic or application errors', () => {
    const structural = Object.assign(new Error('Network dropped'), {
      isTransportError: true,
    })

    expect(isTransportError(structural)).toBe(true)
    expect(isTransportError(new Error('Connection lost'))).toBe(false)
    expect(isTransportError(new PublicError('Connection lost'))).toBe(false)
    expect(isTransportError({ isTransportError: true })).toBe(false)
    expect(isTransportError('Connection lost')).toBe(false)
    expect(isTransportError(null)).toBe(false)
  })
})
