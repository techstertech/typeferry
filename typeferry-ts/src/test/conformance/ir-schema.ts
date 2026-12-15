/**
 * Canonical `TFTest IR v1` schema and procedural value expansion helpers.
 *
 * All schemas use `z.strictObject` so generated JSON Schema enforces
 * `additionalProperties: false` and rejects unknown keys before execution.
 */

import { z } from 'zod'

export const TFTEST_IR_SCHEMA_VERSION = 1 as const

export const TFTEST_IR_SCHEMA_ID =
  'https://typeferry.dev/schemas/tftest-ir-v1.schema.json'

export const MAX_REPEAT_COUNT = 2_097_152
export const MAX_SEQUENCE_COUNT = 2_048

export const CONFORMANCE_TARGETS = ['ts', 'py', 'go'] as const
export type ConformanceTarget = (typeof CONFORMANCE_TARGETS)[number]

export const CONFORMANCE_CAPABILITIES = [
  'ejson',
  'http',
  'ws',
  'multi_client',
  'frame_size_limit',
  'origin_admission',
  'body_limit',
  'rate_limit',
  'response_headers',
  'auth',
  'cache',
  'rooms',
  'room_caps',
  'redis',
  'redis_codec',
  'room_name',
  'auth_primitives',
  'concurrency_latch',
  'minimongo',
  'mongodb_live',
  'client_state',
] as const

export type ConformanceCapability = (typeof CONFORMANCE_CAPABILITIES)[number]

const CapabilitySchema = z.enum(CONFORMANCE_CAPABILITIES)

/**
 * Bounded string repetition helper so specs never commit multi-megabyte
 * literal payloads to the repository.
 */
export const RepeatGeneratorSchema = z.strictObject({
  $repeat: z.strictObject({
    char: z.string().length(1),
    count: z.number().int().min(1).max(MAX_REPEAT_COUNT),
  }),
})

/**
 * Bounded sequence generator for event-cap and channel-cap stress cases.
 */
export const SequenceGeneratorSchema = z.strictObject({
  $sequence: z.strictObject({
    prefix: z.string(),
    start: z.number().int().min(0).default(0),
    count: z.number().int().min(1).max(MAX_SEQUENCE_COUNT),
  }),
})

/**
 * Variable reference resolved from an earlier step's `capture` bindings.
 */
export const VarReferenceSchema = z.strictObject({
  $var: z.string().min(1),
})

/**
 * Language-neutral tagged EJSON value node matching `docs/conformance/README.md`.
 */
export type TaggedEjsonNode =
  | { __kind: 'null' }
  | { __kind: 'bool'; value: boolean }
  | { __kind: 'int'; value: number }
  | { __kind: 'float'; value: number }
  | { __kind: 'string'; value: string }
  | { __kind: 'array'; items: TaggedEjsonNode[] }
  | { __kind: 'object'; entries: [string, TaggedEjsonNode][] }
  | { __kind: 'date'; millis: number }
  | { __kind: 'binary'; base64: string }
  | { __kind: 'regex'; source: string; flags: string }
  | { __kind: 'inf_nan'; sign: 0 | 1 | -1 }
  | { __kind: 'custom'; type: string; inner: TaggedEjsonNode }

