import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { access, lstat, readdir, readFile, realpath } from 'node:fs/promises'
import path from 'node:path'

import { build } from 'esbuild'

import type { ApplicationTarget, ResolvedApplicationConfig } from './config'

export interface CollectPwaWarmUrlsOptions {
  readonly extra?: readonly string[] | undefined
  readonly rootAssetPatterns?: readonly RegExp[] | undefined
  readonly assetPatterns?: readonly RegExp[] | undefined
  readonly cssAssetExtensions?: readonly string[] | undefined
  readonly excludePatterns?: readonly (string | RegExp)[] | undefined
}

export interface PwaViteResolvedConfig {
  readonly root: string
  readonly build?:
    | {
        readonly outDir?: string | undefined
        readonly sourcemap?: boolean | 'inline' | 'hidden' | undefined
      }
    | undefined
}

export interface PwaVitePluginOptions {
  readonly swEntry: string
  readonly swOutFile?: string | undefined
  readonly revisionDefine?: string | undefined
  readonly warmUrlsDefine?: string | undefined
  readonly revision?:
    | string
    | ((
        outDir: string,
        warmUrls: readonly string[],
      ) => Promise<string> | string)
    | undefined
  readonly warmUrls?: CollectPwaWarmUrlsOptions | undefined
  readonly extraDefines?: Readonly<Record<string, string>> | undefined
  readonly target?: string | readonly string[] | undefined
  readonly sourcemap?: boolean | undefined
}

export interface PwaVitePlugin {
  readonly name: 'typeferry-pwa'
  readonly apply: 'build'
  readonly configResolved: (config: PwaViteResolvedConfig) => void
  readonly closeBundle: () => Promise<void>
}

export interface ResolveBuildRevisionOptions {
  readonly environment?: Readonly<Record<string, string | undefined>> | undefined
  readonly validateSha?: boolean | undefined
  readonly allowFallback?: boolean | undefined
  readonly readCommitArtifact?: (() => Promise<string | null> | string | null) | undefined
  readonly readGitRevision?: (() => Promise<string> | string) | undefined
}

const REVISION_SHA_PATTERN = /^[0-9a-f]{40}$/iu
const WARM_ORIGIN = 'https://typeferry-pwa.invalid'
const SCRIPT_TAG_PATTERN = /<script\b([^>]*)>/giu
const LINK_TAG_PATTERN = /<link\b([^>]*)>/giu
const CSS_URL_PATTERN = /url\(\s*(['"]?)([^)'"]+)\1\s*\)/giu
const SRC_ATTRIBUTE_PATTERN = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')/iu
const REL_ATTRIBUTE_PATTERN = /\brel\s*=\s*(?:"([^"]*)"|'([^']*)')/iu
const HREF_ATTRIBUTE_PATTERN = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/iu
const DEFAULT_CSS_ASSET_EXTENSIONS = ['.woff2'] as const

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath)
    return true
  } catch {
    return false
  }
}

function validateRevision(
  raw: string,
  source: string,
  validateSha: boolean,
): string {
  const revision = raw.trim()
  if (!revision || (validateSha && !REVISION_SHA_PATTERN.test(revision))) {
    throw new Error(`Invalid ${source} revision: ${revision || '(empty)'}`)
  }

  return revision
}

function matchAttribute(attributes: string, pattern: RegExp): string | null {
  const match = pattern.exec(attributes)
  if (!match) {
    return null
  }

  const value = match[1] ?? match[2] ?? ''
  return value.trim()
}

function isCacheableWarmPathname(pathname: string): boolean {
  if (!pathname.startsWith('/assets/')) {
    return false
  }
  if (pathname.startsWith('/.well-known/')) {
    return false
  }
  return !pathname.endsWith('.map') && !pathname.endsWith('.gz')
}

function normalizeWarmAssetPath(
  rawUrl: string,
  basePath = '/',
): string | null {
  const trimmed = rawUrl.trim()
  if (
    !trimmed ||
    trimmed.startsWith('data:') ||
    trimmed.startsWith('blob:')
  ) {
    return null
  }

  try {
    const parsed = new URL(trimmed, `${WARM_ORIGIN}${basePath}`)
    if (parsed.origin !== WARM_ORIGIN) {
      return null
    }
    return isCacheableWarmPathname(parsed.pathname) ? parsed.pathname : null
  } catch {
    return null
  }
}

