import { spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import path from 'node:path'

import { z } from 'zod'

import type { ResolvedApplicationConfig } from './config'

/** Official Node.js release index audited for same-major security floors. */
export const NODE_RELEASE_INDEX_URL = 'https://nodejs.org/dist/index.json'

/**
 * Explicit same-major security floors for vulnerabilities whose fixed release
 * (such as Node.js 26.15.1 for CVE-2026-143945) is not yet flagged with
 * `security: true` in the upstream Node.js release index.
 */
const KNOWN_NODE_SECURITY_FLOORS = new Map<string, string>([['26', '26.15.1']])

/** Maximum attempts used when retrying transient npm registry failures. */
export const MAX_AUDIT_ATTEMPTS = 12

const RELEASE_TIMEOUT_MS = 10_000
const FETCH_TIMEOUT_MS = 15_000
const PROCESS_TIMEOUT_MS = FETCH_TIMEOUT_MS + 10_000
const MAX_REPORT_BYTES = 10 * 1024 * 1024

const TRANSIENT_CODES = new Set([
  'FETCH_ERROR',
  'ETIMEDOUT',
  'ENOTFOUND',
  'ECONNRESET',
  'ECONNREFUSED',
  'EAI_AGAIN',
])

const ExactVersionSchema = z.string().regex(/^\d+\.\d+\.\d+$/u)
const ReleaseIndexSchema = z
  .array(
    z.object({
      version: z.string().refine(isNodeReleaseVersion),
      security: z.boolean(),
    }),
  )
  .nonempty()

const ManifestSchema = z.object({
  engines: z.object({ node: ExactVersionSchema }),
})

const ReportSchema = z.object({
  metadata: z.object({
    vulnerabilities: z.object({ total: z.number().int().nonnegative() }),
  }),
  error: z.never().optional(),
})

const FailureSchema = z.object({
  message: z.string().optional(),
  error: z.object({ code: z.string().optional() }).optional(),
})

/** Metadata entry describing one published Node.js release. */
export type NodeRelease = z.infer<typeof ReleaseIndexSchema>[number]

/** Result of evaluating a pinned Node.js version against security releases. */
export interface NodeSecurityAssessment {
  readonly version: string
  readonly securityVersion: string
  readonly vulnerable: boolean
}

/** Result produced by invoking `npm audit` once. */
export interface AuditAttempt {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
  readonly failureCode?: string | undefined
}

/** Options accepted by {@link auditNodeRuntime}. */
export interface AuditNodeRuntimeOptions {
  readonly fetchImpl?: typeof fetch
  readonly timeoutMs?: number
}

/** Options accepted by {@link runPackageAudit}. */
export interface RunPackageAuditOptions {
  readonly cwd?: string
  readonly maxAttempts?: number
}

/** Options accepted by {@link runApplicationAudit}. */
export interface RunApplicationAuditOptions {
  readonly skipNode?: boolean
  readonly skipPackages?: boolean
  readonly maxAttempts?: number
  readonly fetchImpl?: typeof fetch
  readonly executeAudit?: () => AuditAttempt
  readonly write?: (message: string) => void
}

function isNodeReleaseVersion(version: string): boolean {
  const prereleaseStart = version.indexOf('-')
  const stableVersion =
    prereleaseStart < 0 ? version : version.slice(0, prereleaseStart)

  if (!/^v\d+\.\d+\.\d+$/u.test(stableVersion)) return false

  return (
    prereleaseStart < 0 ||
    version
      .slice(prereleaseStart + 1)
      .split('.')
      .every((identifier) => /^[0-9A-Za-z-]+$/u.test(identifier))
  )
}

function compareVersions(left: string, right: string): number {
  const rightParts = right.split('.').map(Number)

  for (const [index, part] of left.split('.').entries()) {
    const difference = Number(part) - (rightParts[index] ?? 0)
    if (difference !== 0) return difference
  }

  return 0
}

/**
 * Enforces the same-major security-release floor without requiring every
 * ordinary release. Preview entries are valid metadata but cannot establish the
 * stable security floor.
 */
export function assessNodeSecurity(
  version: string,
  releases: readonly NodeRelease[],
): NodeSecurityAssessment {
  ExactVersionSchema.parse(version)

  if (!releases.some((release) => release.version === `v${version}`)) {
    throw new Error(`Node.js ${version} is not an exact published release.`)
  }

  const major = version.split('.')[0] ?? ''
  const majorPrefix = `v${major}.`
  const knownFloor = KNOWN_NODE_SECURITY_FLOORS.get(major)
  const securityReleases = releases
    .filter(
      (release) =>
        release.security &&
        release.version.startsWith(majorPrefix) &&
        !release.version.includes('-'),
    )
    .map((release) => release.version.slice(1))

  if (knownFloor !== undefined) {
    securityReleases.push(knownFloor)
  }

  securityReleases.sort(compareVersions)

  const securityVersion = securityReleases.at(-1)
  if (!securityVersion) {
    throw new Error(
      `No security release metadata for Node.js ${majorPrefix.slice(1)}x.`,
    )
  }

  return {
    version,
    securityVersion,
    vulnerable: compareVersions(version, securityVersion) < 0,
  }
}

/**
 * Fetches fresh official Node.js release metadata and fails closed when the
 * security floor cannot be verified.
 */
export async function auditNodeRuntime(
  version: string,
  options: AuditNodeRuntimeOptions = {},
): Promise<NodeSecurityAssessment> {
  const fetchFn = options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? RELEASE_TIMEOUT_MS

  const response = await fetchFn(NODE_RELEASE_INDEX_URL, {
    signal: AbortSignal.timeout(timeoutMs),
    cache: 'no-store',
  })

  if (!response.ok) {
    throw new Error(`Node release index returned HTTP ${response.status}.`)
  }

  const body: unknown = await response.json()
  const releases = ReleaseIndexSchema.parse(body)
  return assessNodeSecurity(version, releases)
}

function createAuditExecutor(cwd?: string): () => AuditAttempt {
  return () => {
    const result = spawnSync(
      'npm',
      [
        'audit',
        '--audit-level=low',
        '--json',
        `--fetch-timeout=${FETCH_TIMEOUT_MS}`,
        '--fetch-retries=0',
      ],
      {
        cwd,
        encoding: 'utf8',
        timeout: PROCESS_TIMEOUT_MS,
        maxBuffer: MAX_REPORT_BYTES,
      },
    )

    return {
      status: result.status,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
      failureCode:
        result.error && 'code' in result.error
          ? String(result.error.code)
          : undefined,
    }
  }
}

function readReport(source: string): unknown {
  try {
    return JSON.parse(source) as unknown
  } catch {
    return undefined
  }
}

function isTransientAuditFailure(attempt: AuditAttempt, body: unknown): boolean {
  if (attempt.failureCode) return TRANSIENT_CODES.has(attempt.failureCode)

  const failure = FailureSchema.safeParse(body)
  if (!failure.success) return false

  return (
    TRANSIENT_CODES.has(failure.data.error?.code ?? '') ||
    Boolean(failure.data.message?.startsWith('network timeout at:'))
  )
}

/**
 * Runs `npm audit --audit-level=low --json`, failing immediately on advisories
 * or malformed output and retrying only transient transport failures up to
 * `MAX_AUDIT_ATTEMPTS`.
 */
export function runPackageAudit(
  execute?: () => AuditAttempt,
  write: (message: string) => void = console.log,
  options: RunPackageAuditOptions = {},
): number {
  const runAttempt = execute ?? createAuditExecutor(options.cwd)
  const maxAttempts = options.maxAttempts ?? MAX_AUDIT_ATTEMPTS

  for (let attemptNumber = 1; attemptNumber <= maxAttempts; attemptNumber++) {
    const attempt = runAttempt()
    const body = readReport(attempt.stdout)
    const report = ReportSchema.safeParse(body)

    if (report.success) {
      write([attempt.stdout, attempt.stderr].filter(Boolean).join('\n'))
      return attempt.status === 0 &&
        report.data.metadata.vulnerabilities.total === 0
        ? 0
        : 1
    }

    if (
      attempt.status !== 0 &&
      isTransientAuditFailure(attempt, body) &&
      attemptNumber < maxAttempts
    ) {
      write(
        `npm audit connection failed (${attemptNumber}/${maxAttempts}); retrying with a fresh connection.`,
      )
      continue
    }

    write(attempt.stdout)
    write(attempt.stderr)
    write(
      'Package security audit failed: a current, complete audit report is required.',
    )
    return 1
  }

  return 1
}

/**
 * Runs both the pinned Node.js runtime security check and the npm package
 * security audit for the application rooted at `config.root`.
 */
export async function runApplicationAudit(
  config: ResolvedApplicationConfig,
  options: RunApplicationAuditOptions = {},
): Promise<number> {
  const write = options.write ?? console.log

  if (!options.skipNode) {
    write('Auditing declared Node.js runtime...')
    try {
      const source = await readFile(
        path.join(config.root, 'package.json'),
        'utf8',
      )
      const manifest = ManifestSchema.parse(JSON.parse(source) as unknown)
      const assessment = await auditNodeRuntime(manifest.engines.node, {
        ...(options.fetchImpl !== undefined
          ? { fetchImpl: options.fetchImpl }
          : {}),
      })

      if (assessment.vulnerable) {
        console.error(
          `Node.js ${assessment.version} predates security release ${assessment.securityVersion}. ` +
            `Update the runtime pins: https://nodejs.org/en/blog/release/v${assessment.securityVersion}`,
        )
        return 1
      }

      write(
        `Node.js ${assessment.version} meets the ${assessment.securityVersion} security-release floor.`,
      )
    } catch (error) {
      console.error(
        'Node.js security check failed:',
        error instanceof Error ? error.message : String(error),
      )
      return 1
    }
  }

  if (!options.skipPackages) {
    write('Auditing root project...')
    const status = runPackageAudit(options.executeAudit, write, {
      cwd: config.root,
      ...(options.maxAttempts !== undefined
        ? { maxAttempts: options.maxAttempts }
        : {}),
    })
    if (status !== 0) return status
  }

  return 0
}