export const TaggedEjsonNodeSchema: z.ZodType<TaggedEjsonNode> = z.lazy(() =>
  z.discriminatedUnion('__kind', [
    z.strictObject({ __kind: z.literal('null') }),
    z.strictObject({ __kind: z.literal('bool'), value: z.boolean() }),
    z.strictObject({ __kind: z.literal('int'), value: z.number().int() }),
    z.strictObject({ __kind: z.literal('float'), value: z.number() }),
    z.strictObject({ __kind: z.literal('string'), value: z.string() }),
    z.strictObject({
      __kind: z.literal('array'),
      items: z.array(TaggedEjsonNodeSchema),
    }),
    z.strictObject({
      __kind: z.literal('object'),
      entries: z.array(z.tuple([z.string(), TaggedEjsonNodeSchema])),
    }),
    z.strictObject({ __kind: z.literal('date'), millis: z.number().int() }),
    z.strictObject({ __kind: z.literal('binary'), base64: z.string() }),
    z.strictObject({
      __kind: z.literal('regex'),
      source: z.string(),
      flags: z.string(),
    }),
    z.strictObject({
      __kind: z.literal('inf_nan'),
      sign: z.union([z.literal(0), z.literal(1), z.literal(-1)]),
    }),
    z.strictObject({
      __kind: z.literal('custom'),
      type: z.string().min(1),
      inner: TaggedEjsonNodeSchema,
    }),
  ]),
)

export const JsonPrimitiveSchema = z.union([
  z.null(),
  z.boolean(),
  z.number(),
  z.string(),
])

export type IrValue =
  | null
  | boolean
  | number
  | string
  | { $repeat: { char: string; count: number } }
  | { $sequence: { prefix: string; start?: number; count: number } }
  | { $var: string }
  | IrValue[]
  | { [key: string]: IrValue }

export const IrValueSchema: z.ZodType<IrValue> = z.lazy(() =>
  z.union([
    JsonPrimitiveSchema,
    RepeatGeneratorSchema,
    SequenceGeneratorSchema,
    VarReferenceSchema,
    z.array(IrValueSchema),
    z.record(z.string(), IrValueSchema),
  ]),
)

/**
 * Structured expectation matchers evaluated recursively by the wire driver.
 */
export const MatcherOperatorSchema = z.union([
  z.strictObject({ $eq: IrValueSchema }),
  z.strictObject({ $ne: IrValueSchema }),
  z.strictObject({ $regex: z.string().min(1) }),
  z.strictObject({ $exists: z.boolean() }),
  z.strictObject({ $contains: IrValueSchema }),
  z.strictObject({ $length: z.number().int().min(0) }),
  z.strictObject({ $ejson: TaggedEjsonNodeSchema }),
])

export type MatcherValue =
  | null
  | boolean
  | number
  | string
  | z.infer<typeof MatcherOperatorSchema>
  | MatcherValue[]
  | { [key: string]: MatcherValue }

export const MatcherValueSchema: z.ZodType<MatcherValue> = z.lazy(() =>
  z.union([
    JsonPrimitiveSchema,
    MatcherOperatorSchema,
    z.array(MatcherValueSchema),
    z.record(z.string(), MatcherValueSchema),
  ]),
)

export const StringOrRepeatSchema = z.union([
  z.string(),
  RepeatGeneratorSchema,
  VarReferenceSchema,
])

export const HeaderMapSchema = z.record(z.string(), StringOrRepeatSchema)

export const CaptureMapSchema = z.record(
  z.string().min(1),
  z.string().startsWith('$.'),
)

// ---------------------------------------------------------------------------
// Closed handler & server setup catalog
// ---------------------------------------------------------------------------

export const HandlerSpecSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('const'),
    value: IrValueSchema,
  }),
  z.strictObject({
    kind: z.literal('echo'),
  }),
  z.strictObject({
    kind: z.literal('add_two_integers'),
  }),
  z.strictObject({
    kind: z.literal('increment_counter'),
  }),
  z.strictObject({
    kind: z.literal('return_user_id'),
  }),
  z.strictObject({
    kind: z.literal('inspect_client'),
  }),
  z.strictObject({
    kind: z.literal('public_error'),
    message: z.string().min(1),
  }),
  z.strictObject({
    kind: z.literal('internal_error'),
    detail: z.string().min(1),
  }),
  z.strictObject({
    kind: z.literal('set_response_headers'),
    headers: z.array(z.tuple([z.string().min(1), z.string()])).min(1),
    value: IrValueSchema,
  }),
  z.strictObject({
    kind: z.literal('latch_wait'),
  }),
  z.strictObject({
    kind: z.literal('latch_release'),
  }),
])

