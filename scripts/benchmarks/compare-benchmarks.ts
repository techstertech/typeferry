import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'

import {
  compareBenchmarkReports,
  renderComparisonMarkdown,
} from './report-generator.ts'
import type { BenchmarkRunReport } from './types.ts'
import { BENCHMARK_SCHEMA_VERSION } from './types.ts'

async function loadReport(filePath: string): Promise<BenchmarkRunReport> {
  const absolutePath = path.resolve(filePath)
  const raw = await readFile(absolutePath, 'utf8')
  const parsed: unknown = JSON.parse(raw)

  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    (parsed as { schemaVersion?: unknown }).schemaVersion !== BENCHMARK_SCHEMA_VERSION
  ) {
    throw new Error(
      `Invalid benchmark report schema in ${filePath}: expected schemaVersion=${BENCHMARK_SCHEMA_VERSION}`,
    )
  }

  return parsed as BenchmarkRunReport
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  let markdownOutPath: string | undefined
  const positional: string[] = []

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (!arg) continue
    if (arg === '--markdown') {
      markdownOutPath = args[i + 1]
      i += 1
    } else {
      positional.push(arg)
    }
  }

  const [baselinePath, candidatePath] = positional
  if (!baselinePath || !candidatePath) {
    console.error(
      'Usage: node scripts/benchmarks/compare-benchmarks.ts <baseline.json> <candidate.json> [--markdown <out.md>]',
    )
    process.exitCode = 1
    return
  }

  const [baseline, candidate] = await Promise.all([
    loadReport(baselinePath),
    loadReport(candidatePath),
  ])

  const comparison = compareBenchmarkReports(baseline, candidate)
  const markdown = renderComparisonMarkdown(comparison)

  if (markdownOutPath) {
    await writeFile(path.resolve(markdownOutPath), markdown, 'utf8')
  }

  process.stdout.write(`${markdown}\n`)
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
