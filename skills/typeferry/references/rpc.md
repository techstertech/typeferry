# TypeScript server methods

Use `typeferry/server/decorators`. Annotate a class with `@Namespace` and an
async method with `@Method()`. The first argument is a server-injected
`ClientNode` from `typeferry/server`. Validate the next argument with
`@Schema(inputSchema)` and infer its type with `z.infer<typeof inputSchema>`.

Call `registerNamespace(MessagesMethods)` once during startup. For a namespace
named messages, export `type MessageApi = InferNamespace<MessagesMethods, 'messages'>`.
Use `@Protected()` for authenticated calls and check resource ownership separately.
For private media range streaming or outbound URL fetches, use `typeferry/server/http`.
Test invalid input and a different owner as well as success.
