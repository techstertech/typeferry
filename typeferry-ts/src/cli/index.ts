#!/usr/bin/env node

import {
  CLI_USAGE,
} from '../application/cli-arguments'
import { runCli } from './run'
import { NativeCommandInterruptedError } from '../application/native-command'
import {
  formatTemplateReferenceNotice,
  MissingEntryPointsError,
  PACKAGED_AGENT_GUIDE_PATH,
} from '../application/template-reference'

runCli(process.argv.slice(2)).catch((error: unknown) => {
  if (error instanceof NativeCommandInterruptedError) {
    process.exitCode = error.exitCode
    return
  }
  const message = error instanceof Error ? error.message : String(error)
  console.error(message)
  if (!(error instanceof MissingEntryPointsError) && !message.includes(CLI_USAGE)) {
    console.error(CLI_USAGE)
  }
  if (!message.includes(PACKAGED_AGENT_GUIDE_PATH)) {
    console.error(formatTemplateReferenceNotice())
  }
  process.exitCode = 1
})