export type HandlerSpec = z.infer<typeof HandlerSpecSchema>

export const ValidationIssueSchema = z.strictObject({
  path: z.array(z.string()),
  message: z.string().min(1),
})

export const RejectAllSchemaSpec = z.strictObject({
  rejectAll: z.literal(true),
  issues: z.array(ValidationIssueSchema).min(1),
})

export const MethodSetupSchema = z.strictObject({
  name: z.string().min(1),
  handler: HandlerSpecSchema,
  protected: z.boolean().optional(),
  cache: z.boolean().optional(),
  schema: RejectAllSchemaSpec.optional(),
})

export const EventSetupSchema = z.strictObject({
  name: z.string().min(1),
  protected: z.boolean().optional(),
  user: z.boolean().optional(),
  excludeOriginator: z.boolean().optional(),
  cluster: z.boolean().optional(),
})

export const BulkEventsSetupSchema = z.strictObject({
  names: SequenceGeneratorSchema,
  protected: z.boolean().optional(),
})

export const AuthSetupSpecSchema = z.strictObject({
  acceptToken: z.string().min(1),
  user: z.strictObject({
    _id: z.string().min(1),
  }),
})

export const ServerOptionsSpecSchema = z.strictObject({
  origins: z.array(z.string()).optional(),
  allowOriginless: z.boolean().optional(),
  maxBodyBytes: z.number().int().positive().optional(),
  maxWsMessageBytes: z.number().int().positive().optional(),
  rateLimitMax: z.number().int().positive().optional(),
  rateLimitWindowMs: z.number().int().positive().optional(),
  disableRateLimit: z.boolean().optional(),
  redisEnabled: z.boolean().optional(),
  redisSigningSecret: z.string().min(1).optional(),
})

export const ProtocolSetupSchema = z.strictObject({
  serverOptions: ServerOptionsSpecSchema.optional(),
  methods: z.array(MethodSetupSchema).optional(),
  events: z.array(EventSetupSchema).optional(),
  bulkEvents: z.array(BulkEventsSetupSchema).optional(),
  auth: AuthSetupSpecSchema.optional(),
})

export type ProtocolSetup = z.infer<typeof ProtocolSetupSchema>

// ---------------------------------------------------------------------------
// Protocol scenario steps
// ---------------------------------------------------------------------------

const HttpResponseExpectationFields = {
  expectStatus: z.number().int().min(100).max(599),
  expectHeaders: z.record(z.string(), MatcherValueSchema).optional(),
  expectBody: z.union([z.string(), MatcherOperatorSchema]).optional(),
  expectDecoded: MatcherValueSchema.optional(),
  capture: CaptureMapSchema.optional(),
}

export const HttpRequestStepSchema = z.strictObject({
  op: z.literal('http.request'),
  method: z.enum(['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS']).default('POST'),
  path: z.string().startsWith('/').default('/__h'),
  headers: HeaderMapSchema.optional(),
  body: StringOrRepeatSchema.optional(),
  ...HttpResponseExpectationFields,
})

export const HttpRpcStepSchema = z.strictObject({
  op: z.literal('http.rpc'),
  headers: HeaderMapSchema.optional(),
  context: z.record(z.string(), IrValueSchema).optional(),
  method: z.string().min(1),
  params: IrValueSchema.optional(),
  void: z.boolean().optional(),
  ...HttpResponseExpectationFields,
})

export const HttpMatrixCaseSchema = z.strictObject({
  name: z.string().min(1),
  serverOptions: ServerOptionsSpecSchema.optional(),
  headers: HeaderMapSchema.optional(),
  body: StringOrRepeatSchema.optional(),
  method: z.string().min(1).optional(),
  params: IrValueSchema.optional(),
  void: z.boolean().optional(),
  ...HttpResponseExpectationFields,
})

