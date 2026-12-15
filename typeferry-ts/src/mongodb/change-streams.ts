import type {
  ChangeStream,
  ChangeStreamDeleteDocument,
  ChangeStreamDocument,
  ChangeStreamInsertDocument,
  ChangeStreamOptions,
  ChangeStreamReplaceDocument,
  ChangeStreamUpdateDocument,
  Collection,
  Document,
  ObjectId,
} from 'mongodb'

import type { EventOptions, Server } from '../server'

import type {
  MongoCollectionDefinition,
  MongoWatchDefinition,
  MongoWatchPayload,
} from './types'

const DEFAULT_RECONNECT_DELAY_MS = 250
export const DEFAULT_RESILIENT_RETRY_INTERVAL_MS = 10_000

/**
 * Pipeline stage matching non-deleted documents and soft-delete (`deletedAt`)
 * transitions so pre-existing soft-deleted records stay filtered.
 */
export const SOFT_DELETE_CHANGE_STREAM_FILTER: Record<string, unknown> = {
  $match: {
    $or: [
      {
        'fullDocument.deletedAt': { $exists: false },
        'updateDescription.updatedFields.deletedAt': { $exists: false },
      },
      {
        'fullDocument.deletedAt': { $exists: true },
        'updateDescription.updatedFields.deletedAt': { $exists: true },
      },
    ],
  },
}

export type ChangeStreamChannelValue = string | { toString(): string }
export type ChangeStreamData<TDocument extends object = Record<string, unknown>> =
  ChangeStreamDocument<Document & TDocument>
export type ChangeStreamHandler<TChange extends { _id: unknown }> = (
  data: TChange,
) => void
export type ChangeStreamErrorHandler = (error: Error) => void
export type ChangeStreamCloseHandler = () => void

type ChangeStreamRegistration<TChange extends { _id: unknown }> =
  | [event: 'change', handler: ChangeStreamHandler<TChange>]
  | [event: 'error', handler: ChangeStreamErrorHandler]
  | [event: 'close', handler: ChangeStreamCloseHandler]

/** Minimal structural stream surface consumed by resilient watchers. */
export interface ChangeStreamSource<TChange extends { _id: unknown }> {
  on(
    event: 'change',
    handler: ChangeStreamHandler<TChange>,
  ): unknown
  on(
    event: 'error',
    handler: ChangeStreamErrorHandler,
  ): unknown
  on(event: 'close', handler: ChangeStreamCloseHandler): unknown
  removeAllListeners?(): unknown
  close(): Promise<void>
}

/**
 * Structural subset shared by native MongoDB `Collection`s and ODM `Model`s
 * for change-stream watching.
 */
export interface WatchableCollection<TChange extends { _id: unknown }> {
  readonly modelName?: string | undefined
  readonly collectionName?: string | undefined
  watch(
    pipeline?: Record<string, unknown>[],
    options?: ChangeStreamOptions,
  ): ChangeStreamSource<TChange>
}

export interface ResilientWatchOptions<TChange extends { _id: unknown }> {
  readonly collection: WatchableCollection<TChange>
  readonly pipeline?: readonly Record<string, unknown>[] | undefined
  readonly fullDocument?: ChangeStreamOptions['fullDocument'] | undefined
  readonly resumeAfter?: unknown
  readonly retryIntervalMs?: number | undefined
  readonly watchOptions?: Readonly<Record<string, unknown>> | undefined
  readonly onError?: ((error: Error, name: string) => void) | undefined
  readonly onReconnect?: ((attempt: number, name: string) => void) | undefined
}

export interface ResilientChangeStream<TChange extends { _id: unknown }> {
  on(event: 'change', handler: ChangeStreamHandler<TChange>): void
  on(event: 'error', handler: ChangeStreamErrorHandler): void
  on(event: 'close', handler: ChangeStreamCloseHandler): void
  close(): Promise<void>
}