function resolveContainedPath(
  rootDirectory: string,
  relativePath: string,
): string | null {
  if (relativePath.includes('\0')) {
    return null
  }
  const resolvedRoot = path.resolve(rootDirectory)
  const resolvedTarget = path.resolve(resolvedRoot, relativePath)
  if (!resolvedTarget.startsWith(`${resolvedRoot}${path.sep}`)) {
    return null
  }
  return resolvedTarget
}

async function resolveRealContainedPath(
  rootDirectory: string,
  relativePath: string,
  label: string,
): Promise<string> {
  if (path.isAbsolute(relativePath)) {
    throw new Error(`${label} must be relative to ${rootDirectory}`)
  }
  const candidate = resolveContainedPath(rootDirectory, relativePath)
  if (!candidate) {
    throw new Error(`${label} escapes root directory: ${relativePath}`)
  }
  const canonicalRoot = await realpath(path.resolve(rootDirectory)).catch(() =>
    path.resolve(rootDirectory),
  )
  let current = candidate
  const trailingSegments: string[] = []
  while (!(await fileExists(current))) {
    const parent = path.dirname(current)
    if (parent === current) {
      break
    }
    trailingSegments.unshift(path.basename(current))
    current = parent
  }
  const canonicalBase = await realpath(current).catch(() => current)
  const canonicalCandidate = path.join(canonicalBase, ...trailingSegments)
  if (!canonicalCandidate.startsWith(`${canonicalRoot}${path.sep}`)) {
    throw new Error(`${label} escapes root directory via symlink: ${relativePath}`)
  }
  return canonicalCandidate
}

function isExcludedWarmUrl(
  pathname: string,
  excludePatterns: readonly (string | RegExp)[],
): boolean {
  const basename = path.posix.basename(pathname)

  return excludePatterns.some(pattern => {
    if (typeof pattern === 'string') {
      return pathname.includes(pattern) || basename.includes(pattern)
    }

    pattern.lastIndex = 0
    return pattern.test(pathname) || pattern.test(basename)
  })
}

/**
 * Resolve the application build revision from `COMMIT_SHA`, a root `commit` artifact, or Git `HEAD`.
 */
export async function resolveBuildRevision(
  root: string,
  options: ResolveBuildRevisionOptions = {},
): Promise<string> {
  const validateSha = options.validateSha ?? true
  const environment = options.environment ?? process.env

  if (environment['COMMIT_SHA']) {
    return validateRevision(
      environment['COMMIT_SHA'],
      'COMMIT_SHA',
      validateSha,
    )
  }

  const commitArtifactPath = path.join(root, 'commit')
  const readCommitArtifact =
    options.readCommitArtifact ??
    (async () =>
      existsSync(commitArtifactPath)
        ? readFile(commitArtifactPath, 'utf8')
        : null)

  const commitArtifact = await readCommitArtifact()
  if (commitArtifact) {
    return validateRevision(commitArtifact, 'commit artifact', validateSha)
  }

  const readGitRevision =
    options.readGitRevision ??
    (() =>
      execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }))

  try {
    return validateRevision(await readGitRevision(), 'Git', validateSha)
  } catch (error) {
    if (options.allowFallback) {
      return String(Date.now())
    }
    throw error
  }
}

async function collectRelativeFiles(
  rootDir: string,
  currentDir: string = rootDir,
): Promise<string[]> {
  const entries = await readdir(currentDir, { withFileTypes: true })
  const results: string[] = []

  for (const entry of entries) {
    const fullPath = path.join(currentDir, entry.name)
    if (entry.isDirectory()) {
      results.push(...(await collectRelativeFiles(rootDir, fullPath)))
    } else if (entry.isFile()) {
      results.push(
        path.relative(rootDir, fullPath).split(path.sep).join('/'),
      )
    }
  }

  return results
}

async function computeContentRevision(
  outDir: string,
  warmUrls: readonly string[],
): Promise<string> {
  const hash = createHash('sha256')
  const canonicalOutDir = await realpath(path.resolve(outDir)).catch(() =>
    path.resolve(outDir),
  )

  for (const url of [...warmUrls].sort()) {
    const relPath =
      url === '/' ? 'index.html' : url.replace(/^\/+/u, '')
    const fullPath = resolveContainedPath(outDir, relPath)
    if (!fullPath || !(await fileExists(fullPath))) {
      continue
    }
    const stat = await lstat(fullPath).catch(() => null)
    if (!stat || stat.isSymbolicLink()) {
      continue
    }
    const realFilePath = await realpath(fullPath).catch(() => null)
    if (!realFilePath || !realFilePath.startsWith(`${canonicalOutDir}${path.sep}`)) {
      continue
    }

    hash.update(url)
    hash.update('\0')
    hash.update(await readFile(realFilePath))
    hash.update('\0')
  }

  return hash.digest('hex').slice(0, 16)
}