export const HttpMatrixStepSchema = z.strictObject({
  op: z.literal('http.matrix'),
  cases: z.array(HttpMatrixCaseSchema).min(1),
})

export const WsConnectStepSchema = z.strictObject({
  op: z.literal('ws.connect'),
  as: z.string().min(1),
  query: z.record(z.string(), StringOrRepeatSchema).optional(),
  headers: HeaderMapSchema.optional(),
  expectUpgradeStatus: z.number().int().min(100).max(599).optional(),
  expectFrame: MatcherValueSchema.optional(),
  timeoutMs: z.number().int().positive().max(30_000).optional(),
  capture: CaptureMapSchema.optional(),
})

export const WsSendStepSchema = z.strictObject({
  op: z.literal('ws.send'),
  client: z.string().min(1),
  frame: IrValueSchema,
})

export const WsSendRawStepSchema = z.strictObject({
  op: z.literal('ws.sendRaw'),
  client: z.string().min(1),
  text: StringOrRepeatSchema,
})

export const WsExpectFrameStepSchema = z.strictObject({
  op: z.literal('ws.expectFrame'),
  client: z.string().min(1),
  match: MatcherValueSchema,
  stripFields: z.array(z.string().min(1)).optional(),
  timeoutMs: z.number().int().positive().max(30_000).optional(),
  capture: CaptureMapSchema.optional(),
})

export const WsExpectNoFrameStepSchema = z.strictObject({
  op: z.literal('ws.expectNoFrame'),
  client: z.string().min(1),
  withinMs: z.number().int().min(10).max(5_000).default(100),
})

export const WsExpectCloseStepSchema = z.strictObject({
  op: z.literal('ws.expectClose'),
  client: z.string().min(1),
  code: z.number().int().min(1000).max(4999).optional(),
  timeoutMs: z.number().int().positive().max(30_000).optional(),
})

export const WsDisconnectStepSchema = z.strictObject({
  op: z.literal('ws.disconnect'),
  client: z.string().min(1),
})

export const ServerEmitStepSchema = z.strictObject({
  op: z.literal('server.emit'),
  channel: z.string().min(1),
  event: z.string().min(1),
  params: IrValueSchema.optional(),
  excludeUuid: StringOrRepeatSchema.optional(),
})

export const ServerInspectStepSchema = z.strictObject({
  op: z.literal('server.inspect'),
  query: z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('roomSize'),
      channel: z.string().min(1),
      event: z.string().min(1),
    }),
    z.strictObject({
      kind: z.literal('clientCount'),
    }),
    z.strictObject({
      kind: z.literal('clientAuthenticated'),
      uuid: StringOrRepeatSchema,
    }),
  ]),
  match: MatcherValueSchema,
})

export const RedisPublishRawStepSchema = z.strictObject({
  op: z.literal('redis.publishRaw'),
  channel: z.string().min(1).default('events'),
  payload: StringOrRepeatSchema,
})

export const RedisPublishEnvelopeStepSchema = z.strictObject({
  op: z.literal('redis.publishEnvelope'),
  event: z.string().min(1),
  channel: z.string().min(1),
  message: StringOrRepeatSchema,
  excludeUuid: StringOrRepeatSchema.optional(),
  signingSecret: z.string().min(1).optional(),
})

export const ProtocolStepSchema = z.discriminatedUnion('op', [
  HttpRequestStepSchema,
  HttpRpcStepSchema,
  HttpMatrixStepSchema,
  WsConnectStepSchema,
  WsSendStepSchema,
  WsSendRawStepSchema,
  WsExpectFrameStepSchema,
  WsExpectNoFrameStepSchema,
  WsExpectCloseStepSchema,
  WsDisconnectStepSchema,
  ServerEmitStepSchema,
  ServerInspectStepSchema,
  RedisPublishRawStepSchema,
  RedisPublishEnvelopeStepSchema,
])

