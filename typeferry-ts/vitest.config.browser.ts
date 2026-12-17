import { playwright } from '@vitest/browser-playwright'
import path from 'path'
import { defineConfig } from 'vitest/config'

import {
  configureLatencyProxy,
  emitLatencyServerEvent,
  setCdpNetworkConditions,
  startLatencyServer,
  stopLatencyServer,
} from './src/test/network-latency-browser-commands'

export default defineConfig({
  test: {
    fileParallelism: false,
    browser: {
      enabled: true,
      instances: [
        {
          browser: 'chromium',
        },
      ],
      provider: playwright(),
      headless: true,
      screenshotFailures: false,
      commands: {
        startLatencyServer,
        configureLatencyProxy,
        emitLatencyServerEvent,
        setCdpNetworkConditions,
        stopLatencyServer,
      },
    },
    include: ['src/**/*.browser.spec.ts', 'src/**/*.browser.spec.tsx'],
    exclude: ['node_modules', 'dist'],
    globals: true,
    teardownTimeout: 5000,
  },
  resolve: {
    preserveSymlinks: true,
    alias: {
      react: path.resolve(import.meta.dirname, 'node_modules/react'),
      'react-dom': path.resolve(import.meta.dirname, 'node_modules/react-dom'),
      'typeferry/': path.resolve(import.meta.dirname, 'src') + '/',
    },
  },
})
