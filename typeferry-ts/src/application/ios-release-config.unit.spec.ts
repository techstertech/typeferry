import { describe, expect, it } from 'vitest'

import { defineConfig, resolveApplicationConfig } from './config'

const application = { id: 'com.example.app', name: 'Example App' }
const baseIos = {
  runtime: 'capacitor' as const,
  backend: { origin: 'https://example.com' },
}

describe('iOS release configuration', () => {
  it('accepts valid generic iOS release settings and entitlement expectations', () => {
    const config = resolveApplicationConfig(
      '/app',
      defineConfig({
        application,
        client: {
          targets: {
            ios: {
              ...baseIos,
              release: {
                outputDir: 'ios/App/output',
                sourcePackagesDir: 'ios/SourcePackages',
                configuration: 'Beta',
                exportOptionsPlist: 'ios/export-options-testflight.plist',
                uploadOptionsPlist: 'ios/export-options-testflight-upload.plist',
                teamId: 'ABCDE12345',
                nonExemptEncryption: false,
                entitlements: {
                  getTaskAllow: false,
                  betaReportsActive: true,
                  associatedDomains: ['webcredentials:example.com'],
                },
              },
            },
          },
        },
      }),
    )

    expect(config.client.targets.ios?.release).toEqual({
      outputDir: 'ios/App/output',
      sourcePackagesDir: 'ios/SourcePackages',
      configuration: 'Beta',
      exportOptionsPlist: 'ios/export-options-testflight.plist',
      uploadOptionsPlist: 'ios/export-options-testflight-upload.plist',
      teamId: 'ABCDE12345',
      nonExemptEncryption: false,
      entitlements: {
        getTaskAllow: false,
        betaReportsActive: true,
        associatedDomains: ['webcredentials:example.com'],
      },
    })
  })

  it.each([
    { exportOptionsPlist: 'ios/export-options.json' },
    { uploadOptionsPlist: 'ios/upload-options.txt' },
    { teamId: 'lowercase1' },
    { teamId: 'SHORT123' },
    { outputDir: '   ' },
    { sourcePackagesDir: 'ios/packages\0dir' },
    { entitlements: { associatedDomains: [] } },
    { entitlements: { unknownEntitlement: true } },
    { unknownField: 'bad' },
  ])('rejects invalid iOS release settings: %j', invalidRelease => {
    expect(() =>
      resolveApplicationConfig('/app', {
        application,
        client: {
          targets: {
            ios: {
              ...baseIos,
              release: invalidRelease,
            },
          },
        },
      }),
    ).toThrow()
  })
})