/**
 * Collect `/index.html`, entrypoint JS/CSS links, contained CSS font dependencies, and matched root PWA assets.
 */
export async function collectPwaShellWarmUrls(
  clientOutputDir: string,
  options: CollectPwaWarmUrlsOptions = {},
): Promise<readonly string[]> {
  const excludePatterns = options.excludePatterns ?? []
  const rootAssetPatterns = options.rootAssetPatterns ?? []
  const assetPatterns = options.assetPatterns ?? []
  const cssAssetExtensions =
    options.cssAssetExtensions ?? DEFAULT_CSS_ASSET_EXTENSIONS
  const urls = new Set<string>()

  const maybeAddUrl = (pathname: string): void => {
    if (!isExcludedWarmUrl(pathname, excludePatterns)) {
      urls.add(pathname)
    }
  }

  maybeAddUrl('/index.html')

  if (!(await fileExists(clientOutputDir))) {
    return Array.from(urls)
  }

  const manifestPath = path.join(clientOutputDir, 'manifest.webmanifest')
  if (await fileExists(manifestPath)) {
    maybeAddUrl('/manifest.webmanifest')
  }

  if (rootAssetPatterns.length > 0) {
    const entries = await readdir(clientOutputDir)
    for (const entry of entries) {
      const matched = rootAssetPatterns.some(pattern => {
        pattern.lastIndex = 0
        return pattern.test(entry)
      })
      if (matched) {
        maybeAddUrl(`/${entry}`)
      }
    }
  }

  if (assetPatterns.length > 0) {
    const relativeFiles = await collectRelativeFiles(clientOutputDir)
    for (const relativeFile of relativeFiles) {
      const matched = assetPatterns.some(pattern => {
        pattern.lastIndex = 0
        return pattern.test(relativeFile)
      })
      if (matched) {
        maybeAddUrl(`/${relativeFile}`)
      }
    }
  }

  const indexHtmlPath = path.join(clientOutputDir, 'index.html')
  if (!(await fileExists(indexHtmlPath))) {
    for (const extraUrl of options.extra ?? []) {
      maybeAddUrl(extraUrl)
    }
    return Array.from(urls).sort()
  }

  const html = await readFile(indexHtmlPath, 'utf8')
  SCRIPT_TAG_PATTERN.lastIndex = 0
  let scriptMatch = SCRIPT_TAG_PATTERN.exec(html)
  while (scriptMatch) {
    const src = matchAttribute(scriptMatch[1] ?? '', SRC_ATTRIBUTE_PATTERN)
    const assetPath = src ? normalizeWarmAssetPath(src) : null
    if (assetPath) {
      maybeAddUrl(assetPath)
    }
    scriptMatch = SCRIPT_TAG_PATTERN.exec(html)
  }

  const stylesheetPaths: string[] = []
  LINK_TAG_PATTERN.lastIndex = 0
  let linkMatch = LINK_TAG_PATTERN.exec(html)
  while (linkMatch) {
    const attrs = linkMatch[1] ?? ''
    const relTokens = (matchAttribute(attrs, REL_ATTRIBUTE_PATTERN) ?? '')
      .toLowerCase()
      .split(/\s+/u)
    const isStylesheet = relTokens.includes('stylesheet')

    if (isStylesheet || relTokens.includes('modulepreload')) {
      const href = matchAttribute(attrs, HREF_ATTRIBUTE_PATTERN)
      const assetPath = href ? normalizeWarmAssetPath(href) : null
      if (assetPath) {
        maybeAddUrl(assetPath)
        if (isStylesheet) {
          stylesheetPaths.push(assetPath)
        }
      }
    }

    linkMatch = LINK_TAG_PATTERN.exec(html)
  }

  for (const cssPathname of stylesheetPaths) {
    const cssFilePath = resolveContainedPath(
      clientOutputDir,
      cssPathname.replace(/^\/+/u, ''),
    )
    if (!cssFilePath || !(await fileExists(cssFilePath))) {
      continue
    }

    const cssContent = await readFile(cssFilePath, 'utf8')
    CSS_URL_PATTERN.lastIndex = 0
    let cssMatch = CSS_URL_PATTERN.exec(cssContent)
    while (cssMatch) {
      const assetPath = normalizeWarmAssetPath(
        cssMatch[2] ?? '',
        cssPathname,
      )
      if (
        assetPath &&
        cssAssetExtensions.some(ext => assetPath.endsWith(ext))
      ) {
        maybeAddUrl(assetPath)
      }
      cssMatch = CSS_URL_PATTERN.exec(cssContent)
    }
  }

  for (const extraUrl of options.extra ?? []) {
    maybeAddUrl(extraUrl)
  }

  return Array.from(urls).sort()
}