/**
 * Checks whether a dot-notation change field matches `excludedFields` directly
 * or as a nested descendant (e.g., `analytics.views` when `analytics` is excluded).
 */
export function isExcludedChangeField(
  fieldPath: string,
  excludedFields: readonly string[] | ReadonlySet<string>,
): boolean {
  for (const prefix of excludedFields) {
    if (fieldPath === prefix || fieldPath.startsWith(`${prefix}.`)) {
      return true
    }
  }
  return false
}

function isEmptyExcludeList(
  excludedFields?: readonly string[] | ReadonlySet<string>,
): boolean {
  if (!excludedFields) return true
  return 'size' in excludedFields
    ? excludedFields.size === 0
    : excludedFields.length === 0
}

/** Filters excluded keys and nested dot-notation keys from `updatedFields`. */
export function filterChangeUpdatedFields(
  fields: Record<string, unknown>,
  excludedFields?: readonly string[] | ReadonlySet<string>,
): Record<string, unknown> {
  if (isEmptyExcludeList(excludedFields)) {
    return { ...fields }
  }

  return Object.fromEntries(
    Object.entries(fields).filter(
      ([key]) => !isExcludedChangeField(key, excludedFields!),
    ),
  )
}

/** Filters excluded keys and nested dot-notation keys from `removedFields`. */
export function filterChangeRemovedFields(
  fields: readonly string[],
  excludedFields?: readonly string[] | ReadonlySet<string>,
): string[] {
  if (isEmptyExcludeList(excludedFields)) {
    return [...fields]
  }

  return fields.filter(key => !isExcludedChangeField(key, excludedFields!))
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function omitPathSegment(
  target: Record<string, unknown>,
  segments: readonly string[],
  depth: number,
): Record<string, unknown> {
  const segment = segments[depth]
  if (!segment || !(segment in target)) {
    return target
  }

  if (depth === segments.length - 1) {
    const next = { ...target }
    Reflect.deleteProperty(next, segment)
    return next
  }

  const nested = target[segment]
  if (!isPlainRecord(nested)) {
    return target
  }

  const nextNested = omitPathSegment(nested, segments, depth + 1)
  if (nextNested === nested) {
    return target
  }

  return {
    ...target,
    [segment]: nextNested,
  }
}

/**
 * Returns a shallow-immutable copy of `document` with top-level and nested
 * dot-notation excluded fields omitted.
 */
export function omitExcludedFields<TDocument extends object>(
  document: TDocument,
  excludedFields?: readonly string[] | ReadonlySet<string>,
): Record<string, unknown> {
  let result: Record<string, unknown> = { ...(document as Record<string, unknown>) }
  if (!excludedFields) {
    return result
  }

  for (const fieldPath of excludedFields) {
    if (!fieldPath.includes('.')) {
      Reflect.deleteProperty(result, fieldPath)
      continue
    }
    result = omitPathSegment(result, fieldPath.split('.'), 0)
  }

  return result
}

function extractResumeTokenValue(token: unknown): unknown {
  if (typeof token !== 'object' || token === null || !('_data' in token)) {
    return token
  }
  return (token as { readonly _data: unknown })._data
}

/**
 * Wraps `collection.watch()` with single-flight reconnection and `resumeAfter`
 * token tracking across transient stream errors and unexpected closes.
 */
export function createResilientChangeStream<TChange extends { _id: unknown }>({
  collection,
  pipeline = [],
  fullDocument = 'updateLookup',
  resumeAfter,
  retryIntervalMs = DEFAULT_RESILIENT_RETRY_INTERVAL_MS,
  watchOptions,
  onError,
  onReconnect,
}: ResilientWatchOptions<TChange>): ResilientChangeStream<TChange> {
  if (!Number.isFinite(retryIntervalMs) || retryIntervalMs < 0) {
    throw new Error(
      'Resilient change stream retryIntervalMs must be a non-negative number.',
    )
  }

  const name =
    collection.modelName ?? collection.collectionName ?? 'collection'
  const changeHandlers: ChangeStreamHandler<TChange>[] = []
  const errorHandlers: ChangeStreamErrorHandler[] = []
  const closeHandlers: ChangeStreamCloseHandler[] = []

  let changeStream: ChangeStreamSource<TChange> | null = null
  let resumeToken: unknown = resumeAfter
  let isReconnecting = false
  let closed = false
  let reconnectAttempt = 0
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined

  function createStream(): void {
    if (closed) return

    const options: ChangeStreamOptions = {
      ...watchOptions,
      fullDocument,
      ...(resumeToken !== undefined ? { resumeAfter: resumeToken } : {}),
    }

    const stream = collection.watch([...pipeline], options)
    changeStream = stream

    stream.on('change', data => {
      if (closed || changeStream !== stream) return
      resumeToken = data._id
      reconnectAttempt = 0
      for (const handler of changeHandlers) {
        handler(data)
      }
    })

    stream.on('error', error => {
      if (closed || changeStream !== stream) return
      console.error(`[ChangeStream] Error on ${name}:`, error.message)
      onError?.(error, name)
      for (const handler of errorHandlers) {
        handler(error)
      }
      scheduleReconnect()
    })

    stream.on('close', () => {
      if (closed || changeStream !== stream) return
      console.warn(`[ChangeStream] ${name} closed unexpectedly`)
      for (const handler of closeHandlers) {
        handler()
      }
      scheduleReconnect()
    })
  }

  function scheduleReconnect(): void {
    if (closed || isReconnecting) return
    isReconnecting = true
    reconnectAttempt += 1
    const attempt = reconnectAttempt

    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined
      if (closed || !isReconnecting) return

      try {
        onReconnect?.(attempt, name)
        createStream()
        isReconnecting = false
      } catch (error: unknown) {
        console.error(
          `[ChangeStream] ${name} reconnection failed:`,
          error instanceof Error ? error.message : String(error),
        )
        isReconnecting = false
        scheduleReconnect()
      }
    }, retryIntervalMs)
    reconnectTimer.unref()
  }

  createStream()

  return {
    on(
      eventOrReg: 'change' | 'error' | 'close',
      handler:
        | ChangeStreamHandler<TChange>
        | ChangeStreamErrorHandler
        | ChangeStreamCloseHandler,
    ): void {
      if (eventOrReg === 'change') {
        changeHandlers.push(handler as ChangeStreamHandler<TChange>)
      } else if (eventOrReg === 'error') {
        errorHandlers.push(handler as ChangeStreamErrorHandler)
      } else {
        closeHandlers.push(handler as ChangeStreamCloseHandler)
      }
    },

    async close(): Promise<void> {
      closed = true
      isReconnecting = false
      if (reconnectTimer) {
        clearTimeout(reconnectTimer)
        reconnectTimer = undefined
      }

      const activeStream = changeStream
      changeStream = null
      if (activeStream) {
        activeStream.removeAllListeners?.()
        await activeStream.close()
      }
    },
  }
}

