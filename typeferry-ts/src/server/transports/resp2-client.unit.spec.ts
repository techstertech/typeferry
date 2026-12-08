import net from 'node:net'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  createResp2RedisClient,
  encodeResp2Command,
  normalizeRedisUrl,
  Resp2Parser,
  Resp2ServerError,
} from './resp2-client'

const activeServers: net.Server[] = []

afterEach(async () => {
  await Promise.all(
    activeServers
      .splice(0)
      .map(
        server =>
          new Promise<void>(resolve => {
            server.close(() => resolve())
          }),
      ),
  )
})

function encodeBulk(value: string): Buffer {
  const bytes = Buffer.from(value, 'utf8')
  return Buffer.concat([
    Buffer.from(`$${bytes.length}\r\n`, 'ascii'),
    bytes,
    Buffer.from('\r\n', 'ascii'),
  ])
}

function encodeArray(items: readonly Buffer[]): Buffer {
  return Buffer.concat([
    Buffer.from(`*${items.length}\r\n`, 'ascii'),
    ...items,
  ])
}

async function startFakeResp2Server(): Promise<{
  port: number
  commands: string[][]
  sockets: Set<net.Socket>
}> {
  const commands: string[][] = []
  const sockets = new Set<net.Socket>()
  const subscribers = new Map<string, Set<net.Socket>>()

  const server = net.createServer(socket => {
    socket.setNoDelay(true)
    sockets.add(socket)
    const parser = new Resp2Parser()

    socket.on('close', () => {
      sockets.delete(socket)
      for (const set of subscribers.values()) {
        set.delete(socket)
      }
    })

    socket.on('data', (chunk: Buffer) => {
      for (const frame of parser.feed(chunk)) {
        if (!Array.isArray(frame)) continue
        const args = frame.map(item => String(item ?? ''))
        commands.push(args)
        const op = args[0]?.toUpperCase()

        switch (op) {
          case 'AUTH':
          case 'SELECT':
          case 'SET':
            socket.write('+OK\r\n')
            break

          case 'PUBLISH': {
            const channel = args[1] ?? ''
            const message = args[2] ?? ''
            let receivers = 0
            for (const [pattern, subs] of subscribers) {
              if (pattern === channel || pattern === 'typeferry:events') {
                for (const subSocket of subs) {
                  receivers += 1
                  subSocket.write(
                    encodeArray([
                      encodeBulk('pmessage'),
                      encodeBulk(pattern),
                      encodeBulk(channel),
                      encodeBulk(message),
                    ]),
                  )
                }
              }
            }
            socket.write(`:${receivers}\r\n`)
            break
          }

          case 'PSUBSCRIBE': {
            const pattern = args[1] ?? ''
            let subs = subscribers.get(pattern)
            if (!subs) {
              subs = new Set()
              subscribers.set(pattern, subs)
            }
            subs.add(socket)
            socket.write(
              encodeArray([
                encodeBulk('psubscribe'),
                encodeBulk(pattern),
                Buffer.from(`:${subs.size}\r\n`, 'ascii'),
              ]),
            )
            break
          }

          case 'SUBSCRIBE': {
            const channel = args[1] ?? ''
            socket.write(
              encodeArray([
                encodeBulk('subscribe'),
                encodeBulk(channel),
                Buffer.from(':1\r\n', 'ascii'),
              ]),
            )
            socket.write(
              encodeArray([
                encodeBulk('message'),
                encodeBulk(channel),
                encodeBulk('hello-sub'),
              ]),
            )
            break
          }

          case 'UNSUBSCRIBE':
            for (const ch of args.slice(1)) {
              socket.write(
                encodeArray([
                  encodeBulk('unsubscribe'),
                  encodeBulk(ch),
                  Buffer.from(':0\r\n', 'ascii'),
                ]),
              )
            }
            break

          case 'DEL':
          case 'SREM':
            socket.write(':1\r\n')
            break

          case 'SCARD':
            socket.write(':2\r\n')
            break

          case 'SMEMBERS':
          case 'KEYS':
            socket.write(encodeArray([encodeBulk('a'), encodeBulk('b')]))
            break

          case 'GET':
          case 'GETDEL':
            socket.write(encodeBulk('val'))
            break

          case 'EVAL':
            socket.write(':42\r\n')
            break

          case 'QUIT':
            socket.write('+OK\r\n')
            socket.end()
            break

          default:
            socket.write(`-ERR unknown command '${op ?? ''}'\r\n`)
            break
        }
      }
    })
  })

  activeServers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as net.AddressInfo
  return { port: address.port, commands, sockets }
}

