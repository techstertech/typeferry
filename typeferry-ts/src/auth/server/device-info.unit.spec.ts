import { describe, expect, it } from 'vitest'

import { parseDeviceInfo } from './device-info'

describe('parseDeviceInfo', () => {
  it('returns empty object for null/undefined request', () => {
    expect(parseDeviceInfo(null as any)).toEqual({})
    expect(parseDeviceInfo(undefined as any)).toEqual({})
  })

  it('returns empty object for request with no headers and no ip', () => {
    expect(parseDeviceInfo({})).toEqual({ ip: undefined })
  })

  it('returns ip only when no user-agent header is present', () => {
    const req = {
      socket: { remoteAddress: '10.0.0.1' },
    }
    const result = parseDeviceInfo(req)
    expect(result).toEqual({ ip: '10.0.0.1' })
    expect(result.userAgent).toBeUndefined()
    expect(result.browser).toBeUndefined()
    expect(result.os).toBeUndefined()
    expect(result.deviceType).toBeUndefined()
  })

  it('parses Chrome desktop user agent', () => {
    const req = {
      headers: {
        'user-agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      },
      ip: '1.2.3.4',
    }
    const result = parseDeviceInfo(req)
    expect(result.ip).toBe('1.2.3.4')
    expect(result.userAgent).toBe(req.headers['user-agent'])
    expect(result.browser).toMatch(/^Chrome/)
    expect(result.os).toMatch(/^Windows/)
    expect(result.deviceType).toBe('desktop')
  })

  it('parses mobile user agent and returns deviceType mobile', () => {
    const req = {
      headers: {
        'user-agent':
          'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
      },
    }
    const result = parseDeviceInfo(req)
    expect(result.deviceType).toBe('mobile')
    expect(result.os).toMatch(/iOS/)
    expect(result.browser).toBeDefined()
  })

  it('parses tablet user agent and returns deviceType tablet', () => {
    const req = {
      headers: {
        'user-agent':
          'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
      },
    }
    const result = parseDeviceInfo(req)
    expect(result.deviceType).toBe('tablet')
  })

  it('returns desktop when desktop browser user agent has no device token', () => {
    const req = {
      headers: {
        'user-agent':
          'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      },
    }
    const result = parseDeviceInfo(req)
    // Desktop UAs carry no mobile/tablet/smart device token
    expect(result.deviceType).toBe('desktop')
  })

  it('returns unknown for unrecognized device types', () => {
    // Smarttv or console user agents map to unknown
    const req = {
      headers: {
        'user-agent':
          'Mozilla/5.0 (SMART-TV; Linux; Tizen 5.0) AppleWebKit/537.36 (KHTML, like Gecko) Version/5.0 TV Safari/537.36',
      },
    }
    const result = parseDeviceInfo(req)
    expect(result.deviceType).toBe('unknown')
  })

  describe('IP extraction priority', () => {
    it('uses the direct socket peer instead of a forwarding header', () => {
      const req = {
        headers: {
          'x-forwarded-for': '203.0.113.1',
          'user-agent': 'TestBot/1.0',
        },
        socket: { remoteAddress: '10.0.0.1' },
        ip: '192.168.1.1',
      }
      const result = parseDeviceInfo(req)
      expect(result.ip).toBe('10.0.0.1')
    })

    it('uses the direct socket peer before an adapter-provided IP', () => {
      const req = {
        headers: {
          'user-agent': 'TestBot/1.0',
        },
        socket: { remoteAddress: '10.0.0.1' },
        ip: '192.168.1.1',
      }
      const result = parseDeviceInfo(req)
      expect(result.ip).toBe('10.0.0.1')
    })

    it('uses an adapter-provided IP without promoting a forwarding header', () => {
      const req = {
        headers: {
          'user-agent': 'TestBot/1.0',
          'x-forwarded-for': '203.0.113.1',
        },
        ip: '192.168.1.1',
      }
      const result = parseDeviceInfo(req)
      expect(result.ip).toBe('192.168.1.1')
    })

    it('returns undefined ip when no ip source is available', () => {
      const req = {
        headers: {
          'user-agent': 'TestBot/1.0',
        },
      }
      const result = parseDeviceInfo(req)
      expect(result.ip).toBeUndefined()
    })
  })

  it('handles user agent with browser name but no version', () => {
    // A minimal user agent without recognizable browser or OS tokens
    const req = {
      headers: {
        'user-agent': 'CustomBrowser',
      },
    }
    const result = parseDeviceInfo(req)
    // Should not crash; browser may be undefined or a name without version
    expect(result.userAgent).toBe('CustomBrowser')
  })

  it('handles user agent with OS name but no version', () => {
    const req = {
      headers: {
        'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
      },
    }
    const result = parseDeviceInfo(req)
    // Should not crash even if OS cannot be determined
    expect(result.userAgent).toBeDefined()
    expect(result.deviceType).toBeDefined()
  })

  it('parses Android mobile, Android tablet, macOS Safari, Edge, and Linux Firefox', () => {
    expect(
      parseDeviceInfo({
        headers: {
          'user-agent':
            'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36',
        },
      }),
    ).toMatchObject({
      deviceType: 'mobile',
      os: 'Android 14',
      browser: 'Chrome 124.0.0.0',
    })

    expect(
      parseDeviceInfo({
        headers: {
          'user-agent':
            'Mozilla/5.0 (Linux; Android 14; Pixel Tablet) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        },
      }),
    ).toMatchObject({
      deviceType: 'tablet',
      os: 'Android 14',
      browser: 'Chrome 124.0.0.0',
    })

    expect(
      parseDeviceInfo({
        headers: {
          'user-agent':
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15',
        },
      }),
    ).toMatchObject({
      deviceType: 'desktop',
      os: 'macOS 14.5',
      browser: 'Safari 17.5',
    })

    expect(
      parseDeviceInfo({
        headers: {
          'user-agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36 Edg/124.0.0.0',
        },
      }),
    ).toMatchObject({
      deviceType: 'desktop',
      os: 'Windows 10.0',
      browser: 'Edge 124.0.0.0',
    })

    expect(
      parseDeviceInfo({
        headers: {
          'user-agent':
            'Mozilla/5.0 (X11; Linux x86_64; rv:126.0) Gecko/20100101 Firefox/126.0',
        },
      }),
    ).toMatchObject({
      deviceType: 'desktop',
      os: 'Linux',
      browser: 'Firefox 126.0',
    })
  })

  it('truncates user agents longer than 512 characters', () => {
    const longUa = `Mozilla/5.0 (Windows NT 10.0) ${'x'.repeat(600)}`
    const result = parseDeviceInfo({ headers: { 'user-agent': longUa } })

    expect(result.userAgent).toHaveLength(512)
  })

  it('reads User-Agent header case-insensitively and handles array values', () => {
    expect(
      parseDeviceInfo({
        headers: {
          'User-Agent':
            'Mozilla/5.0 (X11; Linux x86_64; rv:126.0) Gecko/20100101 Firefox/126.0',
        },
      }),
    ).toMatchObject({
      deviceType: 'desktop',
      os: 'Linux',
      browser: 'Firefox 126.0',
    })

    expect(
      parseDeviceInfo({
        headers: {
          'User-Agent': [
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) Version/17.5 Safari/605.1.15',
            'ignored-duplicate',
          ],
        },
      }),
    ).toMatchObject({
      deviceType: 'desktop',
      os: 'macOS 14.5',
      browser: 'Safari 17.5',
    })
  })

  it('handles Android, iPhone/iPod, iPad, Windows Phone, and desktop Windows without version numbers', () => {
    expect(
      parseDeviceInfo({
        headers: {
          'user-agent':
            'Mozilla/5.0 (Linux; Android; Mobile) AppleWebKit/537.36 Chrome/124.0.0.0',
        },
      }),
    ).toMatchObject({
      deviceType: 'mobile',
      os: 'Android',
      browser: 'Chrome 124.0.0.0',
    })

    expect(
      parseDeviceInfo({
        headers: {
          'user-agent':
            'Mozilla/5.0 (iPhone; CPU iPhone like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148',
        },
      }),
    ).toMatchObject({
      deviceType: 'mobile',
      os: 'iOS',
      browser: 'Mobile Safari',
    })

    expect(
      parseDeviceInfo({
        headers: {
          'user-agent':
            'Mozilla/5.0 (iPad; CPU like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148',
        },
      }),
    ).toMatchObject({
      deviceType: 'tablet',
      os: 'iOS',
      browser: 'Mobile Safari',
    })

    expect(
      parseDeviceInfo({
        headers: {
          'user-agent':
            'Mozilla/5.0 (Windows Phone 10.0; Android 6.0.1; Microsoft; Lumia 950) Chrome/52.0.2743.116 Mobile',
        },
      }),
    ).toMatchObject({
      deviceType: 'mobile',
      os: 'Windows Phone 10.0',
      browser: 'Chrome 52.0.2743.116',
    })

    expect(
      parseDeviceInfo({
        headers: {
          'user-agent': 'Mozilla/5.0 (Windows Phone; U) Firefox/50.0',
        },
      }),
    ).toMatchObject({
      deviceType: 'mobile',
      os: 'Windows Phone',
      browser: 'Firefox 50.0',
    })

    expect(
      parseDeviceInfo({
        headers: {
          'user-agent': 'Mozilla/5.0 (Windows; U) Firefox/126.0',
        },
      }),
    ).toMatchObject({
      deviceType: 'desktop',
      os: 'Windows',
      browser: 'Firefox 126.0',
    })
  })
})