export type WatchChannelSelector<TDocument extends object> = (
  doc: TDocument,
) => ChangeStreamChannelValue | ChangeStreamChannelValue[]

export interface WatchMongoCollectionOptions<TDocument extends object> {
  readonly collection: WatchableCollection<ChangeStreamData<TDocument>>
  readonly server: Pick<Server, 'addEvent' | 'emit' | 'channel'>
  readonly event: string
  readonly eventOptions?: EventOptions | undefined
  readonly getChannel?:
    | WatchChannelSelector<TDocument>
    | readonly WatchChannelSelector<TDocument>[]
    | undefined
  readonly broadcastUnscopedDeletes?: boolean | undefined
  readonly excludeFields?: readonly string[] | undefined
  readonly pipeline?: readonly Record<string, unknown>[] | undefined
  readonly softDelete?: boolean | undefined
  readonly retryIntervalMs?: number | undefined
  readonly onError?: ((error: Error, name: string) => void) | undefined
}

function shouldSkipFilteredUpdate(
  rawUpdatedKeysCount: number,
  rawRemovedKeysCount: number,
  filteredRemoved: readonly string[],
  filteredUpdated: Record<string, unknown>,
): boolean {
  if (filteredRemoved.length > 0) {
    return false
  }

  const remainingKeys = Object.keys(filteredUpdated)
  if (remainingKeys.length === 0) {
    return rawUpdatedKeysCount + rawRemovedKeysCount > 0
  }

  return remainingKeys.length === 1 && Boolean(filteredUpdated.updatedAt)
}

