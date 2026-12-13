import { runApplicationAudit } from '../application/audit'
import { runBuild } from '../application/build'
import { runClean } from '../application/clean'
import { CLI_USAGE, parseCliArguments } from '../application/cli-arguments'
import { loadApplicationConfig } from '../application/config'
import { runDevelop } from '../application/develop'
import { runFormat } from '../application/format'
import { installHooks, runHook, uninstallHooks } from '../application/hooks'
import { runLint } from '../application/lint'
import { runMigrateCreate } from '../application/migrate'
import { runNative } from '../application/native'
import {
  prepareIosRelease,
  runIosCleanReleases,
  runIosRelease,
  runIosUpload,
  verifyNativeBridge,
} from '../application/native-release'
import { runNativeSimulator } from '../application/native-simulator'
import { runPackageRuntime } from '../application/package-runtime'
import { findApplicationRoot } from '../application/paths'
import { runTests } from '../application/run-tests'
import { runClientSmoke } from '../application/smoke-client'
import {
  formatTemplateReferenceNotice,
  shouldEmitTemplateReferenceNotice,
} from '../application/template-reference'
import { runTypecheck } from '../application/typecheck'

export async function runCli(arguments_: readonly string[]): Promise<void> {
  const parsed = parseCliArguments(arguments_)

  if (parsed.command === 'help') {
    process.stdout.write(`${CLI_USAGE}\n${formatTemplateReferenceNotice()}\n`)
    return
  }

  const root = await findApplicationRoot(process.cwd())
  const config = await loadApplicationConfig(root)

  if (parsed.command === 'build') {
    await runBuild(config, parsed.target)
    return
  }

  if (parsed.command === 'clean') {
    await runClean(config, { cacheOnly: parsed.cacheOnly })
    return
  }

  if (parsed.command === 'typecheck') {
    const exitCode = await runTypecheck(config, {
      groups: parsed.groups,
      files: parsed.files,
      changed: parsed.changed,
      staged: parsed.staged,
      failFast: parsed.failFast,
      ...(parsed.base !== undefined ? { base: parsed.base } : {}),
      ...(parsed.concurrency !== undefined
        ? { concurrency: parsed.concurrency }
        : {}),
      ...(parsed.engine !== undefined ? { engine: parsed.engine } : {}),
      ...(parsed.cache !== undefined ? { cache: parsed.cache } : {}),
      cwd: process.cwd(),
      tscArguments: parsed.tscArguments,
    })
    if (exitCode !== 0) process.exitCode = exitCode
    return
  }

  if (parsed.command === 'audit') {
    const exitCode = await runApplicationAudit(config, {
      skipNode: parsed.skipNode,
      skipPackages: parsed.skipPackages,
      ...(parsed.maxAttempts !== undefined
        ? { maxAttempts: parsed.maxAttempts }
        : {}),
    })
    if (exitCode !== 0) process.exitCode = exitCode
    return
  }

  if (parsed.command === 'package-runtime') {
    await runPackageRuntime(config, {
      output: parsed.output,
      roots: parsed.roots,
      ...(parsed.source !== undefined ? { source: parsed.source } : {}),
      ...(parsed.rootsFile !== undefined
        ? { rootsFile: parsed.rootsFile }
        : {}),
    })
    return
  }

  if (parsed.command === 'smoke') {
    await runClientSmoke(config, {
      ...(parsed.dir !== undefined ? { dir: parsed.dir } : {}),
      ...(parsed.settleMs !== undefined ? { settleMs: parsed.settleMs } : {}),
      ...(parsed.fatalHeading !== undefined
        ? { fatalHeading: parsed.fatalHeading }
        : {}),
    })
    return
  }

  if (parsed.command === 'migrate') {
    await runMigrateCreate(config, {
      name: parsed.name,
      ...(parsed.dir !== undefined ? { dir: parsed.dir } : {}),
      ...(parsed.importPath !== undefined
        ? { importPath: parsed.importPath }
        : {}),
      ...(parsed.symbol !== undefined ? { symbol: parsed.symbol } : {}),
    })
    return
  }

  if (parsed.command === 'native') {
    switch (parsed.action) {
      case 'devices':
      case 'doctor':
      case 'run':
      case 'logs':
      case 'screenshot':
        if (!await runNativeSimulator(config, parsed)) process.exitCode = 1
        break
      case 'verify-bridge': {
        const result = await verifyNativeBridge(config)
        process.stdout.write(
          `Verified native bridge (${result.bytes} bytes): ios/App/App/TypeFerryNative.swift\n`,
        )
        break
      }
      case 'prepare-release':
        await prepareIosRelease(config, {
          buildNumber: parsed.buildNumber,
          outputDir: parsed.outputDir,
          skipBuild: parsed.skipBuild,
        })
        break
      case 'release':
        await runIosRelease(config, {
          buildNumber: parsed.buildNumber,
          outputDir: parsed.outputDir,
          skipBuild: parsed.skipBuild,
          xcodebuildArguments: parsed.xcodebuildArguments,
        })
        break
      case 'upload':
        await runIosUpload(config, {
          releaseDir: parsed.releaseDir,
          outputDir: parsed.outputDir,
          force: parsed.force,
          xcodebuildArguments: parsed.xcodebuildArguments,
        })
        break
      case 'clean-releases':
        await runIosCleanReleases(config, {
          keep: parsed.keep,
          outputDir: parsed.outputDir,
          dryRun: parsed.dryRun,
        })
        break
      default:
        await runNative(config, parsed.action)
    }
    return
  }

  if (parsed.command === 'develop') {
    await runDevelop(config, parsed.serverArguments)
    return
  }

  if (parsed.command === 'lint') {
    const exitCode = await runLint(config, {
      cache: parsed.cache,
      eslintArguments: parsed.eslintArguments,
      fix: parsed.fix,
    })
    if (exitCode !== 0) process.exitCode = exitCode
    return
  }

  if (parsed.command === 'format') {
    const exitCode = await runFormat(config, {
      check: parsed.check,
      prettierArguments: parsed.prettierArguments,
    })
    if (exitCode !== 0) process.exitCode = exitCode
    return
  }

  if (parsed.command === 'hooks') {
    switch (parsed.action) {
      case 'install': {
        const result = await installHooks(config, { force: parsed.force })
        if (result.installed && shouldEmitTemplateReferenceNotice()) {
          process.stdout.write(`${formatTemplateReferenceNotice()}\n`)
        }
        break
      }
      case 'uninstall':
        await uninstallHooks(config)
        break
      case 'run': {
        const exitCode = await runHook(config, {
          hook: parsed.hook,
          format: parsed.format,
          lint: parsed.lint,
          typecheck: parsed.typecheck,
          hookArguments: parsed.hookArguments,
        })
        if (exitCode !== 0) process.exitCode = exitCode
        break
      }
    }
    return
  }

  if (parsed.command === 'pre-commit') {
    const exitCode = await runHook(config, {
      hook: 'pre-commit',
      format: parsed.format,
      lint: parsed.lint,
      typecheck: parsed.typecheck,
      hookArguments: parsed.hookArguments,
    })
    if (exitCode !== 0) process.exitCode = exitCode
    return
  }

  await runTests(config, parsed.project, parsed.watch, parsed.testArguments)
}