export type ProtocolStep = z.infer<typeof ProtocolStepSchema>

// ---------------------------------------------------------------------------
// Top-level document schemas: `protocol-scenario` and `unit-table`
// ---------------------------------------------------------------------------

const BaseSpecMetadataFields = {
  $schema: z.string().min(1).optional(),
  schemaVersion: z.literal(TFTEST_IR_SCHEMA_VERSION),
  id: z
    .string()
    .min(1)
    .regex(/^[a-z0-9]+([._-][a-z0-9]+)*$/, 'id must be dotted lowercase slug'),
  title: z.string().min(1),
  protocolRefs: z.array(z.string().min(1)).min(1),
  requires: z.array(CapabilitySchema),
}

export const ProtocolScenarioDocumentSchema = z.strictObject({
  ...BaseSpecMetadataFields,
  kind: z.literal('protocol-scenario'),
  setup: ProtocolSetupSchema,
  steps: z.array(ProtocolStepSchema).min(1),
})

export type ProtocolScenarioDocument = z.infer<
  typeof ProtocolScenarioDocumentSchema
>

export const EjsonUnitCaseSchema = z.strictObject({
  name: z.string().min(1),
  value: TaggedEjsonNodeSchema,
  encoded: z.string(),
  canonical: z.boolean().optional(),
  customTypes: z.array(z.string().min(1)).optional(),
})

export const EjsonParseErrorUnitCaseSchema = z.strictObject({
  name: z.string().min(1),
  encoded: z.string(),
})

export const RedisPublishUnitCaseSchema = z.strictObject({
  name: z.string().min(1),
  event: z.string().min(1),
  channel: z.string(),
  message: z.string().min(1),
  excludeUuid: z.string().optional(),
  signingSecret: z.string().optional(),
  expectedRedisChannel: z.string().min(1),
  expectedPayloadDecoded: z.record(z.string(), JsonPrimitiveSchema),
})

export const RedisParseUnitCaseSchema = z.strictObject({
  name: z.string().min(1),
  raw: z.string(),
  signingSecret: z.string().optional(),
  expectValid: z.boolean(),
  expected: z
    .strictObject({
      channel: z.string().min(1),
      event: z.string().min(1),
      message: z.string().min(1),
      excludeUuid: z.string().nullable(),
    })
    .optional(),
})

export const RedisSigningInputUnitCaseSchema = z.strictObject({
  name: z.string().min(1),
  event: z.string().min(1),
  channel: z.string(),
  message: z.string().min(1),
  excludeUuid: z.string().optional(),
  expectedInput: z.string(),
  signingSecret: z.string().min(1).optional(),
  expectedSig: z.string().min(1).optional(),
})

export const RedisNormalizeUrlUnitCaseSchema = z.strictObject({
  name: z.string().min(1),
  input: z.string(),
  expected: z.string(),
})

export const RoomNameUnitCaseSchema = z.strictObject({
  name: z.string().min(1),
  channel: z.string(),
  event: z.string(),
  expected: z.string().min(1),
})

export const AuthCookieExtractUnitCaseSchema = z.strictObject({
  name: z.string().min(1),
  header: z.string(),
  cookieName: z.string().min(1),
  expected: z.string().nullable(),
})

export const AuthCookieFormatUnitCaseSchema = z.strictObject({
  name: z.string().min(1),
  token: z.string().min(1),
  cookieName: z.string().min(1),
  maxAgeDays: z.number().int().positive(),
  secure: z.boolean(),
  sameSite: z.enum(['Strict', 'Lax', 'None']),
  path: z.string().min(1),
  expected: z.string().min(1),
})

export const AuthDeviceInfoUnitCaseSchema = z.strictObject({
  name: z.string().min(1),
  userAgent: z.string(),
  expectedDeviceType: z.enum(['mobile', 'tablet', 'desktop', 'unknown']),
  expectedBrowserContains: z.string().optional(),
  expectedOsContains: z.string().optional(),
})