function resolveWatchChannels<TDocument extends object>(
  doc: TDocument,
  getChannel:
    | WatchChannelSelector<TDocument>
    | readonly WatchChannelSelector<TDocument>[]
    | undefined,
): string[] {
  if (!getChannel) return []

  const selected =
    typeof getChannel === 'function'
      ? [getChannel(doc)].flat()
      : getChannel.flatMap(selector => selector(doc))

  const channels: string[] = []
  for (const entry of selected) {
    const channel = entry.toString()
    if (channel.length > 0 && !channels.includes(channel)) {
      channels.push(channel)
    }
  }
  return channels
}

/**
 * Watches a collection or ODM model with resilient reconnects, excluded
 * dot-notation field filtering, soft-delete semantics, and TypeFerry fan-out.
 */
export function watchMongoCollection<TDocument extends object>({
  collection,
  server,
  event,
  eventOptions,
  getChannel,
  broadcastUnscopedDeletes = false,
  excludeFields = [],
  pipeline,
  softDelete = true,
  retryIntervalMs,
  onError,
}: WatchMongoCollectionOptions<TDocument>): ResilientChangeStream<
  ChangeStreamData<TDocument>
> {
  server.addEvent(event, eventOptions)

  const collectionName =
    collection.modelName ?? collection.collectionName ?? 'collection'
  const effectivePipeline =
    pipeline ?? (softDelete ? [SOFT_DELETE_CHANGE_STREAM_FILTER] : [])

  const stream = createResilientChangeStream<ChangeStreamData<TDocument>>({
    collection,
    pipeline: effectivePipeline,
    ...(retryIntervalMs !== undefined ? { retryIntervalMs } : {}),
    ...(onError ? { onError } : {}),
  })

  const emitPayload = (
    fullDocument: TDocument | null,
    payload: Record<string, unknown>,
  ): void => {
    const envelope = {
      coll: collectionName,
      ...payload,
    }

    if (!getChannel) {
      server.emit(event, envelope)
      return
    }

    if (!fullDocument) {
      if (broadcastUnscopedDeletes) {
        server.emit(event, envelope)
      }
      return
    }

    const channels = resolveWatchChannels(fullDocument, getChannel)
    for (const channel of channels) {
      server.channel(channel).emit(event, envelope)
    }
  }

  stream.on('change', data => {
    if (data.operationType === 'delete') {
      const _id = data.documentKey?._id ?? null
      emitPayload(null, {
        eventId: extractResumeTokenValue(data._id),
        _id,
        doc: null,
        deleted: true,
      })
      return
    }

    if (
      data.operationType !== 'insert' &&
      data.operationType !== 'replace' &&
      data.operationType !== 'update'
    ) {
      return
    }

    const _id = 'documentKey' in data ? (data.documentKey?._id ?? null) : null
    const fullDocument =
      'fullDocument' in data
        ? (data.fullDocument as TDocument | undefined)
        : undefined
    if (!_id || !fullDocument) return

    const updateDescription =
      data.operationType === 'update' ? data.updateDescription : undefined
    const rawUpdatedFields = updateDescription?.updatedFields ?? {}
    const rawRemovedFields = updateDescription?.removedFields ?? []

    const filteredRemoved = filterChangeRemovedFields(
      rawRemovedFields,
      excludeFields,
    )
    const filteredUpdated = filterChangeUpdatedFields(
      rawUpdatedFields,
      excludeFields,
    )

    if (
      data.operationType === 'update' &&
      shouldSkipFilteredUpdate(
        Object.keys(rawUpdatedFields).length,
        rawRemovedFields.length,
        filteredRemoved,
        filteredUpdated,
      )
    ) {
      return
    }

    const deleted = softDelete ? Boolean(filteredUpdated.deletedAt) : false

    emitPayload(fullDocument, {
      eventId: extractResumeTokenValue(data._id),
      _id,
      deleted,
      updatedFields: filteredUpdated,
      removedFields: filteredRemoved,
      doc: omitExcludedFields(fullDocument, excludeFields),
    })
  })

  return stream
}

