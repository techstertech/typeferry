import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { runCli } from '../cli/run'
import { runBuild } from './build'
import { CLI_USAGE } from './cli-arguments'
import { resolveApplicationConfig } from './config'
import { formatDevelopStartupBanner, runDevelop } from './develop'
import {
  assertRequiredEntryPoints,
  DISABLE_TEMPLATE_NOTICE_ENV_VAR,
  formatTemplateReferenceNotice,
  getInstalledTypeFerryVersion,
  getTemplateReferenceUrl,
  MissingEntryPointsError,
  PACKAGED_AGENT_GUIDE_PATH,
  shouldEmitTemplateReferenceNotice,
  TYPEFERRY_REPOSITORY_URL,
} from './template-reference'

const executeFile = promisify(execFile)
const PACKAGE_ROOT = path.resolve(import.meta.dirname, '../..')
const temporaryRoots: string[] = []
const originalCwd = process.cwd()
const originalCi = process.env['CI']
const originalDisableNotice = process.env[DISABLE_TEMPLATE_NOTICE_ENV_VAR]

afterEach(async () => {
  vi.restoreAllMocks()
  process.chdir(originalCwd)

  if (originalCi === undefined) delete process.env['CI']
  else process.env['CI'] = originalCi

  if (originalDisableNotice === undefined) {
    delete process.env[DISABLE_TEMPLATE_NOTICE_ENV_VAR]
  } else {
    process.env[DISABLE_TEMPLATE_NOTICE_ENV_VAR] = originalDisableNotice
  }

  await Promise.all(
    temporaryRoots
      .splice(0)
      .map(root => rm(root, { force: true, recursive: true })),
  )
})

async function createTempDirectory(prefix: string): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix))
  temporaryRoots.push(root)
  return root
}

async function runGit(args: readonly string[], cwd: string): Promise<void> {
  await executeFile('git', args, { cwd })
}

