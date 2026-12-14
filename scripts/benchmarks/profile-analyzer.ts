import path from 'node:path'

import {
  CLIENT_PHASES,
  SERVER_PHASES,
  type HotspotEntry,
  type PhaseBreakdownEntry,
  type ProfileRole,
  type ProfileSummary,
} from './types.ts'

export interface V8CallFrame {
  readonly functionName: string
  readonly scriptId: string
  readonly url: string
  readonly lineNumber: number
  readonly columnNumber: number
}

export interface V8ProfileNode {
  readonly id: number
  readonly callFrame: V8CallFrame
  readonly hitCount?: number
  readonly children?: readonly number[]
}

export interface V8CpuProfile {
  readonly nodes: readonly V8ProfileNode[]
  readonly startTime: number
  readonly endTime: number
  readonly samples?: readonly number[]
  readonly timeDeltas?: readonly number[]
}

export interface AnalyzeProfileOptions {
  readonly repoRoot: string
  readonly profilePath: string
  readonly topHotspotCount?: number
}

const DEFAULT_FALLBACK_SAMPLE_US = 100
const DEFAULT_TOP_HOTSPOTS = 10
const IDLE_FRAME_NAMES = new Set(['(idle)'])
const ROOT_FRAME_NAMES = new Set(['(root)', '(idle)'])
const PROFILER_CONTROL_URL_PREFIX = 'node:inspector'

/**
 * Normalizes a V8 frame URL into a concise repo-relative path or module specifier.
 */
export function normalizeFrameUrl(rawUrl: string, repoRoot: string): string {
  if (!rawUrl) return ''

  let cleaned = rawUrl
  if (cleaned.startsWith('file://')) {
    try {
      cleaned = decodeURIComponent(new URL(cleaned).pathname)
    } catch {
      cleaned = cleaned.slice('file://'.length)
    }
  }

  if (cleaned.startsWith('node:')) {
    return cleaned
  }

  const normalizedRoot = path.resolve(repoRoot)
  if (cleaned.startsWith(normalizedRoot)) {
    const relative = path.relative(normalizedRoot, cleaned).replaceAll('\\', '/')
    return relative.length > 0 ? relative : cleaned
  }

  const nodeModulesIdx = cleaned.indexOf('node_modules/')
  if (nodeModulesIdx !== -1) {
    return cleaned.slice(nodeModulesIdx)
  }

  return cleaned
}

type EjsonDirection = 'encode' | 'decode' | undefined

function detectEjsonDirectionFromFrame(
  functionName: string,
  normalizedUrl: string,
): EjsonDirection {
  if (
    normalizedUrl.includes('/ejson/stringify') ||
    normalizedUrl.includes('/ejson/to-json-value') ||
    normalizedUrl.includes('/ejson/adjust-types-to-json-value') ||
    normalizedUrl.includes('/ejson/stable-stringify')
  ) {
    return 'encode'
  }

  if (
    normalizedUrl.includes('/ejson/parse') ||
    normalizedUrl.includes('/ejson/from-json-value') ||
    normalizedUrl.includes('/ejson/adjust-types-from-json-value')
  ) {
    return 'decode'
  }

  if (normalizedUrl.includes('/utils/presentation')) {
    if (functionName === 'encode') return 'encode'
    if (functionName === 'decode') return 'decode'
  }

  if (functionName === 'stringify' || functionName === 'toJSONValue') {
    return 'encode'
  }
  if (functionName === 'parse' || functionName === 'fromJSONValue') {
    return 'decode'
  }

  return undefined
}

