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
  ]),
}

/**
 * Digest-pinned lockfile entries whose npm registry metadata sets
 * `hasInstallScript: true` (for example from legacy `gypfile` metadata) even
 * though the exact audited tarball ships no `preinstall`, `install`, or
 * `postinstall` script. Keeping these entries outside
 * `ALLOWED_INSTALL_SCRIPTS` ensures any on-disk lifecycle script in
 * `node_modules` still fails verification.
 */
const ALLOWED_LOCKFILE_NOOP_METADATA = {
  'node_modules/fsevents': {
    version: '2.3.3',
    resolved: 'https://registry.npmjs.org/fsevents/-/fsevents-2.3.3.tgz',
    integrity:
      'sha512-5xoDfX+fL7faATnagmWPpbFtwh/R77WmMMqqHGS65C3vvB0YHrgF+B1YmZ3441tMj5n63k0212XNoJwzlhffQw==',
    optional: true,
    os: ['darwin'],
  },
}

function isAllowedLockfileNoopMetadata(pkgPath, metadata) {
  const expected = ALLOWED_LOCKFILE_NOOP_METADATA[pkgPath]
  if (!expected || !metadata || typeof metadata !== 'object') {
    return false
  }

  const osList = metadata.os
  const matchesOs =
    Array.isArray(osList) &&
    osList.length === expected.os.length &&
    expected.os.every((entry, idx) => osList[idx] === entry)

  return (
    metadata.version === expected.version &&
    metadata.resolved === expected.resolved &&
    metadata.integrity === expected.integrity &&
    metadata.optional === expected.optional &&
    matchesOs
  )
}

const LIFECYCLE_SCRIPT_KEYS = ['preinstall', 'install', 'postinstall']

function collectInstalledInstallScripts(targetDir, allowlist) {
  const nodeModulesDir = path.join(targetDir, 'node_modules')
  if (!fs.existsSync(nodeModulesDir)) {
    return []
  }

  const unexpected = []
  const visitedRealDirs = new Set()

  function inspectPackageDir(pkgDir, normalizedPkgPath) {
    let realPkgDir
    try {
      realPkgDir = fs.realpathSync(pkgDir)
    } catch {
      return
    }
    if (visitedRealDirs.has(realPkgDir)) {
      return
    }
    visitedRealDirs.add(realPkgDir)

    const manifestPath = path.join(pkgDir, 'package.json')
    if (fs.existsSync(manifestPath)) {
      try {
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
        const scripts = manifest?.scripts
        if (scripts && typeof scripts === 'object') {
          const hasLifecycleScript = LIFECYCLE_SCRIPT_KEYS.some(
            key => typeof scripts[key] === 'string' && scripts[key].trim() !== '',
          )
          if (hasLifecycleScript && !allowlist.has(normalizedPkgPath)) {
            unexpected.push(normalizedPkgPath)
          }
        }
      } catch {
        // Ignore unreadable manifests while scanning nested node_modules.
      }
    }

    const nestedNodeModules = path.join(pkgDir, 'node_modules')
    if (fs.existsSync(nestedNodeModules)) {
      walkNodeModules(nestedNodeModules, `${normalizedPkgPath}/node_modules`)
    }
  }

  function walkNodeModules(dir, relativePrefix) {
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }

    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue

      const fullPath = path.join(dir, entry.name)
      const relPath = `${relativePrefix}/${entry.name}`

      if (entry.name.startsWith('@')) {
        let scopedEntries
        try {
          scopedEntries = fs.readdirSync(fullPath, { withFileTypes: true })
        } catch {
          continue
        }
        for (const scoped of scopedEntries) {
          if (scoped.name.startsWith('.')) continue
          if (!scoped.isDirectory() && !scoped.isSymbolicLink()) continue
          inspectPackageDir(
            path.join(fullPath, scoped.name),
            `${relPath}/${scoped.name}`,
          )
        }
        continue
      }

      inspectPackageDir(fullPath, relPath)
    }
  }

  walkNodeModules(nodeModulesDir, 'node_modules')
  return unexpected
}

/**
 * Inspect one lockfile and any installed `node_modules` tree for package
 * lifecycle scripts outside the configured allowlist.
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

  const targetDir = path.join(repoRoot, target)
  const lockfilePath = path.join(targetDir, 'package-lock.json')
  const parsed = JSON.parse(fs.readFileSync(lockfilePath, 'utf8'))
  const packages = parsed.packages ?? {}
  const unexpected = new Set()
  let checked = 0

  for (const [pkgPath, metadata] of Object.entries(packages)) {
    if (!pkgPath || !metadata || metadata.hasInstallScript !== true) continue

    checked += 1
    if (
      !allowlist.has(pkgPath) &&
      !isAllowedLockfileNoopMetadata(pkgPath, metadata)
    ) {
      unexpected.add(pkgPath)
    }
  }

  for (const pkgPath of collectInstalledInstallScripts(targetDir, allowlist)) {
    unexpected.add(pkgPath)
  }

  return { target, checked, unexpected: Array.from(unexpected).sort() }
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
