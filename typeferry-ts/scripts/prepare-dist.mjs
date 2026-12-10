import {
  access,
  chmod,
  copyFile,
  mkdir,
  readdir,
  readFile,
  stat,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const DIST_DIR = new URL('../dist/', import.meta.url)
const PACKAGE_JSON_PATH = new URL('../package.json', import.meta.url)
const APPLICATION_DEVELOPMENT_GUIDE_PATH = new URL(
  '../../docs/agents/application-development.md',
  import.meta.url,
)
const TYPEFERRY_REPOSITORY_URL = 'https://github.com/techstertech/typeferry'
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u
const MARKDOWN_LINK_PATTERN = /(\[[^\]]+\]\()([^)\s]+)((?:\s+"[^"]*")?\))/gu
const FENCE_OPEN_PATTERN = /^[ ]{0,3}(`{3,}|~{3,})/u
const FROM_SPECIFIER_PATTERN = /(from\s+['"])(\.\.?\/[^'"]+)(['"])/g
const DYNAMIC_IMPORT_PATTERN = /(import\s*\(\s*['"])(\.\.?\/[^'"]+)(['"]\s*\))/g

/**
 * Adds `.js` to relative ESM specifiers in published artifacts and emits
 * packaged documentation assets so consumers and agents can inspect them offline.
 */
async function main() {
  await rewriteDirectory(DIST_DIR)
  await copyFile(new URL('../src/minimongo/README.md', import.meta.url), new URL('minimongo/README.md', DIST_DIR))
  await copyFile(new URL('../src/minimongo/NOTICE.md', import.meta.url), new URL('minimongo/NOTICE.md', DIST_DIR))
  await mkdir(new URL('tsconfig/', DIST_DIR), { recursive: true })
  await copyFile(new URL('../src/tsconfig/base.json', import.meta.url), new URL('tsconfig/base.json', DIST_DIR))
  await copyFile(new URL('../src/tsconfig/config.json', import.meta.url), new URL('tsconfig/config.json', DIST_DIR))

  const manifest = JSON.parse(await readFile(PACKAGE_JSON_PATH, 'utf8'))
  const sourceGuide = await readFile(APPLICATION_DEVELOPMENT_GUIDE_PATH, 'utf8')
  const packagedGuide = renderPackagedAgentGuide(sourceGuide, manifest.version)
  await writeFile(new URL('AGENTS.md', DIST_DIR), packagedGuide, 'utf8')

  await chmod(new URL('cli/index.js', DIST_DIR), 0o755)
}

/**
 * Renders the consumer agent guide for `dist/AGENTS.md`, prepending a
 * version-pinned template reference banner and rewriting relative repository
 * links to version-pinned GitHub URLs.
 */
export function renderPackagedAgentGuide(sourceMarkdown, version) {
  if (typeof version !== 'string' || !SEMVER_PATTERN.test(version)) {
    throw new Error(`Invalid package version for packaged AGENTS.md: ${String(version)}`)
  }

  const tag = `v${version}`
  const templateUrl = `${TYPEFERRY_REPOSITORY_URL}/tree/${tag}/template`
  const banner = [
    '> **Reference implementation (`typeferry@' + version + '`):** Use the',
    `> official application template at <${templateUrl}> as the authoritative`,
    '> structural and workflow reference when creating or modifying a TypeFerry',
    '> application. This file (`node_modules/typeferry/dist/AGENTS.md`) is the',
    '> bundled offline consumer application guide.',
    '',
  ].join('\n')

  const rewrittenLines = rewriteMarkdownLinksOutsideFences(sourceMarkdown, tag)

  return `${banner}\n${rewrittenLines}`
}

function rewriteMarkdownLinksOutsideFences(sourceMarkdown, tag) {
  const lines = sourceMarkdown.split('\n')
  let activeFence = null

  const rewritten = lines.map(line => {
    const trimmedLine = line.replace(/\r$/u, '')
    if (activeFence !== null) {
      if (isClosingFence(trimmedLine, activeFence)) {
        activeFence = null
      }
      return line
    }

    const fenceMatch = FENCE_OPEN_PATTERN.exec(trimmedLine)
    if (fenceMatch !== null) {
      activeFence = fenceMatch[1]
      return line
    }

    return line.replace(
      MARKDOWN_LINK_PATTERN,
      (fullMatch, prefix, rawTarget, suffix) => {
        if (
          rawTarget.startsWith('http://') ||
          rawTarget.startsWith('https://') ||
          rawTarget.startsWith('mailto:') ||
          rawTarget.startsWith('#')
        ) {
          return fullMatch
        }

        const hashIndex = rawTarget.indexOf('#')
        const targetPath = hashIndex === -1 ? rawTarget : rawTarget.slice(0, hashIndex)
        const fragment = hashIndex === -1 ? '' : rawTarget.slice(hashIndex)

        if (path.posix.isAbsolute(targetPath)) {
          throw new Error(`Relative Markdown link must not be absolute: ${rawTarget}`)
        }

        const normalized = path.posix.normalize(path.posix.join('docs/agents', targetPath))
        if (normalized === '..' || normalized.startsWith('../')) {
          throw new Error(`Relative Markdown link escapes repository root: ${rawTarget}`)
        }

        const cleanPath = normalized.replace(/\/+$/u, '')
        const isDirectory = targetPath.endsWith('/') || cleanPath === '.'
        const kind = isDirectory ? 'tree' : 'blob'
        const urlPath = cleanPath === '.' ? '' : `/${cleanPath}`

        return `${prefix}${TYPEFERRY_REPOSITORY_URL}/${kind}/${tag}${urlPath}${fragment}${suffix}`
      },
    )
  })

  return rewritten.join('\n')
}

function isClosingFence(line, openingFence) {
  const fenceChar = openingFence[0]
  const trimmed = line.trimStart()
  if (line.length - trimmed.length > 3) return false
  let count = 0
  while (count < trimmed.length && trimmed[count] === fenceChar) {
    count += 1
  }
  return count >= openingFence.length && trimmed.slice(count).trim() === ''
}

async function rewriteDirectory(directoryUrl) {
  const entries = await readdir(directoryUrl)

  for (const entry of entries) {
    const entryUrl = new URL(entry, directoryUrl)
    const entryStats = await stat(entryUrl)
    if (entryStats.isDirectory()) {
      await rewriteDirectory(new URL(`${entry}/`, directoryUrl))
    }
    else if (shouldRewrite(entry)) await rewriteFile(entryUrl)
  }
}

function shouldRewrite(fileName) {
  return fileName.endsWith('.js') || fileName.endsWith('.d.ts')
}

async function rewriteFile(fileUrl) {
  const source = await readFile(fileUrl, 'utf8')
  const rewritten = await rewriteRelativeSpecifiers(
    source,
    fileURLToPath(fileUrl),
  )

  if (rewritten !== source) await writeFile(fileUrl, rewritten)
}

async function rewriteRelativeSpecifiers(source, filePath) {
  const replacements = await getReplacementMap(source, filePath)
  return rewritePattern(rewritePattern(source, FROM_SPECIFIER_PATTERN, replacements), DYNAMIC_IMPORT_PATTERN, replacements)
}

async function getReplacementMap(source, filePath) {
  const specifiers = new Set()
  collectSpecifiers(source, FROM_SPECIFIER_PATTERN, specifiers)
  collectSpecifiers(source, DYNAMIC_IMPORT_PATTERN, specifiers)

  const entries = await Promise.all(
    [...specifiers].map(async specifier => [
      specifier,
      await resolvePublishedSpecifier(filePath, specifier),
    ]),
  )

  return new Map(entries)
}

function collectSpecifiers(source, pattern, output) {
  for (const [, , specifier] of source.matchAll(pattern)) output.add(specifier)
}

function rewritePattern(source, pattern, replacements) {
  return source.replace(pattern, (fullMatch, prefix, specifier, suffix) => {
    return `${prefix}${replacements.get(specifier) ?? specifier}${suffix}`
  })
}

async function resolvePublishedSpecifier(filePath, specifier) {
  if (path.extname(specifier)) return specifier

  const absoluteBase = path.resolve(path.dirname(filePath), specifier)
  if (await exists(`${absoluteBase}.js`)) return `${specifier}.js`
  if (await exists(path.join(absoluteBase, 'index.js'))) return `${specifier}/index.js`
  return `${specifier}.js`
}

async function exists(targetPath) {
  try {
    await access(targetPath)
    return true
  } catch {
    return false
  }
}

const currentFilePath = fileURLToPath(import.meta.url)
const entryPath = process.argv[1] ? path.resolve(process.argv[1]) : ''

if (
  entryPath === currentFilePath &&
  path.basename(entryPath) === 'prepare-dist.mjs'
) {
  main().catch(error => {
    console.error(error)
    process.exitCode = 1
  })
}
