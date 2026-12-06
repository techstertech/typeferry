import { describe, expect, it } from 'vitest'

import {
  clearSessionCookieHeader,
  clearStateCookieHeader,
  createSignedStateCookieValue,
  isSafeRelativeReturnTo,
  parseCookieValue,
  resolveCookieConfig,
  sanitizeReturnTo,
  serializeSessionCookieHeader,
  serializeStateCookieHeader,
  verifySignedStateCookieValue,
} from './cookies'

const PASSWORD = 'a-very-strong-cookie-password-32-bytes!'

describe('WorkOS cookie and returnTo helpers', () => {
  it('validates safe relative returnTo paths and rejects open redirects', () => {
    expect(isSafeRelativeReturnTo('/')).toBe(true)
    expect(isSafeRelativeReturnTo('/properties/123?tab=leases#top')).toBe(true)

    const unsafeInputs = [
      '',
      '   /app',
      '/app   ',
      '//evil.example/path',
      '/\\evil.example/path',
      'https://evil.example/app',
      'http://evil.example/app',
      'javascript:alert(1)',
      '/app\r\nSet-Cookie: bad=1',
      '/app\0evil',
      'relative/path',
    ]

    for (const candidate of unsafeInputs) {
      expect(isSafeRelativeReturnTo(candidate), candidate).toBe(false)
      expect(sanitizeReturnTo(candidate, '/dashboard')).toBe('/dashboard')
    }

    expect(sanitizeReturnTo('/leases', '/dashboard')).toBe('/leases')
  })

  it('emits symmetric set and clear session cookie headers', () => {
    const config = resolveCookieConfig({
      name: 'pms-session',
      sameSite: 'Strict',
      secure: true,
      path: '/',
      domain: '.acme.example',
      maxAgeSeconds: 3600,
    })

    const setHeader = serializeSessionCookieHeader('sealed+val=1', config)
    const clearHeader = clearSessionCookieHeader(config)

    expect(setHeader).toContain('pms-session=sealed%2Bval%3D1')
    expect(setHeader).toContain('HttpOnly')
    expect(setHeader).toContain('Path=/')
    expect(setHeader).toContain('Max-Age=3600')
    expect(setHeader).toContain('SameSite=Strict')
    expect(setHeader).toContain('Secure')
    expect(setHeader).toContain('Domain=.acme.example')

    expect(clearHeader).toContain('pms-session=')
    expect(clearHeader).toContain('HttpOnly')
    expect(clearHeader).toContain('Path=/')
    expect(clearHeader).toContain('Max-Age=0')
    expect(clearHeader).toContain('SameSite=Strict')
    expect(clearHeader).toContain('Secure')
    expect(clearHeader).toContain('Domain=.acme.example')
  })

  it('parses URL-encoded cookie values from Cookie headers', () => {
    const header = 'other=1; wos-session=abc%2Bdef%3D; another=2'
    expect(parseCookieValue(header, 'wos-session')).toBe('abc+def=')
    expect(parseCookieValue(header, 'missing')).toBeUndefined()
    expect(parseCookieValue(undefined, 'wos-session')).toBeUndefined()
  })

  it('signs, verifies, and rejects tampered or expired login state cookies', () => {
    const nowMs = 1_700_000_000_000
    const created = createSignedStateCookieValue({
      returnTo: '/leases?status=active',
      cookiePassword: PASSWORD,
      nowMs,
    })

    const stateHeader = serializeStateCookieHeader(
      created.cookieValue,
      resolveCookieConfig({ secure: true }),
      '/oauth/workos',
    )
    expect(stateHeader).toContain('wos-auth-state=')
    expect(stateHeader).toContain('HttpOnly')
    expect(stateHeader).toContain('Path=/oauth/workos')
    expect(stateHeader).toContain('SameSite=Lax')
    expect(stateHeader).toContain('Max-Age=600')
    expect(stateHeader).toContain('Secure')

    const clearState = clearStateCookieHeader(
      resolveCookieConfig({ secure: true }),
      '/oauth/workos',
    )
    expect(clearState).toContain('wos-auth-state=')
    expect(clearState).toContain('Max-Age=0')
    expect(clearState).toContain('Path=/oauth/workos')

    const verified = verifySignedStateCookieValue({
      cookieValue: created.cookieValue,
      expectedState: created.state,
      cookiePassword: PASSWORD,
      nowMs: nowMs + 60_000,
    })
    expect(verified).toEqual({
      state: created.state,
      returnTo: '/leases?status=active',
    })

    // Wrong state parameter fails.
    expect(
      verifySignedStateCookieValue({
        cookieValue: created.cookieValue,
        expectedState: 'wrong-state',
        cookiePassword: PASSWORD,
        nowMs,
      }),
    ).toBeNull()

    // Tampered cookie fails.
    expect(
      verifySignedStateCookieValue({
        cookieValue: `${created.cookieValue}x`,
        expectedState: created.state,
        cookiePassword: PASSWORD,
        nowMs,
      }),
    ).toBeNull()

    // Wrong password fails.
    expect(
      verifySignedStateCookieValue({
        cookieValue: created.cookieValue,
        expectedState: created.state,
        cookiePassword: 'another-cookie-password-at-least-32-chars!',
        nowMs,
      }),
    ).toBeNull()

    // Expired state fails.
    expect(
      verifySignedStateCookieValue({
        cookieValue: created.cookieValue,
        expectedState: created.state,
        cookiePassword: PASSWORD,
        nowMs: nowMs + 601_000,
      }),
    ).toBeNull()
  })

  it('rejects CRLF, semicolons, whitespace, and invalid attributes in cookie config', () => {
    expect(() => resolveCookieConfig({ name: 'bad;name' })).toThrow(/cookie/i)
    expect(() => resolveCookieConfig({ name: 'bad\r\nname' })).toThrow(/cookie/i)
    expect(() => resolveCookieConfig({ stateCookieName: 'bad name' })).toThrow(/cookie/i)
    expect(() => resolveCookieConfig({ path: 'relative' })).toThrow(/path/i)
    expect(() => resolveCookieConfig({ path: '/ok;HttpOnly' })).toThrow(/path/i)
    expect(() => resolveCookieConfig({ path: '/ok\nSet-Cookie: a=b' })).toThrow(/path/i)
    expect(() => resolveCookieConfig({ domain: 'evil.example;Path=/' })).toThrow(/domain/i)
    expect(() => resolveCookieConfig({ domain: 'bad\r\ndomain' })).toThrow(/domain/i)
    expect(() =>
      resolveCookieConfig({ sameSite: 'None' as unknown as 'Lax' }),
    ).toThrow(/sameSite/i)
  })
})