/**
 * Bundle the configured PWA service worker into the built client output directory when enabled for the active target.
 */
export async function buildPwaServiceWorker(
  config: ResolvedApplicationConfig,
  target: ApplicationTarget = 'web',
): Promise<void> {
  const pwa = config.build.pwa
  if (!pwa || !pwa.enabled) {
    return
  }

  if (!pwa.targets.includes(target)) {
    return
  }

  const clientOutputDir = path.join(config.root, config.paths.output, 'client')
  const entry = await resolveRealContainedPath(
    config.root,
    pwa.entry,
    'pwa.entry',
  )
  const outfile = await resolveRealContainedPath(
    clientOutputDir,
    pwa.outfile,
    'pwa.outfile',
  )

  const warmUrls = await collectPwaShellWarmUrls(clientOutputDir, {
    ...(pwa.warmUrls.extra ? { extra: pwa.warmUrls.extra } : {}),
    ...(pwa.warmUrls.rootAssetPatterns
      ? { rootAssetPatterns: pwa.warmUrls.rootAssetPatterns }
      : {}),
    ...(pwa.warmUrls.cssAssetExtensions
      ? { cssAssetExtensions: pwa.warmUrls.cssAssetExtensions }
      : {}),
    ...(pwa.warmUrls.excludePatterns
      ? { excludePatterns: pwa.warmUrls.excludePatterns }
      : {}),
  })
  const revision = await resolveBuildRevision(config.root, {
    allowFallback: true,
  })

  await build({
    entryPoints: [entry],
    outfile,
    bundle: true,
    platform: 'browser',
    format: 'iife',
    minify: true,
    sourcemap: config.build.sourceMaps,
    target: config.build.target,
    define: {
      [pwa.revisionDefine]: JSON.stringify(revision),
      [pwa.warmUrlsDefine]: JSON.stringify(warmUrls),
    },
  })
}

/**
 * Create a standalone structural Vite build plugin that discovers built warm assets and bundles a PWA service worker with esbuild.
 */
export function createPwaVitePlugin(
  options: PwaVitePluginOptions,
): PwaVitePlugin {
  let rootDir = process.cwd()
  let outDir = path.resolve(rootDir, 'dist')

  const swOutFile = options.swOutFile ?? 'sw.js'
  const revisionDefine = options.revisionDefine ?? '__COMMIT_HASH__'
  const warmUrlsDefine = options.warmUrlsDefine ?? '__OFFLINE_SHELL_WARM_URLS__'

  return {
    name: 'typeferry-pwa',
    apply: 'build',
    configResolved(config: PwaViteResolvedConfig): void {
      rootDir = config.root
      const configuredOutDir = config.build?.outDir ?? 'dist'
      outDir = path.isAbsolute(configuredOutDir)
        ? configuredOutDir
        : path.resolve(rootDir, configuredOutDir)
    },
    async closeBundle(): Promise<void> {
      const warmUrls = await collectPwaShellWarmUrls(
        outDir,
        options.warmUrls ?? {},
      )

      const revision =
        typeof options.revision === 'string'
          ? options.revision
          : typeof options.revision === 'function'
            ? await options.revision(outDir, warmUrls)
            : await computeContentRevision(outDir, warmUrls)

      const entry = path.isAbsolute(options.swEntry)
        ? await resolveRealContainedPath(
            rootDir,
            path.relative(rootDir, options.swEntry),
            'swEntry',
          )
        : await resolveRealContainedPath(rootDir, options.swEntry, 'swEntry')
      const outfile = await resolveRealContainedPath(
        outDir,
        swOutFile,
        'swOutFile',
      )

      await build({
        entryPoints: [entry],
        outfile,
        bundle: true,
        platform: 'browser',
        format: 'iife',
        minify: true,
        sourcemap: options.sourcemap ?? false,
        target:
          typeof options.target === 'string'
            ? options.target
            : options.target
              ? [...options.target]
              : 'es2022',
        define: {
          [revisionDefine]: JSON.stringify(revision),
          [warmUrlsDefine]: JSON.stringify(warmUrls),
          ...options.extraDefines,
        },
      })
    },
  }
}
