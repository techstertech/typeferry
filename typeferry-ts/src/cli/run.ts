import { runBuild } from '../application/build'
import { parseCliArguments } from '../application/cli-arguments'
import { loadApplicationConfig } from '../application/config'
import { runDevelop } from '../application/develop'
import { runFormat } from '../application/format'
import { installHooks, runHook, uninstallHooks } from '../application/hooks'
import { runLint } from '../application/lint'
import { runNative } from '../application/native'
import { runNativeSimulator } from '../application/native-simulator'
import { findApplicationRoot } from '../application/paths'
import { runTests } from '../application/run-tests'
import {
  formatTemplateReferenceNotice,
  shouldEmitTemplateReferenceNotice,
} from '../application/template-reference'
import { CLI_USAGE } from '../application/cli-arguments'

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

  if (parsed.command === 'native') {
    switch (parsed.action) {
      case 'devices':
      case 'doctor':
      case 'run':
      case 'logs':
      case 'screenshot':
        if (!await runNativeSimulator(config, parsed)) process.exitCode = 1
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
