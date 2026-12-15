import { describe, expect, it } from 'typeferry/test'

import { parseEnvironment } from '@/server/config/environment'

const validEnvironment: NodeJS.ProcessEnv = {
  CLIENT_ORIGIN: 'http://localhost:8000',
  LOG_LEVEL: 'info',
  NODE_ENV: 'test',
  PORT: '8002',
  SAMPLE_AUTH_TOKEN: 'test-auth-token-value',
}

describe('parseEnvironment', () => {
  it('returns typed values for valid process configuration', () => {
    expect(parseEnvironment(validEnvironment)).toMatchObject({
      CLIENT_ORIGIN: 'http://localhost:8000',
      NODE_ENV: 'test',
      PORT: 8002,
    })
  })

  it('falls back to RENDER_EXTERNAL_URL and normalizes trailing slashes', () => {
    const { CLIENT_ORIGIN: _omitted, ...withoutClientOrigin } = validEnvironment

    expect(
      parseEnvironment({
        ...withoutClientOrigin,
        RENDER_EXTERNAL_URL: 'https://example-app.onrender.com/',
      }),
    ).toMatchObject({
      CLIENT_ORIGIN: 'https://example-app.onrender.com',
    })
  })

  it('prefers explicit CLIENT_ORIGIN over RENDER_EXTERNAL_URL', () => {
    expect(
      parseEnvironment({
        ...validEnvironment,
        CLIENT_ORIGIN: 'https://app.example.com/',
        RENDER_EXTERNAL_URL: 'https://example-app.onrender.com',
      }),
    ).toMatchObject({
      CLIENT_ORIGIN: 'https://app.example.com',
    })
  })

  it('rejects missing origins, missing secrets, and invalid ports', () => {
    const { CLIENT_ORIGIN: _omitted, ...withoutClientOrigin } = validEnvironment

    expect(() => parseEnvironment(withoutClientOrigin)).toThrow()
    expect(() =>
      parseEnvironment({ ...validEnvironment, SAMPLE_AUTH_TOKEN: '' }),
    ).toThrow()
    expect(() =>
      parseEnvironment({ ...validEnvironment, PORT: '70000' }),
    ).toThrow()
    expect(() =>
      parseEnvironment({
        ...validEnvironment,
        CLIENT_ORIGIN: 'javascript:alert(1)',
      }),
    ).toThrow()
    expect(() =>
      parseEnvironment({
        ...validEnvironment,
        CLIENT_ORIGIN: 'file:///tmp/app',
      }),
    ).toThrow()
    expect(() =>
      parseEnvironment({
        ...validEnvironment,
        NODE_ENV: 'production',
        SAMPLE_AUTH_TOKEN: 'change-me-development-token',
      }),
    ).toThrow()
  })
})
