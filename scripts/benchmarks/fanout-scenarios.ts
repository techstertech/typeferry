import type {
  BenchmarkMode,
  FanoutPayloadKind,
  FanoutScenarioConfig,
  FanoutScenarioId,
} from './types.ts'
import { FANOUT_SCENARIO_IDS } from './types.ts'

export const FANOUT_EVENT_NAME = 'bench.fanout' as const
export const FANOUT_BROADCAST_METHOD = 'bench.fanoutBroadcast' as const
export const FANOUT_CHANNEL = 'bench-room' as const
export const FANOUT_MEDIUM_ENTRY_COUNT = 12 as const

export interface FanoutSmallPayload {
  readonly broadcastId: number
  readonly kind: 'small'
  readonly ts: Date
  readonly seq: number
  readonly tag: string
}

export interface FanoutMediumEntry {
  readonly id: string
  readonly score: number
  readonly active: boolean
  readonly summary: string
}

export interface FanoutMediumPayload {
  readonly broadcastId: number
  readonly kind: 'medium'
  readonly issuedAt: Date
  readonly digest: Uint8Array
  readonly entries: readonly FanoutMediumEntry[]
}

export type FanoutPayload = FanoutSmallPayload | FanoutMediumPayload

function buildDigestBytes(size: number, seed: number): Uint8Array {
  const bytes = new Uint8Array(size)
  for (let i = 0; i < size; i++) {
    bytes[i] = (i * 19 + seed * 7) & 0xff
  }
  return bytes
}

const DETERMINISTIC_BASE_TIME_MS = Date.UTC(2026, 11, 13, 12, 0, 0)

export function buildFanoutPayload(
  broadcastId: number,
  kind: FanoutPayloadKind,
): FanoutPayload {
  const ts = new Date(DETERMINISTIC_BASE_TIME_MS + broadcastId * 1000)

  if (kind === 'small') {
    return {
      broadcastId,
      kind: 'small',
      ts,
      seq: broadcastId,
      tag: 'notify',
    }
  }

  const entries: FanoutMediumEntry[] = []
  for (let i = 0; i < FANOUT_MEDIUM_ENTRY_COUNT; i++) {
    entries.push({
      id: `entry-${broadcastId}-${i}`,
      score: i * 12.5 + 0.25,
      active: i % 2 === 0,
      summary: `Fanout notification item #${i} for broadcast ${broadcastId} with structured metadata`,
    })
  }

  return {
    broadcastId,
    kind: 'medium',
    issuedAt: ts,
    digest: buildDigestBytes(32, broadcastId),
    entries,
  }
}

export function buildFanoutScenarios(
  mode: BenchmarkMode,
  filterIds?: readonly FanoutScenarioId[],
): readonly FanoutScenarioConfig[] {
  const isQuick = mode === 'quick'

  const all: readonly FanoutScenarioConfig[] = [
    {
      id: 'ws-fanout-50-small',
      title: 'WS Fan-Out 50 Subscribers (Small)',
      subscribers: 50,
      payloadKind: 'small',
      warmupBroadcasts: isQuick ? 5 : 10,
      measureBroadcasts: isQuick ? 25 : 100,
      profileBroadcasts: isQuick ? 15 : 40,
      description: '50 subscribed WS clients receiving small (~150 B) room events.',
    },
    {
      id: 'ws-fanout-50-medium',
      title: 'WS Fan-Out 50 Subscribers (Medium EJSON)',
      subscribers: 50,
      payloadKind: 'medium',
      warmupBroadcasts: isQuick ? 5 : 10,
      measureBroadcasts: isQuick ? 20 : 80,
      profileBroadcasts: isQuick ? 10 : 30,
      description: '50 subscribed WS clients receiving structured (~2.5 KB) EJSON events.',
    },
    {
      id: 'ws-fanout-200-small',
      title: 'WS Fan-Out 200 Subscribers (Small)',
      subscribers: 200,
      payloadKind: 'small',
      warmupBroadcasts: isQuick ? 5 : 10,
      measureBroadcasts: isQuick ? 15 : 60,
      profileBroadcasts: isQuick ? 10 : 30,
      description: '200 subscribed WS clients receiving small (~150 B) room events.',
    },
    {
      id: 'ws-fanout-200-medium',
      title: 'WS Fan-Out 200 Subscribers (Medium EJSON)',
      subscribers: 200,
      payloadKind: 'medium',
      warmupBroadcasts: isQuick ? 5 : 10,
      measureBroadcasts: isQuick ? 12 : 50,
      profileBroadcasts: isQuick ? 8 : 20,
      description: '200 subscribed WS clients receiving structured (~2.5 KB) EJSON events.',
    },
    {
      id: 'ws-fanout-500-small',
      title: 'WS Fan-Out 500 Subscribers (Small)',
      subscribers: 500,
      payloadKind: 'small',
      warmupBroadcasts: isQuick ? 4 : 8,
      measureBroadcasts: isQuick ? 10 : 40,
      profileBroadcasts: isQuick ? 8 : 20,
      description: '500 subscribed WS clients receiving small (~150 B) room events.',
    },
    {
      id: 'ws-fanout-500-medium',
      title: 'WS Fan-Out 500 Subscribers (Medium EJSON)',
      subscribers: 500,
      payloadKind: 'medium',
      warmupBroadcasts: isQuick ? 4 : 8,
      measureBroadcasts: isQuick ? 8 : 30,
      profileBroadcasts: isQuick ? 6 : 15,
      description: '500 subscribed WS clients receiving structured (~2.5 KB) EJSON events.',
    },
  ]

  if (!filterIds || filterIds.length === 0) return all

  const allowed = new Set<FanoutScenarioId>(filterIds)
  return all.filter((scenario) => allowed.has(scenario.id))
}

export function parseFanoutFilter(raw: string): readonly FanoutScenarioId[] {
  const items = raw
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0)

  const valid = new Set<string>(FANOUT_SCENARIO_IDS)
  for (const item of items) {
    if (!valid.has(item)) {
      throw new Error(
        `Unknown fanout scenario ID "${item}". Valid IDs: ${FANOUT_SCENARIO_IDS.join(', ')}`,
      )
    }
  }

  return items as FanoutScenarioId[]
}
