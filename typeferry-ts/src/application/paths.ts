import { existsSync } from 'node:fs'
import { access } from 'node:fs/promises'
import path from 'node:path'

const PACKAGE_MANIFEST_FILENAME = 'package.json'

export async function findApplicationRoot(start: string): Promise<string> {
  let candidate = path.resolve(start)

  while (true) {
    try {
      await access(path.join(candidate, PACKAGE_MANIFEST_FILENAME))
      return candidate
    } catch {
      const parent = path.dirname(candidate)
      if (parent === candidate) {
        throw new Error(
          `Could not find an application package.json from ${start}`,
        )
      }
      candidate = parent
    }
  }
}

/**
 * Walks upward from `startDirectory` to the nearest `package.json` directory
 * (inclusive) and returns `true` as soon as `predicate` matches a directory.
 */
export function walkApplicationDirectory(
  startDirectory: string,
  predicate: (directory: string) => boolean,
): boolean {
  let candidate = path.resolve(startDirectory)

  while (true) {
    if (predicate(candidate)) return true

    // Stop at the nearest application manifest so unrelated parent folders
    // outside the application cannot override zero-config behavior.
    if (existsSync(path.join(candidate, PACKAGE_MANIFEST_FILENAME))) {
      return false
    }

    const parent = path.dirname(candidate)
    if (parent === candidate) return false
    candidate = parent
  }
}