export const AuthJwtRoundtripUnitCaseSchema = z.strictObject({
  name: z.string().min(1),
  userId: z.string().min(1),
  sessionId: z.string().min(1),
  signSecret: z.string().min(1),
  verifySecret: z.string().min(1),
  signAlg: z.enum(['HS256', 'HS384', 'HS512']),
  verifyAlg: z.enum(['HS256', 'HS384', 'HS512']),
  iatOffsetSec: z.number().int(),
  expOffsetSec: z.number().int(),
  accessTokenExpiryMinutes: z.number().int().positive().default(15),
  prefixBearer: z.boolean().optional(),
  tamperPayload: z.boolean().optional(),
  expectValid: z.boolean(),
})

export const MinimongoMatcherUnitCaseSchema = z.strictObject({
  name: z.string().min(1),
  document: z.record(z.string(), IrValueSchema),
  selector: IrValueSchema,
  expectMatch: z.boolean().optional(),
  expectArrayIndices: z.array(z.number().int().min(0)).optional(),
  expectErrorContains: z.string().min(1).optional(),
})

export const MinimongoSorterUnitCaseSchema = z.strictObject({
  name: z.string().min(1),
  documents: z.array(z.record(z.string(), IrValueSchema)).min(1),
  spec: z.record(z.string(), z.union([z.literal(1), z.literal(-1)])),
  collation: z
    .strictObject({
      locale: z.string().min(1),
      strength: z.number().int().min(1).max(5).optional(),
    })
    .optional(),
  expectedIds: z.array(z.string()),
})

export const MinimongoProjectionUnitCaseSchema = z.strictObject({
  name: z.string().min(1),
  document: z.record(z.string(), IrValueSchema),
  fields: z.record(z.string(), z.union([z.literal(0), z.literal(1)])),
  expected: z.record(z.string(), IrValueSchema).optional(),
  expectErrorContains: z.string().min(1).optional(),
})

export const MinimongoModifierUnitCaseSchema = z.strictObject({
  name: z.string().min(1),
  document: z.record(z.string(), IrValueSchema),
  modifier: z.record(z.string(), IrValueSchema),
  arrayIndices: z.array(z.number().int().min(0)).optional(),
  expected: z.record(z.string(), IrValueSchema).optional(),
  expectErrorContains: z.string().min(1).optional(),
})

export const MongoLiveWindowUnitCaseSchema = z.discriminatedUnion('mode', [
  z.strictObject({
    mode: z.literal('normalize'),
    name: z.string().min(1),
    window: z.strictObject({
      sort: z.record(z.string(), z.number()),
      limit: z.number(),
      skip: z.number().optional(),
    }),
    maxDocuments: z.number().int().positive(),
    maxSkip: z.number().int().min(0),
    expected: z
      .strictObject({
        sort: z.array(z.tuple([z.string(), z.union([z.literal(1), z.literal(-1)])])),
        skip: z.number().int().min(0),
        limit: z.number().int().positive(),
      })
      .optional(),
    expectErrorContains: z.string().min(1).optional(),
  }),
  z.strictObject({
    mode: z.literal('splice'),
    name: z.string().min(1),
    previous: z.array(z.record(z.string(), IrValueSchema)),
    current: z.array(z.record(z.string(), IrValueSchema)),
    expectedSplice: z
      .strictObject({
        type: z.literal('window-splice'),
        index: z.number().int().min(0),
        deleteCount: z.number().int().min(0),
        documents: z.array(z.record(z.string(), IrValueSchema)),
      })
      .nullable(),
  }),
])

export const ClientBackendOriginUnitCaseSchema = z.strictObject({
  name: z.string().min(1),
  httpOrigin: z.string(),
  webSocketOrigin: z.string().optional(),
  expected: z
    .strictObject({
      httpOrigin: z.string(),
      webSocketOrigin: z.string(),
    })
    .optional(),
  expectErrorContains: z.string().min(1).optional(),
})

