import { describe, expect, it } from 'vitest'

import { decodeBase64, encodeBase64 } from './base64'

describe('base64 helpers', () => {
  it('encodes and decodes binary payloads losslessly', () => {
    const input = new Uint8Array([10, 20, 30, 40, 50, 60])

    const encoded = encodeBase64(input)
    const decoded = decodeBase64(encoded)

    expect(encoded).toBe('ChQeKDI8')
    expect(decoded).toEqual(input)
  })

  it('handles padded output for trailing bytes', () => {
    expect(encodeBase64(new Uint8Array([255]))).toBe('/w==')
    expect(encodeBase64(new Uint8Array([255, 238]))).toBe('/+4=')
  })

  it('accepts url-safe base64 input during decode', () => {
    const decoded = decodeBase64('-_8=')

    expect(decoded).toEqual(new Uint8Array([251, 255]))
  })

  it('handles empty payloads, large binary payloads, and returns an exact Uint8Array', () => {
    expect(encodeBase64(new Uint8Array(0))).toBe('')
    const empty = decodeBase64('')
    expect(empty).toBeInstanceOf(Uint8Array)
    expect(empty.constructor).toBe(Uint8Array)
    expect(empty.length).toBe(0)

    const large = new Uint8Array(12_289)
    for (let i = 0; i < large.length; i++) {
      large[i] = (i * 37 + 13) & 0xff
    }
    const encoded = encodeBase64(large)
    const decoded = decodeBase64(encoded)
    expect(decoded).toBeInstanceOf(Uint8Array)
    expect(decoded.constructor).toBe(Uint8Array)
    expect((decoded as Uint8Array).buffer.byteLength).toBe(large.length)
    expect(decoded).toEqual(large)
  })

  it('rejects malformed length or characters during decode', () => {
    expect(() => decodeBase64('abc')).toThrow(/Invalid base64 string length/)
    expect(() => decodeBase64('ab=d')).toThrow(/Invalid base64 character/)
    expect(() => decodeBase64('ab$d')).toThrow(/Invalid base64 character/)
    expect(() => decodeBase64('QUJDRA==\r\n\r\n')).toThrow(/Invalid base64 character/)
    expect(() => decodeBase64('AB==')).toThrow(/Invalid base64 padding bits/)
    expect(() => decodeBase64('AAB=')).toThrow(/Invalid base64 padding bits/)
  })

  it('enforces strict base64 validation in the non-Buffer browser fallback', () => {
    const originalBuffer = globalThis.Buffer
    // Simulate a browser/worker runtime where global Buffer is absent.
    Reflect.set(globalThis, 'Buffer', undefined)
    try {
      expect(decodeBase64('')).toHaveLength(0)
      expect(decodeBase64('ChQe')).toEqual(new Uint8Array([10, 20, 30]))
      expect(() => decodeBase64('abc')).toThrow(/Invalid base64 string length/)
      expect(() => decodeBase64('ab=d')).toThrow(/Invalid base64 character/)
      expect(() => decodeBase64('ab$d')).toThrow(/Invalid base64 character/)
      expect(() => decodeBase64('QUJDRA==\r\n\r\n')).toThrow(/Invalid base64 character/)
      expect(() => decodeBase64('AB==')).toThrow(/Invalid base64 padding bits/)
      expect(() => decodeBase64('AAB=')).toThrow(/Invalid base64 padding bits/)
    } finally {
      Reflect.set(globalThis, 'Buffer', originalBuffer)
    }
  })
})
