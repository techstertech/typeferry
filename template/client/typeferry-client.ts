import type { ClientOptions } from 'typeferry/client'

export const typeferryClientOptions: ClientOptions = {
  allowedContextKeys: ['token'],
  initialContext: {
    token:
      import.meta.env['VITE_SAMPLE_AUTH_TOKEN'] ??
      'change-me-development-token',
  },
}