/** Handle returned by a running MongoDB watcher. */
export interface MongoWatchHandle {
  /** Stops the watcher and closes the active change stream. */
  close(): Promise<void>
}

/** Options required to start a MongoDB watch bridge. */
export interface StartMongoWatchOptions<TDocument extends Document> {
  /** Native collection to watch. */
  readonly collection: Collection<TDocument>
  /** Collection metadata that owns the watch definition. */
  readonly definition: MongoCollectionDefinition<TDocument>
  /** Watch definition to start. */
  readonly watch: MongoWatchDefinition<TDocument>
  /** TypeFerry server used for event registration and emission. */
  readonly server: Server
  /** Delay before reconnecting after a transient stream failure. */
  readonly reconnectDelayMs?: number
}

/** Starts a native MongoDB change stream and emits matching changes through TypeFerry. */
export function startMongoWatch<TDocument extends Document>(
  options: StartMongoWatchOptions<TDocument>,
): MongoWatchHandle {
  options.server.addEvent(options.watch.event, options.watch.eventOptions)

  let closed = false
  let resumeToken: unknown
  let activeStream: ChangeStream<
    TDocument,
    ChangeStreamDocument<TDocument>
  > | null = null

  const run = async (): Promise<void> => {
    while (!closed) {
      const streamOptions = {
        ...options.watch.options,
        fullDocument: options.watch.fullDocument ?? 'updateLookup',
        ...(options.watch.fullDocumentBeforeChange === undefined
          ? {}
          : {
              fullDocumentBeforeChange:
                options.watch.fullDocumentBeforeChange,
            }),
        ...(resumeToken === undefined ? {} : { resumeAfter: resumeToken }),
      }
      const pipeline = options.watch.pipeline
        ? [...options.watch.pipeline]
        : undefined
      const stream = options.collection.watch<
        TDocument,
        ChangeStreamDocument<TDocument>
      >(pipeline, streamOptions)
      activeStream = stream

      try {
        for await (const change of stream) {
          if (closed) break
          resumeToken = change._id
          await emitChange(options, change)
        }
        break
      } catch {
        if (closed) break
        await delay(options.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS)
      } finally {
        await stream.close().catch(() => undefined)
        if (activeStream === stream) activeStream = null
      }
    }
  }

  void run()

  return {
    async close(): Promise<void> {
      closed = true
      await activeStream?.close().catch(() => undefined)
    },
  }
}

/** Converts a change stream document into the public TypeFerry watch payload. */
export function toMongoWatchPayload<TDocument extends Document>(
  change: ChangeStreamDocument<TDocument>,
): MongoWatchPayload<TDocument> | null {
  const _id = extractObjectId(change)
  if (!_id) return null

  if (change.operationType === 'delete') {
    return {
      eventId: stringifyResumeToken(change._id),
      _id,
      doc: null,
      deleted: true,
    }
  }

  const doc = readFullDocument(change)
  if (!doc) return null

  return {
    eventId: stringifyResumeToken(change._id),
    _id,
    doc,
    deleted: false,
  }
}

