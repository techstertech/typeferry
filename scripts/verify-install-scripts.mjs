#!/usr/bin/env node
/**
 * Guard npm lockfiles against unexpected package lifecycle scripts.
 *
 * Supply-chain attacks frequently inject `postinstall` scripts into newly
 * added or compromised transitive dependencies. Any package marked with
 * `hasInstallScript: true` in a tracked lockfile must appear in the explicit
 * allowlist below so changes receive deliberate review.
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_REPO_ROOT = path.resolve(SCRIPT_DIR, '..')

/**
 * Explicit per-project allowlist of lockfile package paths that are permitted
 * to carry `hasInstallScript: true`.
 */
const ALLOWED_INSTALL_SCRIPTS = {
  'typeferry-ts': new Set([
    'node_modules/esbuild',
  ]),
  template: new Set([
    'node_modules/esbuild',
    'node_modules/fsevents',
    'node_modules/mongodb-memory-server',
    'node_modules/unrs-resolver',
    'node_modules/vite/node_modules/fsevents',
  ]),
}

/**
 * Inspect one lockfile and return any package paths with `hasInstallScript`
 * outside the configured allowlist.
 *
 * @param {string} repoRoot
 * @param {string} target
 * @returns {{ target: string, checked: number, unexpected: string[] }}
 */
function verifyTarget(repoRoot, target) {
  const allowlist = ALLOWED_INSTALL_SCRIPTS[target]

  if (!allowlist) {
    throw new Error(`Unknown install-script verification target: ${target}`)
  }

  const lockfilePath = path.join(repoRoot, target, 'package-lock.json')
  const parsed = JSON.parse(fs.readFileSync(lockfilePath, 'utf8'))
  const packages = parsed.packages ?? {}
  const unexpected = []
  let checked = 0

  for (const [pkgPath, metadata] of Object.entries(packages)) {
    if (!pkgPath || !metadata || metadata.hasInstallScript !== true) continue

    checked += 1
    if (!allowlist.has(pkgPath)) {
      unexpected.push(pkgPath)
    }
  }

  unexpected.sort()
  return { target, checked, unexpected }
}

function main() {
  const repoRoot = process.env.TYPEFERRY_REPO_ROOT
    ? path.resolve(process.env.TYPEFERRY_REPO_ROOT)
    : DEFAULT_REPO_ROOT
  const requestedTargets = process.argv.slice(2)
  const targets =
    requestedTargets.length > 0
      ? requestedTargets
      : Object.keys(ALLOWED_INSTALL_SCRIPTS)

  let failed = false

  for (const target of targets) {
    const result = verifyTarget(repoRoot, target)

    if (result.unexpected.length > 0) {
      failed = true
      console.error(
        `Unexpected npm install scripts in ${result.target}/package-lock.json: ${result.unexpected.join(', ')}`,
      )
    } else {
      console.log(
        `Verified ${result.target}/package-lock.json (${result.checked} allowlisted install scripts, 0 unexpected)`,
      )
    }
  }

  if (failed) {
    process.exitCode = 1
  }
}

main()
