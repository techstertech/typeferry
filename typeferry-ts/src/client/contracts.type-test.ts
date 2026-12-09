import type { z } from 'zod'

import type { ClientNode } from '../server/client-node'
import type { InferNamespace } from '../server/decorators/infer'
import type { CallOptions, ServerMethodDefinition } from '../utils'
import type { Client, MethodAtPath } from './index'

interface Message {
  readonly id: string
  readonly text: string
  readonly createdAt: Date
}

interface GreetingMethods {
  hello(client: ClientNode, input: { name: string }): Promise<string>
}

interface MessageMethods {
  list(client: ClientNode): Promise<readonly Message[]>
  create(client: ClientNode, input: { text: string }): Promise<Message>
}

interface AiGenerationMethods {
  abort(client: ClientNode, input: { generationId: string }): Promise<void>
}

interface AiMermaidMethods {
  render(
    client: ClientNode,
    input: { source: string },
  ): Promise<{ svg: string }>
}

interface RootMethods {
  ping(client: ClientNode): Promise<'pong'>
}

interface EmptyObjectParamMethods {
  inspect(client: ClientNode, input: Record<string, never>): Promise<boolean>
}

type GreetingApi = InferNamespace<GreetingMethods, 'greeting'>
type MessageApi = InferNamespace<MessageMethods, 'messages'>
type AiGenerationApi = InferNamespace<AiGenerationMethods, 'ai.generation'>
type AiMermaidApi = InferNamespace<AiMermaidMethods, 'ai.mermaid'>
type RootApi = InferNamespace<RootMethods, ''>
type EmptyParamApi = InferNamespace<EmptyObjectParamMethods, 'empty'>

type CustomApi = {
  readonly search: {
    readonly query: (
      params?: { q: string },
      options?: CallOptions,
    ) => Promise<readonly string[]>
  }
  readonly zod: {
    readonly withSchema: ServerMethodDefinition<
      z.ZodObject<{ count: z.ZodNumber }>,
      number
    >
    readonly withoutSchema: ServerMethodDefinition<z.ZodUndefined, boolean>
  }
}

type AppApi = GreetingApi &
  MessageApi &
  AiGenerationApi &
  AiMermaidApi &
  RootApi &
  EmptyParamApi &
  CustomApi

declare const typedClient: Client<AppApi>
declare const untypedClient: Client

const rpcGreeting: Promise<string> = typedClient.rpc.greeting.hello({
  name: 'Ada',
})
const legacyAliasGreeting: Promise<string> = typedClient.m.greeting.hello({
  name: 'Ada',
})

const callGreeting: Promise<string> = typedClient.call('greeting.hello', {
  name: 'Ada',
})
const callMessagesList: Promise<readonly Message[]> =
  typedClient.call('messages.list')
const callMessagesListWithOptions: Promise<readonly Message[]> =
  typedClient.call('messages.list', undefined, { timeout: 5000 })
const callAiAbort: Promise<void> = typedClient.call('ai.generation.abort', {
  generationId: 'gen-1',
})
const callAiMermaid: Promise<{ svg: string }> = typedClient.call(
  'ai.mermaid.render',
  { source: 'graph TD' },
)
const callRootPing: Promise<'pong'> = typedClient.call('ping')
const callEmptyParam: Promise<boolean> = typedClient.call('empty.inspect', {})
const callOptionalNoArgs: Promise<readonly string[]> =
  typedClient.call('search.query')
const callOptionalWithArgs: Promise<readonly string[]> = typedClient.call(
  'search.query',
  { q: 'typeferry' },
)
const callZodWithSchema: Promise<number> = typedClient.call('zod.withSchema', {
  count: 2,
})
const callZodWithoutSchema: Promise<boolean> =
  typedClient.call('zod.withoutSchema')

const voidGreeting: Promise<void> = typedClient.void('greeting.hello', {
  name: 'Ada',
})
const voidMessagesList: Promise<void> = typedClient.void('messages.list')
const voidMessagesListWithOptions: Promise<void> = typedClient.void(
  'messages.list',
  undefined,
  { http: true },
)

const untypedCallHealth = untypedClient.call('health')
const untypedTypedCall: Promise<number> = untypedClient.call<
  { id: string },
  number
>('items.count', { id: 'item-1' })
const untypedVoidNotify: Promise<void> = untypedClient.void('notify', {
  ok: true,
})

const assignedUntypedClient: Client = typedClient

const namespaceNotMethod: MethodAtPath<GreetingApi, 'greeting'> =
  undefined as never
// @ts-expect-error Namespace prefixes are not callable leaf methods.
const invalidNamespaceMethod: MethodAtPath<GreetingApi, 'greeting'> = {} as {
  hello: (params: { name: string }) => Promise<string>
}

declare const greetingOnlyClient: Client<GreetingApi>
declare const messageOnlyClient: Client<MessageApi>
const combinedClient = greetingOnlyClient.combine(messageOnlyClient)
const combinedGreeting: Promise<string> = combinedClient.rpc.greeting.hello({
  name: 'Ada',
})
const combinedMessagesRpc: Promise<readonly Message[]> =
  combinedClient.rpc.messages.list()
const combinedMessagesCall: Promise<readonly Message[]> =
  combinedClient.call('messages.list')

// @ts-expect-error Unknown method path must be rejected on typed clients.
void typedClient.call('greeting.helo', { name: 'Ada' })

// @ts-expect-error Missing required params must be rejected on typed call().
void typedClient.call('greeting.hello')

// @ts-expect-error Missing required params must be rejected on typed void().
void typedClient.void('greeting.hello')

// @ts-expect-error Wrong parameter type must be rejected on typed call().
void typedClient.call('greeting.hello', { name: 123 })

// @ts-expect-error Zero-parameter methods must reject unexpected params.
void typedClient.call('messages.list', { bogus: true })

// @ts-expect-error Zero-parameter Zod methods must reject unexpected params.
void typedClient.call('zod.withoutSchema', { bogus: true })

void rpcGreeting
void legacyAliasGreeting
void callGreeting
void callMessagesList
void callMessagesListWithOptions
void callAiAbort
void callAiMermaid
void callRootPing
void callEmptyParam
void callOptionalNoArgs
void callOptionalWithArgs
void callZodWithSchema
void callZodWithoutSchema
void voidGreeting
void voidMessagesList
void voidMessagesListWithOptions
void untypedCallHealth
void untypedTypedCall
void untypedVoidNotify
void assignedUntypedClient
void namespaceNotMethod
void invalidNamespaceMethod
void combinedGreeting
void combinedMessagesRpc
void combinedMessagesCall
