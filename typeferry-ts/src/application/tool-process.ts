import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import path from 'node:path'

const require = createRequire(import.meta.url)

/**
 * Resolves a CLI binary entry inside an installed dependency whose
 * `package.json` `exports` field does not expose `./bin/*` directly, preferring
 * the target application's dependencies before falling back to TypeFerry's own.
 */
export function resolvePackageBinaryFromRoot(
  root: string,
  packageName: string,
  binaryRelativePath: string,
): string {
  try {
    const appRequire = createRequire(path.join(root, 'package.json'))
    const manifestPath = appRequire.resolve(`${packageName}/package.json`)
    return path.join(path.dirname(manifestPath), binaryRelativePath)
  } catch {
    return resolvePackageBinary(packageName, binaryRelativePath)
  }
}

/**
 * Resolves a CLI binary entry inside an installed dependency whose
 * `package.json` `exports` field does not expose `./bin/*` directly.
 */
export function resolvePackageBinary(
  packageName: string,
  binaryRelativePath: string,
): string {
  const manifestPath = require.resolve(`${packageName}/package.json`)
  return path.join(path.dirname(manifestPath), binaryRelativePath)
}

/**
 * Resolves a sibling default-config module emitted beside the compiled CLI.
 */
export function resolveSiblingModule(
  baseName: string,
  importMetaDirectory: string,
  importMetaFile: string,
): string {
  const extension = path.extname(importMetaFile) === '.ts' ? '.ts' : '.js'
  return path.join(importMetaDirectory, `${baseName}${extension}`)
}

/**
 * Checks whether forwarded CLI arguments include a specific flag either as a
 * standalone token (`--flag`) or with an inline assignment (`--flag=value`).
 */
export function hasCliFlag(
  arguments_: readonly string[],
  flags: readonly string[],
): boolean {
  return arguments_.some(argument =>
    flags.some(
      flag => argument === flag || argument.startsWith(`${flag}=`),
    ),
  )
}

/**
 * Checks whether forwarded CLI arguments contain at least one positional
 * target while skipping values bound to `valueFlags`.
 */
export function hasPositionalArgument(
  arguments_: readonly string[],
  valueFlags: ReadonlySet<string>,
): boolean {
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index]
    if (argument === undefined) continue

    if (argument === '--') return index + 1 < arguments_.length
    if (argument.startsWith('-')) {
      if (!argument.includes('=') && valueFlags.has(argument)) {
        index += 1
      }
      continue
    }

    return true
  }

  return false
}

/**
 * Invokes a local binary or Windows `.cmd`/`.bat` wrapper without setting
 * `shell: true` on `child_process.spawn`.
 */
export function createSafeSpawnInvocation(
  executable: string,
  arguments_: readonly string[],
): {
  readonly file: string
  readonly args: string[]
  readonly shell: false
  readonly windowsVerbatimArguments: boolean
} {
  if (/[\r\n\0]/u.test(executable) || arguments_.some(arg => /[\r\n\0]/u.test(arg))) {
    throw new Error('Command arguments must not contain control characters')
  }

  if (process.platform === 'win32' && /\.(?:cmd|bat)$/iu.test(executable)) {
    if (/[%"!]/u.test(executable)) {
      throw new Error('Windows command path must not contain shell expansion characters')
    }
    const quotedExecutable = `"${executable}"`
    const escapedArgs = arguments_.map(arg =>
      arg.length === 0 ? '""' : arg.replace(/[()%!^"<>&|\s]/gu, '^$&'),
    )
    const commandLine = `"${[quotedExecutable, ...escapedArgs].join(' ')}"`
    return {
      file: process.env['ComSpec'] ?? 'cmd.exe',
      args: ['/d', '/s', '/c', commandLine],
      shell: false,
      windowsVerbatimArguments: true,
    }
  }

  return {
    file: executable,
    args: [...arguments_],
    shell: false,
    windowsVerbatimArguments: false,
  }
}

/**
 * Runs a Node.js CLI script with inherited terminal I/O and resolves its
 * process exit code.
 */
export async function runNodeScript(
  scriptPath: string,
  arguments_: readonly string[],
  cwd: string,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, ...arguments_], {
      cwd,
      env: environment,
      stdio: 'inherit',
    })

    child.once('error', reject)
    child.once('exit', (code, signal) => {
      if (signal) {
        resolve(1)
        return
      }
      resolve(code ?? 0)
    })
  })
}