export const ClientContextActionSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('set'),
    value: z.record(z.string(), IrValueSchema),
  }),
  z.strictObject({
    action: z.literal('update'),
    value: z.record(z.string(), IrValueSchema),
  }),
  z.strictObject({
    action: z.literal('load'),
  }),
  z.strictObject({
    action: z.literal('clear'),
  }),
])

export const ClientContextTransitionUnitCaseSchema = z.strictObject({
  name: z.string().min(1),
  initialStorage: z.record(z.string(), IrValueSchema).optional(),
  actions: z.array(ClientContextActionSchema).min(1),
  expectedContext: z.record(z.string(), IrValueSchema),
  expectedStoredContext: z.record(z.string(), IrValueSchema).nullable(),
  expectedChangeEvents: z.number().int().min(0),
})

export const UnitTableDocumentSchema = z.discriminatedUnion('operation', [
  z.strictObject({
    ...BaseSpecMetadataFields,
    kind: z.literal('unit-table'),
    operation: z.literal('ejson.roundtrip'),
    cases: z.array(EjsonUnitCaseSchema).min(1),
  }),
  z.strictObject({
    ...BaseSpecMetadataFields,
    kind: z.literal('unit-table'),
    operation: z.literal('ejson.parse_error'),
    cases: z.array(EjsonParseErrorUnitCaseSchema).min(1),
  }),
  z.strictObject({
    ...BaseSpecMetadataFields,
    kind: z.literal('unit-table'),
    operation: z.literal('redis.publish'),
    cases: z.array(RedisPublishUnitCaseSchema).min(1),
  }),
  z.strictObject({
    ...BaseSpecMetadataFields,
    kind: z.literal('unit-table'),
    operation: z.literal('redis.parse'),
    cases: z.array(RedisParseUnitCaseSchema).min(1),
  }),
  z.strictObject({
    ...BaseSpecMetadataFields,
    kind: z.literal('unit-table'),
    operation: z.literal('redis.signing_input'),
    cases: z.array(RedisSigningInputUnitCaseSchema).min(1),
  }),
  z.strictObject({
    ...BaseSpecMetadataFields,
    kind: z.literal('unit-table'),
    operation: z.literal('redis.normalize_url'),
    cases: z.array(RedisNormalizeUrlUnitCaseSchema).min(1),
  }),
  z.strictObject({
    ...BaseSpecMetadataFields,
    kind: z.literal('unit-table'),
    operation: z.literal('room_name.format'),
    cases: z.array(RoomNameUnitCaseSchema).min(1),
  }),
  z.strictObject({
    ...BaseSpecMetadataFields,
    kind: z.literal('unit-table'),
    operation: z.literal('auth.cookie_extract'),
    cases: z.array(AuthCookieExtractUnitCaseSchema).min(1),
  }),
  z.strictObject({
    ...BaseSpecMetadataFields,
    kind: z.literal('unit-table'),
    operation: z.literal('auth.cookie_format'),
    cases: z.array(AuthCookieFormatUnitCaseSchema).min(1),
  }),
  z.strictObject({
    ...BaseSpecMetadataFields,
    kind: z.literal('unit-table'),
    operation: z.literal('auth.device_info'),
    cases: z.array(AuthDeviceInfoUnitCaseSchema).min(1),
  }),
  z.strictObject({
    ...BaseSpecMetadataFields,
    kind: z.literal('unit-table'),
    operation: z.literal('auth.jwt_roundtrip'),
    cases: z.array(AuthJwtRoundtripUnitCaseSchema).min(1),
  }),
  z.strictObject({
    ...BaseSpecMetadataFields,
    kind: z.literal('unit-table'),
    operation: z.literal('minimongo.matcher'),
    cases: z.array(MinimongoMatcherUnitCaseSchema).min(1),
  }),
  z.strictObject({
    ...BaseSpecMetadataFields,
    kind: z.literal('unit-table'),
    operation: z.literal('minimongo.sorter'),
    cases: z.array(MinimongoSorterUnitCaseSchema).min(1),
  }),
  z.strictObject({
    ...BaseSpecMetadataFields,
    kind: z.literal('unit-table'),
    operation: z.literal('minimongo.projection'),
    cases: z.array(MinimongoProjectionUnitCaseSchema).min(1),
  }),
  z.strictObject({
    ...BaseSpecMetadataFields,
    kind: z.literal('unit-table'),
    operation: z.literal('minimongo.modifier'),
    cases: z.array(MinimongoModifierUnitCaseSchema).min(1),
  }),
  z.strictObject({
    ...BaseSpecMetadataFields,
    kind: z.literal('unit-table'),
    operation: z.literal('mongodb.live_window'),
    cases: z.array(MongoLiveWindowUnitCaseSchema).min(1),
  }),
  z.strictObject({
    ...BaseSpecMetadataFields,
    kind: z.literal('unit-table'),
    operation: z.literal('client.backend_origin'),
    cases: z.array(ClientBackendOriginUnitCaseSchema).min(1),
  }),
  z.strictObject({
    ...BaseSpecMetadataFields,
    kind: z.literal('unit-table'),
    operation: z.literal('client.context_transitions'),
    cases: z.array(ClientContextTransitionUnitCaseSchema).min(1),
  }),
])