describe('encodeResp2Command & Resp2Parser', () => {
  it('encodes multi-byte UTF-8 and CRLF values using exact byte lengths', () => {
    const payload = encodeResp2Command(['SET', 'k', 'héllo🚀\r\nworld', ''])
    const parser = new Resp2Parser()
    expect(parser.feed(payload)).toEqual([
      ['SET', 'k', 'héllo🚀\r\nworld', ''],
    ])
  })

  it('parses all RESP2 reply types across arbitrary 1-byte TCP splits', () => {
    const parser = new Resp2Parser()
    const stream = Buffer.concat([
      Buffer.from('+OK\r\n', 'ascii'),
      Buffer.from('-ERR bad\r\n', 'ascii'),
      Buffer.from(':-7\r\n', 'ascii'),
      Buffer.from('$-1\r\n', 'ascii'),
      encodeBulk('hello'),
      encodeArray([encodeBulk('pmessage'), encodeBulk('ch'), encodeBulk('msg')]),
    ])

    const decoded: unknown[] = []
    for (let index = 0; index < stream.length; index += 1) {
      decoded.push(...parser.feed(stream.subarray(index, index + 1)))
    }

    expect(decoded).toHaveLength(6)
    expect(decoded[0]).toBe('OK')
    expect(decoded[1]).toBeInstanceOf(Resp2ServerError)
    expect((decoded[1] as Error).message).toBe('ERR bad')
    expect(decoded[2]).toBe(-7)
    expect(decoded[3]).toBeNull()
    expect(decoded[4]).toBe('hello')
    expect(decoded[5]).toEqual(['pmessage', 'ch', 'msg'])
  })

  it('rejects malformed RESP2 frames', () => {
    expect(() => new Resp2Parser().feed(Buffer.from('!invalid\r\n'))).toThrow(
      /Unsupported RESP2/,
    )
    expect(() =>
      new Resp2Parser().feed(Buffer.from('$3\r\nabcXX\r\n')),
    ).toThrow(/missing CRLF/)
  })
})

describe('normalizeRedisUrl', () => {
  it('normalizes valkey:// and valkeys:// while preserving other schemes', () => {
    expect(normalizeRedisUrl('VALKEY://user:pass@localhost:6379/1')).toBe(
      'redis://user:pass@localhost:6379/1',
    )
    expect(normalizeRedisUrl('Valkeys://[::1]:6380/2')).toBe(
      'rediss://[::1]:6380/2',
    )
    expect(normalizeRedisUrl('http://localhost:6379')).toBe(
      'http://localhost:6379',
    )
  })
})

