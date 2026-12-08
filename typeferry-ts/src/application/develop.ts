import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { createWriteStream, type WriteStream } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'

import { context, type BuildContext } from 'esbuild'
import { createServer, type ViteDevServer } from 'vite'

import type { ResolvedApplicationConfig } from './config'
import { createServerBuildOptions } from './server-build'
import {
  assertRequiredEntryPoints,
  formatTemplateReferenceNotice,
  shouldEmitTemplateReferenceNotice,
} from './template-reference'
import { createViteConfig } from './vite-config'

interface ManagedProcess {
  readonly name: string
  readonly process: ChildProcess
}

export const SHUTDOWN_SIGNALS = [
  'SIGUSR2',
  'SIGINT',
  'SIGQUIT',
  'SIGTERM',
  'SIGHUP',
] as const

export function buildServerArguments(
  config: ResolvedApplicationConfig,
  arguments_: readonly string[],
): string[] {
  return [
    '--watch',
    `--env-file=${config.development.serverEnvironmentFile}`,
    path.join(config.paths.output, 'server', 'index.cjs'),
    ...arguments_,
  ]
}

/**
 * Formats the startup banner emitted once `typeferry develop` is listening.
 */
export function formatDevelopStartupBanner(
  clientPort: number,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const baseLine = `TypeFerry application running at http://localhost:${clientPort}/\n`

  return shouldEmitTemplateReferenceNotice(env)
    ? `${baseLine}${formatTemplateReferenceNotice()}\n`
    : baseLine
}

export async function runDevelop(
  config: ResolvedApplicationConfig,
  serverArguments: readonly string[],
): Promise<void> {
  await assertRequiredEntryPoints(config)

  const logStream = createWriteStream(path.join(config.root, 'dev.log'), {
    flags: 'w',
  })
  logStream.write(`--- started ${new Date().toISOString()} ---\n`)

  const vite = await startVite(config)
  const backendCompiler = await startBackendCompiler(config)
  const backend = startBackend(config, serverArguments, logStream)
  process.stdout.write(
    formatDevelopStartupBanner(config.development.clientPort),
  )

  let shuttingDown = false
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return
    shuttingDown = true
    writeTaggedOutput(
      logStream,
      'develop',
      `received ${signal}; shutting down\n`,
    )
    await Promise.all([
      stopProcess({ name: 'backend', process: backend }, logStream),
      backendCompiler.dispose(),
      vite.close(),
    ])
    logStream.end()
  }

  for (const signal of SHUTDOWN_SIGNALS) {
    process.on(signal, () => {
      void shutdown(signal).then(() => {
        process.exit(0)
      })
    })
  }

  backend.once('exit', code => {
    if (!shuttingDown && code !== 0) {
      void shutdown(`backend exit ${code ?? 'unknown'}`).then(() => {
        process.exit(code ?? 1)
      })
    }
  })
}

async function startVite(
  config: ResolvedApplicationConfig,
): Promise<ViteDevServer> {
  const server = await createServer(createViteConfig(config, 'develop'))
  await server.listen()
  return server
}

async function startBackendCompiler(
  config: ResolvedApplicationConfig,
): Promise<BuildContext> {
  const compiler = await context(createServerBuildOptions(config))
  await compiler.rebuild()
  await compiler.watch()
  return compiler
}

const execFileAsync = promisify(execFile)

/**
 * Terminates a child process and its descendant process tree across POSIX
 * process groups and Windows `taskkill`.
 */
export async function terminateProcessTree(
  pid: number,
  signal: NodeJS.Signals,
): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new RangeError(`Invalid process ID: ${String(pid)}`)
  }

  if (process.platform === 'win32') {
    try {
      await execFileAsync('taskkill', ['/pid', String(pid), '/T', '/F'])
    } catch (error: unknown) {
      const code = (error as { code?: string | number }).code
      // Exit code 128 indicates the process tree already exited.
      if (code !== 128 && code !== '128') {
        throw error
      }
    }
    return
  }

  try {
    process.kill(-pid, signal)
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ESRCH' && code !== 'EPERM') {
      throw error
    }

    try {
      process.kill(pid, signal)
    } catch (fallbackError: unknown) {
      if ((fallbackError as NodeJS.ErrnoException).code === 'ESRCH') {
        return
      }
      throw fallbackError
    }
  }
}

function startBackend(
  config: ResolvedApplicationConfig,
  arguments_: readonly string[],
  logStream: WriteStream,
): ChildProcess {
  const child = spawn(
    process.execPath,
    buildServerArguments(config, arguments_),
    {
      cwd: config.root,
      detached: process.platform !== 'win32',
      stdio: ['inherit', 'pipe', 'pipe'],
    },
  )

  child.stdout?.on('data', (chunk: Buffer) =>
    writeTaggedOutput(logStream, 'server', chunk.toString()),
  )
  child.stderr?.on('data', (chunk: Buffer) =>
    writeTaggedOutput(logStream, 'server', chunk.toString()),
  )
  return child
}

function writeTaggedOutput(
  logStream: WriteStream,
  tag: string,
  data: string,
): void {
  const line = `[${tag}] ${data}`
  process.stdout.write(line)
  logStream.write(line)
}

function stopProcess(
  { name, process: child }: ManagedProcess,
  logStream: WriteStream,
): Promise<void> {
  return new Promise(resolveStop => {
    const processId = child.pid
    if (processId === undefined || child.exitCode !== null) {
      resolveStop()
      return
    }

    let completed = false
    const killTimer = setTimeout(() => {
      void terminateProcessTree(processId, 'SIGKILL').finally(finish)
    }, 2_000)
    killTimer.unref()
    const hardTimer = setTimeout(finish, 10_000)
    hardTimer.unref()

    function finish(): void {
      if (!completed) {
        completed = true
        clearTimeout(killTimer)
        clearTimeout(hardTimer)
        resolveStop()
      }
    }

    child.once('exit', finish)
    void terminateProcessTree(processId, 'SIGTERM').catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      writeTaggedOutput(
        logStream,
        'develop',
        `${name} SIGTERM failed: ${message}\n`,
      )
      void terminateProcessTree(processId, 'SIGKILL')
        .catch((killError: unknown) => {
          const killMessage =
            killError instanceof Error ? killError.message : String(killError)
          writeTaggedOutput(
            logStream,
            'develop',
            `${name} SIGKILL failed: ${killMessage}\n`,
          )
        })
        .finally(finish)
    })
  })
}