export type UnitTableDocument = z.infer<typeof UnitTableDocumentSchema>

export const TFTestIrDocumentSchema = z.union([
  ProtocolScenarioDocumentSchema,
  UnitTableDocumentSchema,
])

export type TFTestIrDocument = z.infer<typeof TFTestIrDocumentSchema>

/**
 * Generates the canonical JSON Schema document checked into
 * `docs/conformance/schema/tftest-ir-v1.schema.json`.
 */
export function generateIrJsonSchema(): Record<string, unknown> {
  const generated = z.toJSONSchema(TFTestIrDocumentSchema, {
    target: 'draft-2020-12',
    unrepresentable: 'throw',
  }) as Record<string, unknown>

  return {
    $id: TFTEST_IR_SCHEMA_ID,
    title: 'TypeFerry Declarative Test IR v1',
    ...generated,
  }
}

/**
 * Expands bounded procedural generators (`$repeat`, `$sequence`) and `$var`
 * references within any IR value while enforcing configured upper bounds.
 */
export function expandProceduralValue(
  value: unknown,
  variables: Readonly<Record<string, unknown>> = {},
): unknown {
  if (value === null || typeof value !== 'object') {
    return value
  }

  if (Array.isArray(value)) {
    return value.map(item => expandProceduralValue(item, variables))
  }

  const record = value as Record<string, unknown>
  const keys = Object.keys(record)

  if (keys.length === 1 && keys[0] === '$repeat') {
    const parsed = RepeatGeneratorSchema.parse(record)

    return parsed.$repeat.char.repeat(parsed.$repeat.count)
  }

  if (keys.length === 1 && keys[0] === '$sequence') {
    const parsed = SequenceGeneratorSchema.parse(record)
    const { prefix, start, count } = parsed.$sequence

    return Array.from({ length: count }, (_, idx) => `${prefix}${start + idx}`)
  }

  if (keys.length === 1 && keys[0] === '$var') {
    const parsed = VarReferenceSchema.parse(record)

    if (!(parsed.$var in variables)) {
      throw new Error(`Undefined IR variable reference: ${parsed.$var}`)
    }

    return variables[parsed.$var]
  }

  const expanded: Record<string, unknown> = {}

  for (const [k, v] of Object.entries(record)) {
    expanded[k] = expandProceduralValue(v, variables)
  }

  return expanded
}
