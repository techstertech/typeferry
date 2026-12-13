import type {
  Document,
  Filter,
  ObjectId,
} from 'mongodb'
import type { z } from 'zod'

import type { ClientNode } from '../../server'
import type { MongoCollectionToken } from '../types'
import type {
  MongoLiveClientDocument,
  MongoLiveProjectedFields,
  MongoLivePublicationDescriptor,
  MongoLiveSortDirection,
  MongoLiveWindowInput,
} from './client-types'

export * from './client-types'

/** MongoDB identifiers accepted by the server-side source. */
export type MongoLiveSourceId = ObjectId | string | number

/** Connection context available only while authorizing a subscription. */
export interface MongoLiveAuthorizationContext {
  /** Calling TypeFerry WebSocket node. */
  readonly client: ClientNode
  /** Aborts when authorization or the owning connection is cancelled. */
  readonly signal: AbortSignal
}

/** Typed server implementation of a live publication. */
export interface MongoLivePublicationConfig<
  TArgs,
  TScope,
  TStoredDocument extends Document,
  TFields extends object,
> {
  /** Decorated collection token queried by the publication. */
  readonly collection: MongoCollectionToken<TStoredDocument>
  /** Runtime argument validator. */
  readonly args: z.ZodType<TArgs>
  /** Authentication is required unless explicitly disabled. */
  readonly protected?: boolean
  /** Authorizes the caller and returns detached immutable query scope. */
  readonly authorize: (
    context: MongoLiveAuthorizationContext,
    args: TArgs,
  ) => TScope | Promise<TScope>
  /** Builds the authoritative MongoDB selector. */
  readonly filter: (scope: TScope, args: TArgs) => Filter<TStoredDocument>
  /**
   * Builds one bounded ordered window. Omit for unordered set semantics.
   *
   * The runtime appends `_id`; application code must not declare it.
   */
  readonly window?: (
    scope: NoInfer<TScope>,
    args: NoInfer<TArgs>,
  ) => MongoLiveWindow<TStoredDocument>
  /** Projects stored data into client-visible fields without `_id`. */
  readonly project: (
    document: TStoredDocument,
    scope: TScope,
  ) =>
    | MongoLiveProjectedFields<TFields>
    | Promise<MongoLiveProjectedFields<TFields>>
}

/** Runtime-erased publication consumed by the live engine. */
export interface MongoLiveRuntimePublication {
  /** Public publication name. */
  readonly name: string
  /** Decorated collection token. */
  readonly collection: MongoCollectionToken<Document>
  /** Whether the caller must be authenticated. */
  readonly protected: boolean
  /** Parses untrusted RPC arguments. */
  parseArgs(value: unknown): unknown
  /** Authorizes a caller and returns detached query scope. */
  authorize(
    context: MongoLiveAuthorizationContext,
    args: unknown,
  ): Promise<unknown>
  /** Builds the MongoDB selector from validated state. */
  filter(scope: unknown, args: unknown): Document
  /** Builds the optional server-owned ordered window. */
  window?(scope: unknown, args: unknown): MongoLiveWindowInput | null
  /** Projects one stored document and injects no identity. */
  project(
    document: Document,
    scope: unknown,
  ): Promise<MongoLiveProjectedFields<object>>
}

/** Server registration retaining its typed client descriptor. */
export interface MongoLivePublicationDefinition<
  TDescriptor extends MongoLivePublicationDescriptor<
    string,
    unknown,
    MongoLiveClientDocument
  >,
> extends MongoLiveRuntimePublication {
  /** Client-safe descriptor corresponding to the server implementation. */
  readonly descriptor: TDescriptor
}

/** Top-level stored-document field accepted by an ordered publication. */
type MongoLiveDeclaredDocumentKeys<TDocument extends Document> = keyof {
  [TKey in keyof TDocument as string extends TKey
    ? never
    : number extends TKey
      ? never
      : TKey]: TDocument[TKey]
}

/** Top-level stored-document field accepted by an ordered publication. */
export type MongoLiveSortField<TDocument extends Document> = Exclude<
  Extract<MongoLiveDeclaredDocumentKeys<TDocument>, string>,
  '_id'
>

/** Stable application sort owned by an ordered publication. */
export type MongoLiveSort<TDocument extends Document> = Readonly<
  Partial<Record<MongoLiveSortField<TDocument>, MongoLiveSortDirection>>
> & { readonly _id?: never }

/** Stable, bounded server-owned ordered MongoDB query window. */
export interface MongoLiveWindow<TDocument extends Document = Document> {
  /** Non-empty top-level sort fields; the runtime appends `_id: 1`. */
  readonly sort: MongoLiveSort<TDocument>
  /** Number of matching documents omitted before the visible window. */
  readonly skip?: number
  /** Maximum number of visible documents. */
  readonly limit: number
}

/** Runtime capacity and slow-consumer controls. */
export interface MongoLiveOptions {
  /** Named server publications exposed by this registry. */
  readonly publications: readonly MongoLiveRuntimePublication[]
  /** Maximum subscriptions owned by one connection. */
  readonly maxSubscriptionsPerConnection?: number
  /** Maximum documents accepted in one snapshot. */
  readonly maxSnapshotDocuments?: number
  /** Maximum `skip` accepted from a server-owned ordered publication. */
  readonly maxWindowSkip?: number
  /** Native WebSocket queue threshold before resync is required. */
  readonly maxBufferedBytes?: number
  /** Slow-consumer recovery grace period. */
  readonly slowConsumerGraceMs?: number
}
