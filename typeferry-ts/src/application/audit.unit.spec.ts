import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  assessNodeSecurity,
  auditNodeRuntime,
  NODE_RELEASE_INDEX_URL,
  runApplicationAudit,
  runPackageAudit,
  type AuditAttempt,
} from './audit'
import { resolveApplicationConfig } from './config'

describe('assessNodeSecurity', () => {
  const sampleReleases = [
    { version: 'v24.19.1-rc.0', security: true },
    { version: 'v24.19.0', security: false },
    { version: 'v24.18.0', security: true },
    { version: 'v24.17.0', security: false },
    { version: 'v22.99.0', security: true },
  ] as const

  it('passes when the pinned version meets the same-major security floor', () => {
    expect(assessNodeSecurity('24.19.0', sampleReleases)).toEqual({
      version: '24.19.0',
      securityVersion: '24.18.0',
      vulnerable: false,
    })
  })

  it('flags versions older than the latest stable security release and ignores prereleases', () => {
    expect(assessNodeSecurity('24.17.0', sampleReleases)).toEqual({
      version: '24.17.0',
      securityVersion: '24.18.0',
      vulnerable: true,
    })
  })

  it('throws when the version is not present or no same-major security release exists', () => {
    expect(() => assessNodeSecurity('24.16.0', sampleReleases)).toThrow(
      'Node.js 24.16.0 is not an exact published release.',
    )
    expect(() =>
      assessNodeSecurity('20.1.0', [{ version: 'v20.1.0', security: false }]),
    ).toThrow('No security release metadata for Node.js 20.x.')
  })

  it('enforces the Node.js 26.15.1 security floor for CVE-2026-143945 even when upstream metadata marks it false', () => {
    const node26Releases = [
      { version: 'v26.15.1', security: false },
      { version: 'v26.15.0', security: true },
      { version: 'v26.5.1', security: false },
    ] as const

    expect(assessNodeSecurity('26.15.0', node26Releases)).toEqual({
      version: '26.15.0',
      securityVersion: '26.15.1',
      vulnerable: true,
    })

    expect(assessNodeSecurity('26.15.1', node26Releases)).toEqual({
      version: '26.15.1',
      securityVersion: '26.15.1',
      vulnerable: false,
    })

    expect(
      assessNodeSecurity('26.15.1', [
        { version: 'v26.16.0', security: true },
        ...node26Releases,
      ]),
    ).toEqual({
      version: '26.15.1',
      securityVersion: '26.16.0',
      vulnerable: true,
    })
  })
})

describe('auditNodeRuntime', () => {
  it('fetches the official release index with cache disabled and evaluates the floor', async () => {
    let requestedUrl = ''
    let requestedCache: RequestCache | undefined

    const assessment = await auditNodeRuntime('24.19.0', {
      fetchImpl: async (input, init) => {
        requestedUrl = typeof input === 'string' ? input : input.toString()
        requestedCache = init?.cache
        return new Response(
          JSON.stringify([
            { version: 'v24.19.0', security: true },
            { version: 'v24.18.0', security: false },
          ]),
          { status: 200 },
        )
      },
    })

    expect(requestedUrl).toBe(NODE_RELEASE_INDEX_URL)
    expect(requestedCache).toBe('no-store')
    expect(assessment.vulnerable).toBe(false)
  })

  it('fails closed when the release index returns a non-OK HTTP status', async () => {
    await expect(
      auditNodeRuntime('24.19.0', {
        fetchImpl: async () => new Response('unavailable', { status: 503 }),
      }),
    ).rejects.toThrow('Node release index returned HTTP 503.')
  })

  it.each([
    [],
    {},
    [{ version: 'v24.19.0', security: 'true' }],
    [{ version: '24.19.0', security: true }],
    [{ version: 'v27.0.0-alpha..1', security: false }],
  ])('rejects malformed Node release metadata: %j', async (body) => {
    await expect(
      auditNodeRuntime('24.19.0', {
        fetchImpl: async () => Response.json(body),
      }),
    ).rejects.toThrow()
  })
})

describe('runPackageAudit', () => {
  it('returns zero when npm audit reports zero vulnerabilities', () => {
    const messages: string[] = []
    const status = runPackageAudit(
      () => ({
        status: 0,
        stdout: JSON.stringify({ metadata: { vulnerabilities: { total: 0 } } }),
        stderr: '',
      }),
      (message) => messages.push(message),
    )

    expect(status).toBe(0)
    expect(messages).toHaveLength(1)
  })

  it('returns one when vulnerabilities exist', () => {
    const status = runPackageAudit(
      () => ({
        status: 1,
        stdout: JSON.stringify({ metadata: { vulnerabilities: { total: 2 } } }),
        stderr: '',
      }),
      () => {},
    )

    expect(status).toBe(1)
  })

  it('retries transient registry errors up to maxAttempts and succeeds on recovery', () => {
    const attempts: AuditAttempt[] = [
      {
        status: 1,
        stdout: JSON.stringify({ error: { code: 'FETCH_ERROR' } }),
        stderr: '',
      },
      {
        status: 0,
        stdout: JSON.stringify({ metadata: { vulnerabilities: { total: 0 } } }),
        stderr: '',
      },
    ]
    let index = 0
    const messages: string[] = []

    const status = runPackageAudit(
      () => attempts[index++]!,
      (message) => messages.push(message),
      { maxAttempts: 3 },
    )

    expect(status).toBe(0)
    expect(messages[0]).toContain('retrying with a fresh connection')
  })

  it('fails closed when transient errors exhaust maxAttempts', () => {
    const messages: string[] = []
    const status = runPackageAudit(
      () => ({
        status: null,
        stdout: '',
        stderr: '',
        failureCode: 'ETIMEDOUT',
      }),
      (message) => messages.push(message),
      { maxAttempts: 2 },
    )

    expect(status).toBe(1)
    expect(messages.at(-1)).toContain(
      'Package security audit failed: a current, complete audit report is required.',
    )
  })
})

describe('runApplicationAudit', () => {
  it('audits declared Node.js runtime and package dependencies against config.root', async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'typeferry-audit-'))
    try {
      await writeFile(
        path.join(workspace, 'package.json'),
        JSON.stringify({
          name: 'sample-app',
          version: '1.0.0',
          engines: { node: '24.19.0' },
        }),
      )
      const config = resolveApplicationConfig(workspace)
      const logs: string[] = []

      const status = await runApplicationAudit(config, {
        fetchImpl: async () =>
          new Response(
            JSON.stringify([{ version: 'v24.19.0', security: true }]),
            { status: 200 },
          ),
        executeAudit: () => ({
          status: 0,
          stdout: JSON.stringify({ metadata: { vulnerabilities: { total: 0 } } }),
          stderr: '',
        }),
        write: (message) => logs.push(message),
      })

      expect(status).toBe(0)
      expect(logs).toEqual([
        'Auditing declared Node.js runtime...',
        'Node.js 24.19.0 meets the 24.19.0 security-release floor.',
        'Auditing root project...',
        expect.stringContaining('"total":0'),
      ])
    } finally {
      await rm(workspace, { force: true, recursive: true })
    }
  })
})
