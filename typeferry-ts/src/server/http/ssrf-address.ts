import { isIP } from 'node:net'

const NON_PUBLIC_IPV4_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x00000000, 0x00ffffff], // 0.0.0.0/8 ("this host")
  [0x0a000000, 0x0affffff], // 10.0.0.0/8 (RFC 1918)
  [0x64400000, 0x647fffff], // 100.64.0.0/10 (CGNAT)
  [0x7f000000, 0x7fffffff], // 127.0.0.0/8 (loopback)
  [0xa9fe0000, 0xa9feffff], // 169.254.0.0/16 (link-local)
  [0xac100000, 0xac1fffff], // 172.16.0.0/12 (RFC 1918)
  [0xc0000000, 0xc00000ff], // 192.0.0.0/24 (IETF protocol assignments)
  [0xc0000200, 0xc00002ff], // 192.0.2.0/24 (TEST-NET-1)
  [0xc0586300, 0xc05863ff], // 192.88.99.0/24 (deprecated 6to4 relay anycast)
  [0xc0a80000, 0xc0a8ffff], // 192.168.0.0/16 (RFC 1918)
  [0xc6120000, 0xc613ffff], // 198.18.0.0/15 (benchmarking)
  [0xc6336400, 0xc63364ff], // 198.51.100.0/24 (TEST-NET-2)
  [0xcb007100, 0xcb0071ff], // 203.0.113.0/24 (TEST-NET-3)
  [0xe0000000, 0xffffffff], // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved
]

function cleanAddress(address: string): string | null {
  const unbracketed =
    address.startsWith('[') && address.endsWith(']')
      ? address.slice(1, -1)
      : address

  if (unbracketed.includes('%')) return null
  return unbracketed.toLowerCase()
}

function isPublicIpv4(address: string): boolean {
  if (isIP(address) !== 4) return false

  const octets = address.split('.').map(Number)
  if (octets.length !== 4 || octets.some(octet => !Number.isInteger(octet))) {
    return false
  }

  const value =
    octets.reduce((result, octet) => (result << 8) + octet, 0) >>> 0
  return !NON_PUBLIC_IPV4_RANGES.some(
    ([start, end]) => value >= start && value <= end,
  )
}

function parseIpv6SegmentGroup(rawParts: readonly string[]): number[] | null {
  const words: number[] = []

  for (let index = 0; index < rawParts.length; index += 1) {
    const part = rawParts[index] ?? ''
    if (part.includes('.')) {
      if (index !== rawParts.length - 1 || isIP(part) !== 4) {
        return null
      }
      const [a = 0, b = 0, c = 0, d = 0] = part.split('.').map(Number)
      words.push((a << 8) | b, (c << 8) | d)
      continue
    }

    const parsed = Number.parseInt(part, 16)
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 0xffff) {
      return null
    }
    words.push(parsed)
  }

  return words
}

function expandIpv6Words(address: string): readonly number[] | null {
  if (isIP(address) !== 6) return null

  const halves = address.split('::')
  if (halves.length > 2) return null

  const leftRaw = halves[0] ? halves[0].split(':') : []
  const rightRaw = halves[1] ? halves[1].split(':') : []
  const left = parseIpv6SegmentGroup(leftRaw)
  const right = parseIpv6SegmentGroup(rightRaw)
  if (!left || !right) return null

  if (halves.length === 1) {
    return left.length === 8 ? left : null
  }

  const missing = 8 - left.length - right.length
  if (missing < 1) return null

  return [
    ...left,
    ...Array.from({ length: missing }, () => 0),
    ...right,
  ]
}

function ipv4FromTailWords(high: number, low: number): string {
  return `${(high >>> 8) & 0xff}.${high & 0xff}.${(low >>> 8) & 0xff}.${low & 0xff}`
}

function isPublicIpv6(address: string): boolean {
  const words = expandIpv6Words(address)
  if (!words) return false

  const [
    w0 = 0,
    w1 = 0,
    w2 = 0,
    w3 = 0,
    w4 = 0,
    w5 = 0,
    w6 = 0,
    w7 = 0,
  ] = words

  // Reject unspecified, loopback, and deprecated IPv4-compatible addresses (::/96).
  if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0) {
    return false
  }

  // IPv4-mapped IPv6 (::ffff:0:0/96) must satisfy IPv4 public-address rules in
  // both dotted (::ffff:127.0.0.1) and hex-canonicalized (::ffff:7f00:1) forms.
  if (
    w0 === 0 &&
    w1 === 0 &&
    w2 === 0 &&
    w3 === 0 &&
    w4 === 0 &&
    w5 === 0xffff
  ) {
    return isPublicIpv4(ipv4FromTailWords(w6, w7))
  }

  if ((w0 & 0xe000) !== 0x2000) return false

  const isUniqueLocal = (w0 & 0xfe00) === 0xfc00
  const isLinkLocal = (w0 & 0xffc0) === 0xfe80
  const isMulticast = (w0 & 0xff00) === 0xff00
  const isDocumentation =
    (w0 === 0x2001 && w1 === 0x0db8) ||
    (w0 === 0x3fff && (w1 & 0xf000) === 0x0000)
  const isTeredo = w0 === 0x2001 && w1 === 0x0000
  const isBenchmarking = w0 === 0x2001 && w1 === 0x0002 && w2 === 0x0000
  const isOrchid =
    w0 === 0x2001 && ((w1 & 0xfff0) === 0x0010 || (w1 & 0xfff0) === 0x0020)
  const is6to4 = w0 === 0x2002
  const isDiscardOnly = w0 === 0x0100 && w1 === 0 && w2 === 0 && w3 === 0
  const isNat64WellKnown =
    w0 === 0x0064 &&
    w1 === 0xff9b &&
    w2 === 0 &&
    w3 === 0 &&
    w4 === 0 &&
    w5 === 0
  const isNat64Local = w0 === 0x0064 && w1 === 0xff9b && w2 === 0x0001

  return !(
    isUniqueLocal ||
    isLinkLocal ||
    isMulticast ||
    isDocumentation ||
    isTeredo ||
    isBenchmarking ||
    isOrchid ||
    is6to4 ||
    isDiscardOnly ||
    isNat64WellKnown ||
    isNat64Local
  )
}

/**
 * Returns `true` only when `address` is a globally routable public IPv4 or IPv6
 * address, rejecting private, loopback, link-local, documentation, tunnel,
 * zone-scoped, and dotted or hex-canonicalized IPv4-mapped IPv6 addresses.
 */
export function isPublicNetworkAddress(address: string): boolean {
  const cleaned = cleanAddress(address)
  if (!cleaned) return false
  const family = isIP(cleaned)
  if (family === 4) return isPublicIpv4(cleaned)
  if (family === 6) return isPublicIpv6(cleaned)
  return false
}
