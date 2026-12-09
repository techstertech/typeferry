import type { ComponentProps } from 'react'

import type { Client } from '../client'
import type { ClientNode } from '../server/client-node'
import type { InferNamespace } from '../server/decorators/infer'
import type { CallOptions, ServerMethods } from '../utils'
import type { ClientProvider } from './components'
import { useClient } from './hooks/use-client'
import { useMethod, type UseMethodParams } from './hooks/use-method'
import { useRpc } from './hooks/use-rpc'

declare const client: ReturnType<typeof useClient>

if (client) client.call('health')

// @ts-expect-error Server rendering deliberately has no client instance.
const guaranteedClient: Client<ServerMethods> = client

const validMethod: UseMethodParams<{ id: string }, number> = {
  method: 'items.count',
  params: { id: 'item-1' },
  defaultValue: 0,
  parse: params => params.id.length,
}

void guaranteedClient
void validMethod

const invalidMethod: UseMethodParams<{ id: string }, number> = {
  method: 'items.count',
  params: { id: 'item-1' },
  // @ts-expect-error The fallback must match the declared result contract.
  defaultValue: 'zero',
}

void invalidMethod

interface Message {
  readonly id: string
  readonly text: string
}

interface GreetingMethods {
  hello(client: ClientNode, input: { name: string }): Promise<string>
}

interface MessageMethods {
  list(client: ClientNode): Promise<readonly Message[]>
  create(client: ClientNode, input: { text: string }): Promise<Message>
}

type GreetingApi = InferNamespace<GreetingMethods, 'greeting'>
type MessageApi = InferNamespace<MessageMethods, 'messages'>
type SearchApi = {
  readonly search: {
    readonly query: (
      params?: { q: string },
      options?: CallOptions,
    ) => Promise<readonly string[]>
  }
}

function testHooks(): void {
  const rpc = useRpc<GreetingApi>()
  if (rpc) {
    const greetingPromise: Promise<string> = rpc.greeting.hello({
      name: 'Ada',
    })
    void greetingPromise
  }

  const listWithDefault = useMethod<MessageApi, 'messages.list'>({
    method: 'messages.list',
    defaultValue: [],
  })
  const messagesList: readonly Message[] = listWithDefault.result

  const listWithoutDefault = useMethod<MessageApi, 'messages.list'>({
    method: 'messages.list',
  })
  const nullableList: readonly Message[] | null = listWithoutDefault.result
  // @ts-expect-error Without defaultValue, result may be null.
  const nonNullList: readonly Message[] = listWithoutDefault.result

  const greetingWithDefault = useMethod<GreetingApi, 'greeting.hello'>({
    method: 'greeting.hello',
    params: { name: 'Ada' },
    defaultValue: '',
    parse: params => params.name,
  })
  const greetingText: string = greetingWithDefault.result

  const singleTypeArgGreeting = useMethod<GreetingApi>({
    method: 'greeting.hello',
    params: { name: 'Ada' },
  })
  const singleTypeArgResult: string | null = singleTypeArgGreeting.result

  const explicitParamsAndResult = useMethod<undefined, readonly Message[]>({
    method: 'messages.list',
    defaultValue: [],
  })
  const explicitMessages: readonly Message[] = explicitParamsAndResult.result

  const untypedMethod = useMethod({
    method: 'echo',
    params: 'test',
  })

  const untypedWithDefault = useMethod({
    method: 'echo',
    params: 'test',
    defaultValue: 'fallback',
  })
  const untypedDefaultResult: string = untypedWithDefault.result

  const untypedNoParams = useMethod({
    method: 'count',
  })

  const untypedNullDefault = useMethod({
    method: 'items.list',
    defaultValue: null,
  })
  const untypedNullFallback: unknown = untypedNullDefault.result
  // @ts-expect-error Passing defaultValue: null must not narrow result to null.
  const narrowedToNull: null = untypedNullDefault.result

  const optionalSearchNoParams = useMethod<SearchApi, 'search.query'>({
    method: 'search.query',
  })
  const optionalSearchWithParams = useMethod<SearchApi, 'search.query'>({
    method: 'search.query',
    params: { q: 'ada' },
  })
  const optionalSearchResults: readonly string[] | null =
    optionalSearchNoParams.result
  const optionalSearchParamResults: readonly string[] | null =
    optionalSearchWithParams.result

  const singleArgMultiMethod = useMethod<MessageApi>({
    method: 'messages.list',
    defaultValue: [],
  })
  const singleArgMultiResult: readonly Message[] | Message =
    singleArgMultiMethod.result

  // @ts-expect-error Single-arg useMethod<MessageApi> still rejects mismatched defaultValue shapes.
  useMethod<MessageApi>({
    method: 'messages.list',
    defaultValue: 42,
  })

  // @ts-expect-error Invalid method name must be rejected for typed useMethod.
  useMethod<GreetingApi, 'greeting.hello'>({
    method: 'greeting.helo',
    params: { name: 'Ada' },
  })

  // @ts-expect-error Missing required params must be rejected for typed useMethod.
  useMethod<GreetingApi, 'greeting.hello'>({
    method: 'greeting.hello',
  })

  // @ts-expect-error Wrong param type must be rejected for typed useMethod.
  useMethod<GreetingApi, 'greeting.hello'>({
    method: 'greeting.hello',
    params: { name: 42 },
  })

  // @ts-expect-error Zero-parameter method must reject unexpected params.
  useMethod<MessageApi, 'messages.list'>({
    method: 'messages.list',
    params: { bogus: true },
  })

  // @ts-expect-error Mismatched defaultValue type must be rejected.
  useMethod<GreetingApi, 'greeting.hello'>({
    method: 'greeting.hello',
    params: { name: 'Ada' },
    defaultValue: 123,
  })

  void messagesList
  void nonNullList
  void greetingText
  void singleTypeArgResult
  void explicitMessages
  void untypedMethod
  void untypedDefaultResult
  void untypedNoParams
  void untypedNullFallback
  void narrowedToNull
  void optionalSearchResults
  void optionalSearchParamResults
  void singleArgMultiResult
}

declare const typedClientInstance: Client<GreetingApi>
const providerProps: ComponentProps<typeof ClientProvider> = {
  clientInstance: typedClientInstance,
}

void testHooks
void providerProps