describe('createResp2RedisClient', () => {
  it('supports AUTH, SELECT, core commands, pub/sub, and clean quit', async () => {
    const fake = await startFakeResp2Server()
    const pub = createResp2RedisClient({
      url: `valkey://alice:s%40cret@127.0.0.1:${fake.port}/3`,
    })
    const sub = pub.duplicate()

    try {
      await pub.connect()
      await sub.connect()
      expect(pub.isOpen).toBe(true)
      expect(sub.isOpen).toBe(true)

      const received: Array<{ message: string; channel: string }> = []
      await sub.pSubscribe('typeferry:events', (message, channel) => {
        received.push({ message, channel })
      })

      expect(await pub.publish('typeferry:events', '{"ok":true}')).toBe(1)
      await vi.waitFor(
        () => {
          expect(received).toEqual([
            { message: '{"ok":true}', channel: 'typeferry:events' },
          ])
        },
        { timeout: 2_000 },
      )

      expect(await pub.del(['k1', 'k2'])).toBe(1)
      expect(await pub.sRem('set', 'm')).toBe(1)
      expect(await pub.sCard('set')).toBe(2)
      expect(await pub.sMembers('set')).toEqual(['a', 'b'])
      expect(await pub.keys('typeferry:*')).toEqual(['a', 'b'])
      expect(await pub.set('k', 'v', { PX: 500 })).toBe('OK')
      expect(await pub.get('k')).toBe('val')
      expect(await pub.getDel('k')).toBe('val')
      expect(
        await pub.eval('return 42', { keys: ['k'], arguments: ['1'] }),
      ).toBe(42)

      const subMessages: string[] = []
      await pub.subscribe('room', msg => subMessages.push(msg))
      await vi.waitFor(
        () => {
          expect(subMessages).toEqual(['hello-sub'])
        },
        { timeout: 2_000 },
      )
      await pub.unsubscribe('room')

      expect(fake.commands).toContainEqual(['AUTH', 'alice', 's@cret'])
      expect(fake.commands).toContainEqual(['SELECT', '3'])
    } finally {
      await pub.quit()
      await sub.quit()
      expect(pub.isOpen).toBe(false)
    }
  })

  it('rejects unsupported schemes and invalid database paths', async () => {
    const badProto = createResp2RedisClient({ url: 'http://127.0.0.1:6379' })
    await expect(badProto.connect()).rejects.toThrow(/Unsupported Redis URL/)

    const badDb = createResp2RedisClient({ url: 'redis://127.0.0.1:6379/abc' })
    await expect(badDb.connect()).rejects.toThrow(/Invalid Redis database path/)
  })

  it('rejects in-flight commands cleanly when server closes the socket', async () => {
    const server = net.createServer(socket => {
      socket.on('data', () => {
        socket.destroy()
      })
    })
    activeServers.push(server)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as net.AddressInfo

    const client = createResp2RedisClient({ url: `redis://127.0.0.1:${port}` })
    try {
      await client.connect()
      await expect(client.get('k')).rejects.toThrow(/closed/i)
    } finally {
      await client.quit()
    }
  })

  it('does not misclassify ordinary array replies starting with message/pmessage when unsubscribed', async () => {
    const server = net.createServer(socket => {
      const parser = new Resp2Parser()
      socket.on('data', chunk => {
        for (const frame of parser.feed(chunk)) {
          if (!Array.isArray(frame)) continue
          const op = String(frame[0] ?? '').toUpperCase()
          if (op === 'SMEMBERS') {
            socket.write(
              encodeArray([
                encodeBulk('message'),
                encodeBulk('a'),
                encodeBulk('b'),
              ]),
            )
          } else if (op === 'KEYS') {
            socket.write(
              encodeArray([
                encodeBulk('pmessage'),
                encodeBulk('a'),
                encodeBulk('b'),
                encodeBulk('c'),
              ]),
            )
          } else if (op === 'QUIT') {
            socket.write('+OK\r\n')
            socket.end()
          }
        }
      })
    })
    activeServers.push(server)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as net.AddressInfo

    const client = createResp2RedisClient({ url: `redis://127.0.0.1:${port}` })
    try {
      await client.connect()
      await expect(client.sMembers('set')).resolves.toEqual(['message', 'a', 'b'])
      await expect(client.keys('*')).resolves.toEqual([
        'pmessage',
        'a',
        'b',
        'c',
      ])
    } finally {
      await client.quit()
    }
  })

  it('rejects TCP connectTimeout and premature handshake closes without unhandled errors', async () => {
    // 1. Genuine openSocket connectTimeout with late post-destroy error emission.
    const danglingSocket = new net.Socket()
    const createConnectionSpy = vi
      .spyOn(net, 'createConnection')
      .mockReturnValueOnce(danglingSocket)

    try {
      const slowClient = createResp2RedisClient({
        url: 'redis://127.0.0.1:6399',
        socket: { connectTimeout: 30 },
      })
      await expect(slowClient.connect()).rejects.toThrow(/timed out after 30ms/i)
      // Emitting an async stream error after destroy() must not crash with unhandled error.
      expect(() =>
        danglingSocket.emit('error', new Error('post-timeout RST')),
      ).not.toThrow()
    } finally {
      createConnectionSpy.mockRestore()
      danglingSocket.destroy()
    }

    // 2. Premature handshake close (via close event before connect) rejects promptly.
    const prematureSocket = new net.Socket()
    const prematureSpy = vi
      .spyOn(net, 'createConnection')
      .mockReturnValueOnce(prematureSocket)

    try {
      const prematureClient = createResp2RedisClient({
        url: 'redis://127.0.0.1:6399',
        socket: { connectTimeout: 5_000 },
      })
      const startMs = Date.now()
      const attempt = prematureClient.connect()
      queueMicrotask(() => {
        prematureSocket.emit('close')
      })
      await expect(attempt).rejects.toThrow(/closed before connecting/i)
      expect(Date.now() - startMs).toBeLessThan(1_000)
    } finally {
      prematureSpy.mockRestore()
      prematureSocket.destroy()
    }
  })

  it('deduplicates concurrent connect() calls and settles connect/quit races cleanly', async () => {
    const fake = await startFakeResp2Server()
    const client = createResp2RedisClient({
      url: `redis://alice:s%40cret@127.0.0.1:${fake.port}`,
    })
    try {
      await Promise.all([client.connect(), client.connect()])
      expect(fake.sockets.size).toBe(1)
      expect(fake.commands.filter(args => args[0] === 'AUTH')).toHaveLength(1)
    } finally {
      await client.quit()
    }

    const racingClient = createResp2RedisClient({
      url: `redis://127.0.0.1:${fake.port}`,
    })
    const connectAttempt = racingClient.connect()
    await Promise.allSettled([connectAttempt, racingClient.quit()])
    expect(racingClient.isOpen).toBe(false)
    await vi.waitFor(
      () => {
        expect(fake.sockets.size).toBe(0)
      },
      { timeout: 2_000 },
    )
  })
})