/** Returns whether an update should be suppressed by watch filtering rules. */
export function shouldSkipMongoWatchChange<TDocument extends Document>(
  change: ChangeStreamDocument<TDocument>,
  watch: MongoWatchDefinition<TDocument>,
): boolean {
  if (change.operationType !== 'update') return false

  const fields = changedFieldNames(change)
  if (fields.length === 0) return false

  const excluded = watch.excludeFields ?? []
  return fields.every(
    field =>
      field === 'updatedAt' ||
      field.startsWith('updatedAt.') ||
      isExcludedChangeField(field, excluded),
  )
}

async function emitChange<TDocument extends Document>(
  options: StartMongoWatchOptions<TDocument>,
  change: ChangeStreamDocument<TDocument>,
): Promise<void> {
  if (shouldSkipMongoWatchChange(change, options.watch)) return

  const payload = toMongoWatchPayload(change)
  if (!payload) return

  const excluded = options.watch.excludeFields ?? []
  const normalizedPayload =
    payload.doc && excluded.length > 0
      ? {
          ...payload,
          doc: omitExcludedFields(payload.doc, excluded) as TDocument,
        }
      : payload

  const channels = await resolveChannels(
    options.watch,
    change,
    payload.doc ?? readBeforeDocument(change),
  )
  for (const channel of channels) {
    options.server
      .channel(channel)
      .emit(options.watch.event, normalizedPayload)
  }
}

async function resolveChannels<TDocument extends Document>(
  watch: MongoWatchDefinition<TDocument>,
  change: ChangeStreamDocument<TDocument>,
  document: TDocument | null,
): Promise<string[]> {
  if (!watch.getChannel) return ['']
  if (!document) return watch.broadcastUnscopedDeletes ? [''] : []
  const result = await watch.getChannel(document, change)
  if (!result) return []
  if (typeof result === 'string') return [result]
  return [...result]
}

function readFullDocument<TDocument extends Document>(
  change: ChangeStreamDocument<TDocument>,
): TDocument | null {
  if (
    change.operationType === 'insert' ||
    change.operationType === 'replace' ||
    change.operationType === 'update'
  ) {
    return change.fullDocument ?? null
  }
  return null
}

function readBeforeDocument<TDocument extends Document>(
  change: ChangeStreamDocument<TDocument>,
): TDocument | null {
  if (!('fullDocumentBeforeChange' in change)) return null
  return change.fullDocumentBeforeChange ?? null
}

function extractObjectId<TDocument extends Document>(
  change: ChangeStreamDocument<TDocument>,
): ObjectId | null {
  if (!('documentKey' in change)) return null
  const key = change.documentKey as { _id?: unknown }
  if (isObjectId(key._id)) return key._id
  return null
}

function changedFieldNames<TDocument extends Document>(
  change: ChangeStreamUpdateDocument<TDocument>,
): string[] {
  return [
    ...Object.keys(change.updateDescription.updatedFields ?? {}),
    ...(change.updateDescription.removedFields ?? []),
  ]
}

function stringifyResumeToken(token: unknown): string {
  return JSON.stringify(token)
}

function isObjectId(value: unknown): value is ObjectId {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    Object.getPrototypeOf(value)?.constructor?.name === 'ObjectId' &&
    typeof (value as { toHexString?: unknown }).toHexString === 'function'
  )
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, ms)
  })
}

/** Type alias covering changes that include a full document. */
export type MongoFullDocumentChange<TDocument extends Document> =
  | ChangeStreamInsertDocument<TDocument>
  | ChangeStreamReplaceDocument<TDocument>
  | ChangeStreamUpdateDocument<TDocument>

/** Type alias covering delete changes handled by the bridge. */
export type MongoDeleteChange<TDocument extends Document> =
  ChangeStreamDeleteDocument<TDocument>
