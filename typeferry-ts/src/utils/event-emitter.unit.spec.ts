import { describe, expect, it, vi } from 'vitest'

import EventEmitter2 from './event-emitter'

describe('EventEmitter2', () => {
  it('collapses single listeners into _events entries and expands on demand', () => {
    const emitter = new EventEmitter2()
    const first = vi.fn()
    const second = vi.fn()

    emitter.on('ping', first)
    expect(emitter._events.ping).to.equal(first)

    emitter.on('ping', second)
    expect(emitter._events.ping).to.deep.equal([first, second])

    emitter.off('ping', second)
    expect(emitter._events.ping).to.equal(first)
  })

  it('removes once listeners when off receives the original callback', () => {
    const emitter = new EventEmitter2()
    const listener = vi.fn()

    emitter.once('ping', listener)
    emitter.off('ping', listener)
    emitter.emit('ping', 1)

    expect(listener).not.toHaveBeenCalled()
    expect(emitter.listenerCount('ping')).to.equal(0)
  })

  it('cleans waitFor listeners after resolve and timeout', async () => {
    const emitter = new EventEmitter2()

    const resolved = emitter.waitFor('ready', 100)
    expect(emitter.listenerCount('ready')).to.equal(1)

    emitter.emit('ready', 'ok')
    await expect(resolved).resolves.to.deep.equal(['ok'])
    expect(emitter.listenerCount('ready')).to.equal(0)

    const timedOut = emitter.waitFor('late', 10)
    expect(emitter.listenerCount('late')).to.equal(1)

    await expect(timedOut).rejects.toThrow('Timed out waiting for "late"')
    expect(emitter.listenerCount('late')).to.equal(0)
  })

  it('clears any-listeners on removeAllListeners to prevent leak accumulation', () => {
    const emitter = new EventEmitter2()
    const listener = vi.fn()

    emitter.onAny(listener)
    emitter.removeAllListeners()
    emitter.emit('ping', 1)

    expect(listener).not.toHaveBeenCalled()
  })

  it('dispatches specific and any listeners with stable snapshots', () => {
    const emitter = new EventEmitter2()
    const events: string[] = []

    emitter.on('ping', () => {
      events.push('specific')
      emitter.off('ping', second)
    })
    const second = () => {
      events.push('second')
    }
    emitter.on('ping', second)
    emitter.onAny(event => {
      events.push(`any:${event}`)
    })

    emitter.emit('ping')

    expect(events).to.deep.equal(['specific', 'second', 'any:ping'])
  })

  it('ignores inherited Object.prototype properties when emitting unregistered event names', () => {
    const emitter = new EventEmitter2()
    const prototypeKeys = [
      'toString',
      'valueOf',
      'constructor',
      'hasOwnProperty',
      '__proto__',
    ]

    for (const key of prototypeKeys) {
      expect(emitter.listenerCount(key)).to.equal(0)
      expect(emitter.emit(key, 'payload')).to.equal(false)
    }

    emitter.removeAllListeners()

    for (const key of prototypeKeys) {
      expect(emitter.listenerCount(key)).to.equal(0)
      expect(emitter.emit(key, 'payload')).to.equal(false)
    }
  })

  it('registers, emits, and removes explicit listeners for prototype property names safely', () => {
    const emitter = new EventEmitter2()
    const keys = ['toString', 'constructor', '__proto__']

    for (const key of keys) {
      const listener = vi.fn()

      emitter.on(key, listener)
      expect(emitter.listenerCount(key)).to.equal(1)
      expect(emitter.emit(key, 'value')).to.equal(true)
      expect(listener).toHaveBeenCalledTimes(1)
      expect(listener).toHaveBeenCalledWith('value')

      emitter.off(key, listener)
      expect(emitter.listenerCount(key)).to.equal(0)
      expect(emitter.emit(key, 'after')).to.equal(false)
      expect(listener).toHaveBeenCalledTimes(1)
    }

    expect(Object.getPrototypeOf(emitter._events)).to.equal(null)
  })

  it('tracks anyListenerCount accurately and handles single/multi/zero listener fast paths', () => {
    const emitter = new EventEmitter2()
    const anyA = vi.fn()
    const anyB = vi.fn()

    expect(emitter.anyListenerCount).to.equal(0)
    expect(emitter.emit('empty', 1)).to.equal(false)

    const single = vi.fn()
    emitter.on('single', single)
    expect(emitter.emit('single', 42)).to.equal(true)
    expect(single).toHaveBeenCalledWith(42)

    emitter.onAny(anyA)
    expect(emitter.anyListenerCount).to.equal(1)
    expect(emitter.emit('no-specific', 'x')).to.equal(true)
    expect(anyA).toHaveBeenCalledWith('no-specific', 'x')

    emitter.onAny(anyB)
    expect(emitter.anyListenerCount).to.equal(2)
    emitter.emit('single', 99)
    expect(anyA).toHaveBeenCalledWith('single', 99)
    expect(anyB).toHaveBeenCalledWith('single', 99)

    emitter.offAny(anyA)
    expect(emitter.anyListenerCount).to.equal(1)

    emitter.removeAllListeners()
    expect(emitter.anyListenerCount).to.equal(0)
  })
})