function classifyServerFrame(
  functionName: string,
  normalizedUrl: string,
  ancestorDirection: EjsonDirection,
): string {
  if (functionName === '(garbage collector)') return 'gc'

  const explicitDirection = detectEjsonDirectionFromFrame(functionName, normalizedUrl)
  if (explicitDirection === 'encode') return 'ejson-encode'
  if (explicitDirection === 'decode') return 'ejson-decode'

  if (
    normalizedUrl.includes('/ejson/') ||
    normalizedUrl.includes('/utils/presentation') ||
    (normalizedUrl === '' && (functionName === 'stringify' || functionName === 'parse'))
  ) {
    if (ancestorDirection === 'encode') return 'ejson-encode'
    if (ancestorDirection === 'decode') return 'ejson-decode'
    return 'ejson-decode'
  }

  if (
    normalizedUrl.includes('/auth/') ||
    normalizedUrl.includes('node:crypto') ||
    functionName === 'getServerContext' ||
    functionName === 'buildClientNode' ||
    functionName === 'buildClientNodeFromContext' ||
    functionName === 'authenticateNode' ||
    functionName === 'filterAllowedContext'
  ) {
    return 'auth-and-context'
  }

  if (normalizedUrl.includes('node_modules/zod')) {
    return 'schema-validation'
  }

  if (
    normalizedUrl.includes('/server/method') &&
    (functionName === 'customMemoize' ||
      functionName === 'storeMemoizedEntry' ||
      functionName.includes('Memoize'))
  ) {
    return 'method-cache'
  }

  if (
    normalizedUrl.includes('/utils/event-emitter') ||
    functionName === 'redactMethodTelemetry'
  ) {
    return 'telemetry-and-events'
  }

  if (
    normalizedUrl.includes('/server/method') ||
    normalizedUrl.includes('/server/methods') ||
    normalizedUrl.includes('/utils/intercept') ||
    normalizedUrl.includes('async-local-storage') ||
    normalizedUrl.includes('async_hooks') ||
    normalizedUrl.includes('async_context_frame') ||
    (normalizedUrl.includes('/server/server') &&
      (functionName === 'invoke' || functionName === 'call'))
  ) {
    return 'middleware-and-dispatch'
  }

  if (
    normalizedUrl.includes('/server/transports/websocket-transport') ||
    normalizedUrl.includes('/server/transports/ws-shared') ||
    normalizedUrl.includes('/server/token-bucket') ||
    normalizedUrl.includes('/server/room-registry') ||
    normalizedUrl.includes('node_modules/ws')
  ) {
    return 'transport-ws'
  }

  if (
    normalizedUrl.includes('/server/transports/node-hono-transport') ||
    normalizedUrl.includes('/server/transports/hono-') ||
    normalizedUrl.includes('/server/transports/security-headers') ||
    normalizedUrl.includes('/server/transports/origin-policy') ||
    normalizedUrl.includes('node_modules/hono') ||
    normalizedUrl.includes('node_modules/@hono') ||
    normalizedUrl.includes('node:internal/deps/undici') ||
    normalizedUrl.includes('node:internal/webstreams') ||
    normalizedUrl.includes('node:http') ||
    normalizedUrl.includes('node:_http') ||
    normalizedUrl.includes('node:net')
  ) {
    return 'transport-http'
  }

  if (
    normalizedUrl.includes('scripts/benchmarks/') &&
    !functionName.includes('Profile') &&
    !functionName.includes('MicroPhase')
  ) {
    return 'handler-work'
  }

  return 'node-runtime-other'
}

function classifyClientFrame(
  functionName: string,
  normalizedUrl: string,
  ancestorDirection: EjsonDirection,
): string {
  if (functionName === '(garbage collector)') return 'gc'

  const explicitDirection = detectEjsonDirectionFromFrame(functionName, normalizedUrl)
  if (explicitDirection === 'encode') return 'ejson-encode'
  if (explicitDirection === 'decode') return 'ejson-decode'

  if (
    normalizedUrl.includes('/ejson/') ||
    normalizedUrl.includes('/utils/presentation') ||
    (normalizedUrl === '' && (functionName === 'stringify' || functionName === 'parse'))
  ) {
    if (ancestorDirection === 'encode') return 'ejson-encode'
    if (ancestorDirection === 'decode') return 'ejson-decode'
    return 'ejson-decode'
  }

  if (
    normalizedUrl.includes('/client/client-socket') ||
    normalizedUrl.includes('ws') && normalizedUrl.includes('node_modules') ||
    normalizedUrl.includes('node:net')
  ) {
    return 'transport-ws'
  }

  if (
    normalizedUrl.includes('/client/client-http') ||
    normalizedUrl.includes('undici') ||
    normalizedUrl.includes('node:http') ||
    normalizedUrl.includes('node:_http') ||
    functionName === 'fetch'
  ) {
    return 'transport-http'
  }

  if (
    normalizedUrl.includes('/utils/event-emitter') ||
    normalizedUrl.includes('/client/request-lifetime')
  ) {
    return 'events-and-promises'
  }

  if (normalizedUrl.includes('/client/')) {
    return 'client-dispatch'
  }

  return 'node-runtime-other'
}