describe('template reference notice and helpers', () => {
  it('reads the installed TypeFerry version from package.json', async () => {
    const manifest = JSON.parse(
      await readFile(path.join(PACKAGE_ROOT, 'package.json'), 'utf8'),
    ) as { readonly version?: unknown }

    expect(getInstalledTypeFerryVersion()).toBe(manifest.version)
  })

  it('formats version-pinned template URLs and falls back to main', () => {
    expect(getTemplateReferenceUrl('0.26.0')).toBe(
      `${TYPEFERRY_REPOSITORY_URL}/tree/v0.26.0/template`,
    )
    expect(getTemplateReferenceUrl('1.0.0-rc.1')).toBe(
      `${TYPEFERRY_REPOSITORY_URL}/tree/v1.0.0-rc.1/template`,
    )
    expect(getTemplateReferenceUrl()).toBe(
      `${TYPEFERRY_REPOSITORY_URL}/tree/v${getInstalledTypeFerryVersion()}/template`,
    )
    expect(getTemplateReferenceUrl('')).toBe(
      `${TYPEFERRY_REPOSITORY_URL}/tree/main/template`,
    )
    expect(getTemplateReferenceUrl('not-a-version')).toBe(
      `${TYPEFERRY_REPOSITORY_URL}/tree/main/template`,
    )
  })

  it('includes both the template URL and bundled offline guide path in notices', () => {
    const notice = formatTemplateReferenceNotice('0.26.0')

    expect(notice).toContain(`${TYPEFERRY_REPOSITORY_URL}/tree/v0.26.0/template`)
    expect(notice).toContain(PACKAGED_AGENT_GUIDE_PATH)
    expect(notice).not.toContain('\n')
  })

  it('suppresses non-error CLI notices only in CI or when opted out', () => {
    expect(shouldEmitTemplateReferenceNotice({})).toBe(true)
    expect(shouldEmitTemplateReferenceNotice({ CI: 'false' })).toBe(true)
    expect(shouldEmitTemplateReferenceNotice({ CI: '0' })).toBe(true)
    expect(shouldEmitTemplateReferenceNotice({ CI: 'true' })).toBe(false)
    expect(shouldEmitTemplateReferenceNotice({ CI: 'TRUE' })).toBe(false)
    expect(shouldEmitTemplateReferenceNotice({ CI: '1' })).toBe(false)
    expect(
      shouldEmitTemplateReferenceNotice({
        [DISABLE_TEMPLATE_NOTICE_ENV_VAR]: '1',
      }),
    ).toBe(false)
    expect(
      shouldEmitTemplateReferenceNotice({
        [DISABLE_TEMPLATE_NOTICE_ENV_VAR]: 'true',
      }),
    ).toBe(false)
  })

  it('validates required application entry points with actionable template guidance', async () => {
    const root = await createTempDirectory('typeferry-entrypoints-')
    const config = resolveApplicationConfig(root)

    let caught: unknown
    try {
      await assertRequiredEntryPoints(config)
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(MissingEntryPointsError)
    expect((caught as MissingEntryPointsError).missingFiles).toEqual([
      'client/index.html',
      'server/index.ts',
    ])
    expect((caught as Error).message).toContain(PACKAGED_AGENT_GUIDE_PATH)

    const backslashConfig = {
      ...config,
      paths: {
        ...config.paths,
        client: 'apps\\web',
        server: 'apps\\api',
      },
    }
    await expect(assertRequiredEntryPoints(backslashConfig)).rejects.toMatchObject({
      missingFiles: ['apps/api/index.ts', 'apps/web/index.html'],
    })

    await mkdir(path.join(root, 'client'), { recursive: true })
    await writeFile(path.join(root, 'client/index.html'), '<!doctype html>\n')

    await expect(assertRequiredEntryPoints(config)).rejects.toThrow(
      /server\/index\.ts/u,
    )
    await expect(
      assertRequiredEntryPoints(config, { includeServer: false }),
    ).resolves.toBeUndefined()

    await mkdir(path.join(root, 'server'), { recursive: true })
    await writeFile(path.join(root, 'server/index.ts'), 'export {}\n')

    await expect(assertRequiredEntryPoints(config)).resolves.toBeUndefined()
  })

  it('formats develop startup banner with template notice unless suppressed', () => {
    const cleanBanner = formatDevelopStartupBanner(8000, {})
    expect(cleanBanner).toContain('TypeFerry application running at http://localhost:8000/')
    expect(cleanBanner).toContain(PACKAGED_AGENT_GUIDE_PATH)

    const ciBanner = formatDevelopStartupBanner(8000, { CI: 'true' })
    expect(ciBanner).toBe('TypeFerry application running at http://localhost:8000/\n')

    const optedOutBanner = formatDevelopStartupBanner(8000, {
      [DISABLE_TEMPLATE_NOTICE_ENV_VAR]: '1',
    })
    expect(optedOutBanner).toBe(
      'TypeFerry application running at http://localhost:8000/\n',
    )
  })

  it('prints usage and template reference notice on help even without package.json', async () => {
    const root = await createTempDirectory('typeferry-help-')
    process.chdir(root)

    let output = ''
    vi.spyOn(process.stdout, 'write').mockImplementation(chunk => {
      output +=
        typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
      return true
    })

    await runCli(['--help'])

    expect(output).toContain(CLI_USAGE)
    expect(output).toContain(PACKAGED_AGENT_GUIDE_PATH)
    expect(output).toContain(getTemplateReferenceUrl(getInstalledTypeFerryVersion()))
  })

  it('prints notice on hooks install unless suppressed by CI or opt-out env', async () => {
    const root = await createTempDirectory('typeferry-hooks-notice-')
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'hooks-notice-app', private: true, type: 'module' }),
    )
    await runGit(['init'], root)
    await runGit(['config', 'user.name', 'TypeFerry Test'], root)
    await runGit(['config', 'user.email', 'test@typeferry.invalid'], root)
    process.chdir(root)

    delete process.env['CI']
    delete process.env[DISABLE_TEMPLATE_NOTICE_ENV_VAR]

    let output = ''
    vi.spyOn(process.stdout, 'write').mockImplementation(chunk => {
      output +=
        typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
      return true
    })

    await runCli(['hooks', 'install'])
    expect(output).toContain(PACKAGED_AGENT_GUIDE_PATH)

    output = ''
    process.env['CI'] = 'true'
    await runCli(['hooks', 'install'])
    expect(output).toBe('')

    delete process.env['CI']
    process.env[DISABLE_TEMPLATE_NOTICE_ENV_VAR] = '1'
    await runCli(['hooks', 'install'])
    expect(output).toBe('')
  })

  it('rejects runBuild and runDevelop before creating artifacts when entry points are missing', async () => {
    const root = await createTempDirectory('typeferry-missing-app-')
    const config = resolveApplicationConfig(root)

    await expect(runBuild(config)).rejects.toThrow(PACKAGED_AGENT_GUIDE_PATH)
    expect(existsSync(path.join(root, 'dist'))).toBe(false)

    await expect(runDevelop(config, [])).rejects.toThrow(
      PACKAGED_AGENT_GUIDE_PATH,
    )
    expect(existsSync(path.join(root, 'dev.log'))).toBe(false)
  })
})
