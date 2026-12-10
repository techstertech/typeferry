import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { resolveApplicationConfig } from './config'
import { runClientSmoke } from './smoke-client'

const mockState = vi.hoisted(() => ({
  baseUrl: '',
  closeBrowser: vi.fn(async () => {}),
  pageErrorHandler: undefined as ((error: Error) => void) | undefined,
  renderedHtml: '',
}))

vi.mock('playwright', () => ({
  chromium: {
    launch: async () => ({
      newPage: async () => ({
        on: (event: string, handler: (error: Error) => void) => {
          if (event === 'pageerror') {
            mockState.pageErrorHandler = handler
          }
        },
        goto: async (url: string) => {
          mockState.baseUrl = url
          const response = await fetch(url)
          mockState.renderedHtml = await response.text()
          const scriptError = /throw new Error\("([^"]+)"\)/u.exec(
            mockState.renderedHtml,
          )
          if (scriptError?.[1]) {
            mockState.pageErrorHandler?.(new Error(scriptError[1]))
          }
        },
        waitForTimeout: async () => {},
        getByRole: (_role: string, options?: { name?: string }) => ({
          isVisible: async () =>
            Boolean(
              options?.name && mockState.renderedHtml.includes(options.name),
            ),
        }),
      }),
      close: mockState.closeBrowser,
    }),
  },
}))

afterEach(() => {
  mockState.baseUrl = ''
  mockState.pageErrorHandler = undefined
  mockState.renderedHtml = ''
  mockState.closeBrowser.mockClear()
})

describe('runClientSmoke', () => {
  it('serves static assets, blocks internal endpoints, and closes handles on clean boot', async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'typeferry-smoke-'))
    try {
      const clientDir = path.join(workspace, 'dist', 'client')
      await mkdir(clientDir, { recursive: true })
      await writeFile(
        path.join(clientDir, 'index.html'),
        '<!doctype html><html><body><main><h1>Healthy App</h1></main></body></html>',
      )

      let rpcStatus = 0
      const baseClose = mockState.closeBrowser.getMockImplementation()
      mockState.closeBrowser.mockImplementation(async () => {
        const probeUrl = new URL('/__h', mockState.baseUrl).toString()
        const response = await fetch(probeUrl)
        rpcStatus = response.status
        await baseClose?.()
      })

      const config = resolveApplicationConfig(workspace)
      await expect(
        runClientSmoke(config, { settleMs: 10 }),
      ).resolves.toBeUndefined()

      expect(mockState.renderedHtml).toContain('Healthy App')
      expect(rpcStatus).toBe(404)
      expect(mockState.closeBrowser).toHaveBeenCalledTimes(1)
    } finally {
      await rm(workspace, { force: true, recursive: true })
    }
  })

  it('fails when the booted page emits an uncaught pageerror', async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'typeferry-smoke-'))
    try {
      const clientDir = path.join(workspace, 'dist', 'client')
      await mkdir(clientDir, { recursive: true })
      await writeFile(
        path.join(clientDir, 'index.html'),
        '<!doctype html><html><body><script>throw new Error("boom-smoke")</script></body></html>',
      )

      const config = resolveApplicationConfig(workspace)
      await expect(runClientSmoke(config, { settleMs: 10 })).rejects.toThrow(
        'boom-smoke',
      )
      expect(mockState.closeBrowser).toHaveBeenCalledTimes(1)
    } finally {
      await rm(workspace, { force: true, recursive: true })
    }
  })

  it('fails when the booted page renders the fatal error boundary heading', async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'typeferry-smoke-'))
    try {
      const clientDir = path.join(workspace, 'dist', 'client')
      await mkdir(clientDir, { recursive: true })
      await writeFile(
        path.join(clientDir, 'index.html'),
        '<!doctype html><html><body><h1>Something went wrong</h1></body></html>',
      )

      const config = resolveApplicationConfig(workspace)
      await expect(runClientSmoke(config, { settleMs: 10 })).rejects.toThrow(
        'fatal boundary rendered',
      )
      expect(mockState.closeBrowser).toHaveBeenCalledTimes(1)
    } finally {
      await rm(workspace, { force: true, recursive: true })
    }
  })
})
