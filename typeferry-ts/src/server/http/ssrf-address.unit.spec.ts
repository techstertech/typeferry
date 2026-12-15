import { describe, expect, it } from 'vitest'

import { isPublicNetworkAddress } from './ssrf-address'

describe('isPublicNetworkAddress', () => {
  it('accepts globally routable IPv4 and IPv6 addresses', () => {
    expect(isPublicNetworkAddress('93.184.216.34')).toBe(true)
    expect(isPublicNetworkAddress('1.1.1.1')).toBe(true)
    expect(isPublicNetworkAddress('2001:4860:4860::8888')).toBe(true)
    expect(isPublicNetworkAddress('2606:2800:220:1:248:1893:25c8:1946')).toBe(
      true,
    )
    expect(isPublicNetworkAddress('::ffff:93.184.216.34')).toBe(true)
    expect(isPublicNetworkAddress('::ffff:5db8:d822')).toBe(true)
  })

  it('rejects private, loopback, link-local, documentation, and reserved IPv4 addresses', () => {
    for (const address of [
      '0.0.0.0',
      '10.0.0.1',
      '100.64.0.1',
      '127.0.0.1',
      '169.254.169.254',
      '172.16.0.1',
      '192.0.0.1',
      '192.0.2.1',
      '192.168.1.1',
      '198.18.0.1',
      '198.51.100.1',
      '203.0.113.1',
      '224.0.0.1',
      '240.0.0.1',
      'not-an-ip',
    ]) {
      expect(isPublicNetworkAddress(address)).toBe(false)
    }
  })

  it('rejects loopback, ULA, link-local, tunnel, NAT64, and dotted or hex IPv4-mapped IPv6 addresses', () => {
    for (const address of [
      '::',
      '::1',
      '[::1]',
      'fe80::1%eth0',
      'fc00::1',
      'fd12:3456:789a::1',
      'ff02::1',
      '2001:db8::1',
      '100::1',
      '2001::1',
      '2002:7f00:1::1',
      '64:ff9b::127.0.0.1',
      '64:ff9b::7f00:1',
      '64:ff9b:1::10.0.0.1',
      '2001:4860:4860::8888%eth0',
      '192.88.99.1',
      '3fff::1',
      '2001:2::1',
      '2001:10::1',
      '2001:20::1',
      '5f00::1',
      '1000::1',
      '::127.0.0.1',
      '::7f00:1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:169.254.169.254',
      '::ffff:a9fe:a9fe',
      '[::ffff:7f00:1]',
    ]) {
      expect(isPublicNetworkAddress(address)).toBe(false)
    }
  })
})