function classifyFrame(
  role: ProfileRole,
  functionName: string,
  normalizedUrl: string,
  ancestorDirection: EjsonDirection,
): string {
  return role === 'server'
    ? classifyServerFrame(functionName, normalizedUrl, ancestorDirection)
    : classifyClientFrame(functionName, normalizedUrl, ancestorDirection)
}

interface FrameInfo {
  readonly id: number
  readonly functionName: string
  readonly normalizedUrl: string
  readonly lineNumber: number
  readonly location: string
}

/**
 * Aggregates a V8 `.cpuprofile` object into role-specific phase breakdowns and hotspots.
 *
 * Self CPU percentages are normalized against active (non-idle) CPU time so that
 * network-wait idle frames do not mask real execution costs.
 */
export function analyzeCpuProfile(
  profile: V8CpuProfile,
  role: ProfileRole,
  options: AnalyzeProfileOptions,
): ProfileSummary {
  const nodeMap = new Map<number, V8ProfileNode>()
  const parentMap = new Map<number, number>()
  const frameCache = new Map<number, FrameInfo>()

  for (const node of profile.nodes) {
    nodeMap.set(node.id, node)
    if (node.children) {
      for (const childId of node.children) {
        parentMap.set(childId, node.id)
      }
    }

    const fnName = node.callFrame.functionName || '(anonymous)'
    const normUrl = normalizeFrameUrl(node.callFrame.url, options.repoRoot)
    const line = node.callFrame.lineNumber >= 0 ? node.callFrame.lineNumber + 1 : 0
    const location = normUrl
      ? line > 0
        ? `${normUrl}:${line}`
        : normUrl
      : fnName

    frameCache.set(node.id, {
      id: node.id,
      functionName: fnName,
      normalizedUrl: normUrl,
      lineNumber: line,
      location,
    })
  }

  const phaseOrder = role === 'server' ? SERVER_PHASES : CLIENT_PHASES
  const phaseSelfUs = new Map<string, number>()
  const phaseInclusiveUs = new Map<string, number>()
  for (const phase of phaseOrder) {
    phaseSelfUs.set(phase, 0)
    phaseInclusiveUs.set(phase, 0)
  }

  const fnStats = new Map<
    string,
    {
      functionName: string
      location: string
      phase: string
      selfUs: number
      inclusiveUs: number
    }
  >()

  let totalUs = 0
  let idleUs = 0
  let sampleCount = 0

  const sampleIds: number[] = []
  const sampleWeights: number[] = []

  if (profile.samples && profile.samples.length > 0) {
    const deltas = profile.timeDeltas ?? []
    for (let i = 0; i < profile.samples.length; i++) {
      const nodeId = profile.samples[i]
      if (nodeId === undefined) continue
      const weight = deltas[i] ?? DEFAULT_FALLBACK_SAMPLE_US
      if (weight <= 0) continue
      sampleIds.push(nodeId)
      sampleWeights.push(weight)
    }
  } else {
    for (const node of profile.nodes) {
      const hits = node.hitCount ?? 0
      if (hits > 0 && node.callFrame.functionName !== '(root)') {
        sampleIds.push(node.id)
        sampleWeights.push(hits * DEFAULT_FALLBACK_SAMPLE_US)
      }
    }
  }

  for (let i = 0; i < sampleIds.length; i++) {
    const leafId = sampleIds[i]
    const weight = sampleWeights[i]
    if (leafId === undefined || weight === undefined) continue

    const leafFrame = frameCache.get(leafId)
    if (!leafFrame) continue

    sampleCount += 1
    totalUs += weight

    if (IDLE_FRAME_NAMES.has(leafFrame.functionName)) {
      idleUs += weight
      continue
    }

    // Build root -> leaf call stack
    const stack: FrameInfo[] = []
    let cursor: number | undefined = leafId
    const visited = new Set<number>()
    let isProfilerControlSample = false
    while (cursor !== undefined && !visited.has(cursor)) {
      visited.add(cursor)
      const info = frameCache.get(cursor)
      if (info) {
        if (info.normalizedUrl.startsWith(PROFILER_CONTROL_URL_PREFIX)) {
          isProfilerControlSample = true
          break
        }
        stack.push(info)
      }
      cursor = parentMap.get(cursor)
    }
    if (isProfilerControlSample) {
      sampleCount -= 1
      totalUs -= weight
      continue
    }
    stack.reverse()

    let currentDirection: EjsonDirection
    const seenPhasesInStack = new Set<string>()
    const seenHotspotsInStack = new Set<string>()
    let leafPhase = 'node-runtime-other'

    for (let idx = 0; idx < stack.length; idx++) {
      const frame = stack[idx]
      if (!frame) continue
      if (ROOT_FRAME_NAMES.has(frame.functionName)) continue

      const detected = detectEjsonDirectionFromFrame(
        frame.functionName,
        frame.normalizedUrl,
      )
      if (detected !== undefined) {
        currentDirection = detected
      }

      const phase = classifyFrame(
        role,
        frame.functionName,
        frame.normalizedUrl,
        currentDirection,
      )

      seenPhasesInStack.add(phase)
      if (idx === stack.length - 1) {
        leafPhase = phase
      }

      const hotspotKey = `${frame.functionName}::${frame.location}`
      if (!seenHotspotsInStack.has(hotspotKey)) {
        seenHotspotsInStack.add(hotspotKey)
        const existing = fnStats.get(hotspotKey)
        if (existing) {
          existing.inclusiveUs += weight
          if (idx === stack.length - 1) {
            existing.selfUs += weight
          }
        } else {
          fnStats.set(hotspotKey, {
            functionName: frame.functionName,
            location: frame.location,
            phase,
            selfUs: idx === stack.length - 1 ? weight : 0,
            inclusiveUs: weight,
          })
        }
      }
    }

    phaseSelfUs.set(leafPhase, (phaseSelfUs.get(leafPhase) ?? 0) + weight)
    for (const phase of seenPhasesInStack) {
      phaseInclusiveUs.set(phase, (phaseInclusiveUs.get(phase) ?? 0) + weight)
    }
  }

  const activeUs = Math.max(0, totalUs - idleUs)
  const idlePct = totalUs > 0 ? (idleUs / totalUs) * 100 : 0

  const phases: PhaseBreakdownEntry[] = phaseOrder.map((phase) => {
    const selfUs = phaseSelfUs.get(phase) ?? 0
    const inclusiveUs = phaseInclusiveUs.get(phase) ?? 0
    return {
      phase,
      selfUs,
      selfPct: activeUs > 0 ? (selfUs / activeUs) * 100 : 0,
      inclusiveUs,
      inclusivePct: activeUs > 0 ? (inclusiveUs / activeUs) * 100 : 0,
    }
  })

  const topHotspotCount = options.topHotspotCount ?? DEFAULT_TOP_HOTSPOTS
  const topHotspots: HotspotEntry[] = [...fnStats.values()]
    .filter((entry) => entry.selfUs > 0)
    .sort((a, b) => b.selfUs - a.selfUs)
    .slice(0, topHotspotCount)
    .map((entry) => ({
      functionName: entry.functionName,
      location: entry.location,
      phase: entry.phase,
      selfUs: entry.selfUs,
      selfPct: activeUs > 0 ? (entry.selfUs / activeUs) * 100 : 0,
      inclusiveUs: entry.inclusiveUs,
      inclusivePct: activeUs > 0 ? (entry.inclusiveUs / activeUs) * 100 : 0,
    }))

  return {
    role,
    totalUs,
    activeUs,
    idleUs,
    idlePct,
    sampleCount,
    phases,
    topHotspots,
    profilePath: options.profilePath,
  }
}
