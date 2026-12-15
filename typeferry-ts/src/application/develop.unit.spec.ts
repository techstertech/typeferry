import { spawn } from 'node:child_process'
import path from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import { resolveApplicationConfig } from './config'
import { buildServerArguments, terminateProcessTree } from './develop'
import { createViteConfig } from './vite-config'

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error: unknown) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

describe('application develop orchestration', () => {
  it('builds server watch arguments with environment file and trailing args', () => {
    const config = resolveApplicationConfig('/workspace/app')
    expect(buildServerArguments(config, ['--port', '4000'])).toEqual([
      '--watch',
      '--env-file=.env.server',
      path.join('dist', 'server', 'index.cjs'),
      '--port',
      '4000',
    ])
  })

  it('resolves cleanly when terminating an already-exited PID', async () => {
    const child = spawn(process.execPath, ['-e', 'process.exit(0)'], {
      detached: process.platform !== 'win32',
      stdio: 'ignore',
    })
    await new Promise<void>(resolve => child.once('exit', () => resolve()))

    await expect(
      terminateProcessTree(child.pid!, 'SIGTERM'),
    ).resolves.toBeUndefined()
  })

  it('rejects invalid process IDs with RangeError', async () => {
    for (const badPid of [0, -1, 1.5, Number.NaN]) {
      await expect(
        terminateProcessTree(badPid, 'SIGTERM'),
      ).rejects.toThrow(RangeError)
    }
  })

  it('terminates a non-detached child process via fallback PID signaling', async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      detached: false,
      stdio: 'ignore',
    })
    const childPid = child.pid!

    try {
      expect(isProcessAlive(childPid)).toBe(true)
      const exited = new Promise<void>(resolve =>
        child.once('exit', () => resolve()),
      )
      await terminateProcessTree(childPid, 'SIGTERM')
      await exited
      expect(isProcessAlive(childPid)).toBe(false)
    } finally {
      if (isProcessAlive(childPid)) {
        try {
          process.kill(childPid, 'SIGKILL')
        } catch {
          // Ignore cleanup race.
        }
      }
    }
  }, 10_000)

  it('terminates a detached child and its grandchild process tree', async () => {
    const childScript = [
      "const { spawn } = require('node:child_process');",
      "const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
      "console.log(JSON.stringify({ child: process.pid, grand: grand.pid }));",
      'setInterval(() => {}, 1000);',
    ].join(' ')

    const child = spawn(process.execPath, ['-e', childScript], {
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let childPid: number | undefined
    let grandPid: number | undefined

    try {
      const pids = await new Promise<{ child: number; grand: number }>(
        (resolve, reject) => {
          let buffer = ''
          const timer = setTimeout(
            () => reject(new Error('Timed out waiting for child/grandchild PIDs')),
            5_000,
          )
          child.stdout?.on('data', (chunk: Buffer) => {
            buffer += chunk.toString('utf8')
            const newline = buffer.indexOf('\n')
            if (newline !== -1) {
              clearTimeout(timer)
              resolve(
                JSON.parse(buffer.slice(0, newline)) as {
                  child: number
                  grand: number
                },
              )
            }
          })
          child.once('error', error => {
            clearTimeout(timer)
            reject(error)
          })
        },
      )

      childPid = pids.child
      grandPid = pids.grand
      expect(isProcessAlive(childPid)).toBe(true)
      expect(isProcessAlive(grandPid)).toBe(true)

      const exited = new Promise<void>(resolve =>
        child.once('exit', () => resolve()),
      )
      await terminateProcessTree(childPid, 'SIGTERM')
      await exited

      const deadline = Date.now() + 2_000
      while (
        (isProcessAlive(childPid) || isProcessAlive(grandPid)) &&
        Date.now() < deadline
      ) {
        await new Promise(resolve => setTimeout(resolve, 25))
      }

      expect(isProcessAlive(childPid)).toBe(false)
      expect(isProcessAlive(grandPid)).toBe(false)
    } finally {
      if (grandPid && isProcessAlive(grandPid)) {
        try {
          process.kill(grandPid, 'SIGKILL')
        } catch {
          // Ignore cleanup race.
        }
      }
      if (childPid && isProcessAlive(childPid)) {
        try {
          process.kill(childPid, 'SIGKILL')
        } catch {
          // Ignore cleanup race.
        }
      }
    }
  }, 10_000)

  it('defaults Vite dev host to 127.0.0.1 and derives explicit allowedHosts', () => {
    vi.stubEnv('TYPEFERRY_DEV_HOST', '')
    try {
      const defaultConfig = resolveApplicationConfig('/workspace/app')
      const defaultVite = createViteConfig(defaultConfig, 'develop')
      expect(defaultVite.server?.host).toBe('127.0.0.1')
      expect(defaultVite.server?.allowedHosts).toEqual(
        expect.arrayContaining(['localhost', '.localhost', '127.0.0.1', '::1']),
      )
      expect(defaultVite.server?.allowedHosts).not.toBe(true)

      vi.stubEnv('TYPEFERRY_DEV_HOST', '0.0.0.0')
      const customConfig = resolveApplicationConfig('/workspace/app', {
        development: {
          allowedHosts: ['App.Example.Test'],
          proxyRoutes: [{ pathPrefix: '/api', hostnames: ['api.example.test'] }],
        },
      })
      const customVite = createViteConfig(customConfig, 'develop')
      expect(customVite.server?.host).toBe('0.0.0.0')
      expect(customVite.server?.allowedHosts).toEqual(
        expect.arrayContaining([
          'localhost',
          '.localhost',
          '127.0.0.1',
          '::1',
          'app.example.test',
          'api.example.test',
        ]),
      )
      expect(customVite.server?.allowedHosts).not.toContain('0.0.0.0')
    } finally {
      vi.unstubAllEnvs()
    }
  })
})
